package scada.processing.runtime

import cats.effect.{IO, Resource}
import io.circe.{Decoder, Json}
import io.circe.generic.semiauto.deriveDecoder
import io.circe.syntax.*
import io.yarkivaev.streamworker.TaskIdentity
import scada.processing.infra.checkpoint.{EdgeCheckpointConfig, EdgeCheckpointStore, StreamRecovery}
import scada.processing.infra.config.CheckpointApiConfig

private[runtime] final case class CompactCatalogSegment(segmentId: String, revision: Long, state: String,
    start: Long, end: Option[Long])

private[runtime] final case class CompactCatalogSnapshot(revision: Long, checkpoint: Option[StreamRecovery],
    latest: Option[CompactCatalogSegment])

private[runtime] final class CompactStreamCatalog(edge: EdgeCheckpointConfig, target: String, task: TaskIdentity):
  private val lease = new EdgeCheckpointStore[Json, Json](edge)
  private val api = new HistoryClient(CheckpointApiConfig(edge.url, Some(edge.token), edge.timeoutSeconds))
  private given Decoder[CompactCatalogSegment] = deriveDecoder
  private given Decoder[CompactCatalogSnapshot] = deriveDecoder

  def owned: Resource[IO, Unit] =
    Resource.make(lease.claimForRecovery(task))(_ => lease.release(task, edge.generation).attempt.void)

  def renew: IO[Unit] = lease.renew(task, edge.generation)

  def load: IO[CompactCatalogSnapshot] =
    val body = Json.obj("identity" -> lease.identity(task))
    api.request("POST", "/v1/stream-recovery/load", body).flatMap(value => IO.fromEither(value.as[CompactCatalogSnapshot]))

  def commit(base: Long, recovery: StreamRecovery, changes: Vector[Json], previousRules: Option[String] = None): IO[Long] =
    val content = Json.obj("targetId" -> target.asJson, "expectedRevision" -> base.asJson,
      "segments" -> changes.asJson, "checkpoint" -> recovery.asJson,
      "previousRulesVersion" -> previousRules.asJson).dropNullValues
    val command = content.mapObject(_.add("commandId", s"stream-recovery:${HistoryClient.fingerprint(content)}".asJson))
    val body = Json.obj("identity" -> lease.identity(task), "command" -> command)
    val attempt = api.request("POST", "/v1/stream-recovery/commit", body)
    attempt.handleErrorWith:
      case failure: HistoryHttpError if failure.status < 500 => IO.raiseError(failure)
      case _ => attempt
    .flatMap(result => IO.fromEither(result.hcursor.get[Long]("position")))
    .flatMap(position => IO.raiseUnless(position == base + 1)(
      IllegalStateException("The canonical catalog did not commit the compact snapshot")).as(position))
