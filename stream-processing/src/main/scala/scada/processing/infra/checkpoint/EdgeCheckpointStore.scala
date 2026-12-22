package scada.processing.infra.checkpoint

import cats.effect.{IO, Resource}
import io.circe.{Codec, Decoder, Encoder, Json}
import io.circe.generic.semiauto.deriveCodec
import io.circe.parser.parse
import io.circe.syntax.*
import io.yarkivaev.streamworker.*
import java.io.IOException
import java.net.URI
import java.net.http.{HttpClient, HttpRequest, HttpResponse}
import java.nio.charset.StandardCharsets.UTF_8
import java.time.Duration
import java.util.concurrent.TimeoutException
import scala.concurrent.duration.*

final case class EdgeCheckpointConfig(
    url: String,
    token: String,
    targetId: String,
    generation: Long,
    claimId: String,
    timeoutSeconds: Int = 10
)

final case class EdgeCheckpointConflict(task: TaskIdentity, expectedRevision: Long)
    extends RuntimeException(s"Checkpoint for $task is no longer at revision $expectedRevision")

/** A durable StreamWorker checkpoint and pending outbox, fenced by the edge assignment and worker session. */
final class EdgeCheckpointStore[S: Encoder: Decoder, O: Encoder: Decoder](config: EdgeCheckpointConfig)
    extends CheckpointStore[S, O]:
  private val maxCheckpointBytes = 512 * 1024
  private val maxHttpBytes = 544 * 1024
  private val maxSafeInteger = 9007199254740991L
  private val base = URI.create(config.url.stripSuffix("/"))
  require(Set("http", "https").contains(base.getScheme) && base.getHost != null &&
    base.getUserInfo == null && base.getRawQuery == null && base.getRawFragment == null, "Invalid edge checkpoint URL")
  require(config.token.trim.nonEmpty && config.targetId.nonEmpty && config.claimId.nonEmpty &&
    config.generation > 0 && config.generation <= maxSafeInteger && config.timeoutSeconds > 0,
    "Invalid edge checkpoint credentials or generation")
  private val timeout = Duration.ofSeconds(config.timeoutSeconds.toLong)
  private val client = HttpClient.newBuilder().connectTimeout(timeout).followRedirects(HttpClient.Redirect.NEVER).build()

  private given Codec.AsObject[TaskIdentity] = deriveCodec
  private given Codec.AsObject[ProcessorVersion] = deriveCodec
  private given Codec.AsObject[OutputId] = deriveCodec
  private given Codec.AsObject[Output[O]] = deriveCodec
  private given Codec.AsObject[Checkpoint[S, O]] = deriveCodec

  def claim(ownership: Long, initial: Checkpoint[S, O]): IO[Checkpoint[S, O]] =
    IO.raiseUnless(initial.revision == 0L)(IllegalArgumentException("Initial edge checkpoint revision must be zero")) *>
      IO.defer(document(initial)).flatMap: checkpoint =>
        post("claim", initial.task, ownership, "checkpoint" -> checkpoint).flatMap: reply =>
          decodeCheckpoint(reply, initial.task, Some(initial.version)).handleErrorWith: error =>
            release(initial.task, ownership).attempt *> IO.raiseError(error)

  def load(task: TaskIdentity, ownership: Long): IO[Checkpoint[S, O]] =
    post("load", task, ownership).flatMap(decodeCheckpoint(_, task, None))

  /** Compact recovery keeps its state at the canonical head. This record only establishes the lease. */
  private[processing] def claimForRecovery(task: TaskIdentity): IO[Unit] =
    post("claim", task, config.generation, "checkpoint" -> Json.obj(
      "revision" -> Json.fromInt(0), "kind" -> Json.fromString("stream-recovery-lease")
    )).flatMap: reply =>
      IO.raiseUnless(reply.hcursor.get[Json]("checkpoint").isRight)(
        IllegalStateException("Compact recovery could not confirm its worker lease"))

  override def loadCompatible(task: TaskIdentity, version: ProcessorVersion, ownership: Long): IO[Checkpoint[S, O]] =
    post("load", task, ownership).flatMap(decodeCheckpoint(_, task, Some(version)))

  def commit(ownership: Long, expectedRevision: Long, next: Checkpoint[S, O]): IO[Unit] =
    IO.raiseUnless(safe(expectedRevision) && next.revision == expectedRevision + 1L)(
      EdgeCheckpointConflict(next.task, expectedRevision)
    ) *> IO.defer(document(next)).flatMap: checkpoint =>
      val save = post("commit", next.task, ownership, "expectedRevision" -> Json.fromLong(expectedRevision),
        "checkpoint" -> checkpoint)
      save.handleErrorWith {
        case _: IOException | _: TimeoutException => save
        case failure: EdgeCheckpointStatus if failure.status / 100 == 5 => save
        case failure => IO.raiseError(failure)
      }.flatMap { reply =>
        val cursor = reply.hcursor
        IO.raiseUnless(cursor.get[Boolean]("committed").contains(true) && cursor.get[Long]("revision").contains(next.revision))(
          IllegalStateException("Edge checkpoint service did not confirm the committed revision")
        )
      }.handleErrorWith {
        case failure: EdgeCheckpointStatus if failure.isConflict => IO.raiseError(EdgeCheckpointConflict(next.task, expectedRevision))
        case failure => IO.raiseError(failure)
      }

  def renew(task: TaskIdentity, ownership: Long): IO[Unit] =
    post("renew", task, ownership).flatMap: reply =>
      IO.raiseUnless(reply.hcursor.get[Boolean]("renewed").contains(true))(StaleOwnership(task, ownership))

  def release(task: TaskIdentity, ownership: Long): IO[Unit] =
    post("release", task, ownership).flatMap(reply => IO.fromEither(reply.hcursor.get[Boolean]("released")).void)

  def certify(output: OutputId, outputId: String, event: Json): IO[Unit] =
    post("evidence", output.task, config.generation,
      "outputId" -> Json.fromString(outputId), "position" -> Json.fromLong(output.position),
      "index" -> Json.fromInt(output.index), "event" -> event).flatMap: reply =>
        IO.raiseUnless(reply.hcursor.get[Boolean]("certified").contains(true))(
          IllegalStateException("Edge checkpoint service did not confirm the publication identity"))

  private def safe(value: Long): Boolean = value >= 0L && value <= maxSafeInteger

  private def checked(checkpoint: Checkpoint[S, O]): Boolean =
    safe(checkpoint.revision) && checkpoint.position.forall(safe) && checkpoint.pendingOutputs.forall: output =>
      output.id.task == checkpoint.task && safe(output.id.position) && output.id.index >= 0

  private def document(checkpoint: Checkpoint[S, O]): IO[Json] =
    val json = checkpoint.asJson
    IO.raiseUnless(checked(checkpoint) && json.noSpaces.getBytes(UTF_8).length <= maxCheckpointBytes)(
      IllegalArgumentException("Edge checkpoint exceeds its wire bounds or contains invalid output identities")
    ).as(json)

  private def decodeCheckpoint(response: Json, task: TaskIdentity, version: Option[ProcessorVersion]): IO[Checkpoint[S, O]] =
    val cursor = response.hcursor
    for
      revision <- IO.fromEither(cursor.get[Long]("revision"))
      checkpointJson <- IO.fromEither(cursor.get[Json]("checkpoint"))
      savedTask <- IO.fromEither(checkpointJson.hcursor.get[TaskIdentity]("task"))
      savedVersion <- IO.fromEither(checkpointJson.hcursor.get[ProcessorVersion]("version"))
      _ <- IO.raiseWhen(savedTask != task || version.exists(_ != savedVersion))(
        IncompatibleCheckpoint(task, version.getOrElse(savedVersion), savedTask, savedVersion)
      )
      checkpoint <- IO.fromEither(checkpointJson.as[Checkpoint[S, O]])
      _ <- IO.raiseUnless(checked(checkpoint) && checkpoint.revision == revision)(
        IllegalStateException("Edge checkpoint service returned inconsistent checkpoint metadata")
      )
    yield checkpoint

  private def post(operation: String, task: TaskIdentity, ownership: Long, payload: (String, Json)*): IO[Json] =
    IO.raiseUnless(ownership == config.generation)(StaleOwnership(task, ownership)) *> IO.defer {
      val body = identity(task).deepMerge(Json.obj(payload*)).noSpaces.getBytes(UTF_8)
      IO.raiseWhen(body.length > maxHttpBytes)(IllegalArgumentException("Edge checkpoint HTTP request is too large")) *>
        exchange(operation, body).flatMap: (status, reply) =>
          val parsed = parse(reply)
          val code = parsed.toOption.flatMap(_.hcursor.downField("error").get[String]("code").toOption)
          if status / 100 == 2 then IO.fromEither(parsed)
          else if status == 409 && code.contains("STALE_OWNERSHIP") then IO.raiseError(StaleOwnership(task, ownership))
          else IO.raiseError(EdgeCheckpointStatus(operation, status, status == 409 && code.contains("CHECKPOINT_CONFLICT")))
    }

  private[processing] def identity(task: TaskIdentity): Json =
    val taskJson = Json.obj("machineId" -> Json.fromString(task.taskId), "source" -> Json.fromString(task.inputId),
      "runId" -> Json.fromString(task.runId))
    Json.obj("targetId" -> Json.fromString(config.targetId), "task" -> taskJson,
      "generation" -> Json.fromLong(config.generation), "sessionId" -> Json.fromString(config.claimId))

  private def exchange(operation: String, body: Array[Byte]): IO[(Int, String)] =
    val request = HttpRequest.newBuilder(URI.create(s"${base.toString}/v1/edge-checkpoint/$operation"))
      .timeout(timeout)
      .header("Authorization", s"Bearer ${config.token}")
      .header("Accept", "application/json")
      .header("Content-Type", "application/json")
      .POST(HttpRequest.BodyPublishers.ofByteArray(body))
      .build()
    IO.fromCompletableFuture(IO(client.sendAsync(request, HttpResponse.BodyHandlers.ofInputStream())))
      .flatMap: response =>
        Resource.fromAutoCloseable(IO.pure(response.body())).use: stream =>
          IO.interruptibleMany(stream.readNBytes(maxHttpBytes + 1)).flatMap: bytes =>
            IO.raiseWhen(bytes.length > maxHttpBytes)(IllegalStateException("Edge checkpoint HTTP response is too large"))
              .as((response.statusCode(), new String(bytes, UTF_8)))
      .timeout(config.timeoutSeconds.seconds)

private final case class EdgeCheckpointStatus(operation: String, status: Int, isConflict: Boolean)
    extends RuntimeException(s"Edge checkpoint $operation returned HTTP $status")
