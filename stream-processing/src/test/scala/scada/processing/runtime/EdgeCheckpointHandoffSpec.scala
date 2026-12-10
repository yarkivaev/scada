package scada.processing.runtime

import cats.effect.{IO, Ref}
import cats.syntax.all.*
import fs2.Stream
import io.circe.Json
import io.yarkivaev.segmentation.{Condition, SegmentDef}
import io.yarkivaev.streamworker.OutputScope
import io.yarkivaev.temporal.Observation
import java.net.URI
import java.net.http.{HttpClient, HttpRequest, HttpResponse}
import munit.CatsEffectSuite
import scada.processing.core.{MachineConfig, MachineId}
import scada.processing.infra.checkpoint.EdgeCheckpointConfig

final class EdgeCheckpointHandoffSpec extends CatsEffectSuite:
  private val machine = MachineConfig(MachineId("fixture-furnace"),
    List(SegmentDef("hot", Condition.Above("power", 10)), SegmentDef("idle", Condition.Below("power", 10))), Nil, 15)

  private def appoint(base: String, token: String, generation: Long): IO[Unit] = IO.blocking:
    val request = HttpRequest.newBuilder(URI.create(s"$base/fixture/owner"))
      .header("Authorization", s"Bearer $token").header("Content-Type", "application/json")
      .POST(HttpRequest.BodyPublishers.ofString(s"""{"generation":$generation}""")).build()
    val response = HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.discarding())
    assertEquals(response.statusCode(), 204)

  private def accept(classifier: ClassifyStreams, point: Observation, acknowledgements: Ref[IO, Vector[String]]): IO[Unit] =
    classifier.consumeBroker(Stream.emit(point -> acknowledgements.update(_ :+ point.eventId))).compile.drain

  for url <- sys.env.get("SCADA_EDGE_CHECKPOINT_TEST_URL") do
    test("continues an acknowledged open phase after takeover and retries a publication with its original output ID"):
      val token = sys.env("SCADA_EDGE_CHECKPOINT_TEST_TOKEN")
      val target = sys.env("SCADA_EDGE_CHECKPOINT_TEST_TARGET")
      val start = 1000L
      val first = Observation("opened", "power", start, 42)
      val second = Observation("still-hot", "power", 2000L, 42)
      val closed = Observation("went-idle", "power", 3000L, 0)
      for
        acks <- Ref.of[IO, Vector[String]](Vector.empty)
        published <- Ref.of[IO, Vector[(String, Json)]](Vector.empty)
        scope <- OutputScope.create
        interrupt <- Ref.of[IO, Boolean](false)
        ports = ClassifyPorts(_ => IO.unit, (rows, _) =>
          scope.current.flatMap: id =>
            val results = rows.map(row => TimelineWriter.checkpointIdentity(id, row) -> row)
            published.update(_ ++ results) *> interrupt.getAndSet(false).flatMap(fail =>
              IO.raiseWhen(fail)(IllegalStateException("publication receipt lost"))), outputScope = Some(scope))
        _ <- appoint(url, token, 1)
        _ <- ClassifyStreams.openEdge(machine, ports, EdgeCheckpointConfig(url, token, target, 1, "first-process")).use: (old, _) =>
          for
            _ <- accept(old, first, acks)
            firstAcks <- acks.get
            _ = assertEquals(firstAcks, Vector(first.eventId))
            firstOutputs <- published.get
            _ <- interrupt.set(true)
            uncertain <- accept(old, second, acks).attempt
            _ = assertEquals(uncertain.left.toOption.map(_.getMessage), Some("publication receipt lost"))
            before <- published.get
            beforeTakeoverAcks <- acks.get
            _ = assertEquals(beforeTakeoverAcks, Vector(first.eventId))
            _ = assert(before.size > firstOutputs.size, "the interrupted publication emitted a phase")
            _ <- appoint(url, token, 2)
            _ <- ClassifyStreams.openEdge(machine, ports, EdgeCheckpointConfig(url, token, target, 2, "second-process")).use: (next, _) =>
              for
                stale <- accept(old, second, acks).attempt
                _ = assert(stale.isLeft)
                _ <- next.flush
                flushed <- published.get
                _ = assertEquals(flushed.drop(before.size).map(_._1), before.drop(firstOutputs.size).map(_._1))
                _ <- accept(next, second, acks)
                _ <- accept(next, closed, acks)
                after <- published.get
                sealedHot = after.flatMap(_._2.asObject).filter(row =>
                  row("name").flatMap(_.asString).contains("hot") && row("duration").flatMap(_.asNumber).exists(_.toDouble > 0))
                _ = assert(sealedHot.nonEmpty)
                _ = assert(sealedHot.forall(_("start_time").flatMap(_.asString).contains("1970-01-01T00:00:01Z")))
                completedAcks <- acks.get
                _ = assertEquals(completedAcks, Vector(first.eventId, second.eventId, closed.eventId))
              yield ()
          yield ()
      yield ()
