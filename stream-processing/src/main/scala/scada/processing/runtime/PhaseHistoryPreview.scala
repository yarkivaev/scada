package scada.processing.runtime

import cats.effect.{ExitCode, IO, IOApp}
import io.circe.{Decoder, Json}
import io.circe.generic.semiauto.deriveDecoder
import io.circe.parser.decode
import io.yarkivaev.temporal.Observation
import java.nio.file.{Files, Path}
import scada.processing.infra.config.ConfigLoad

/** Recalculate a certified input window without starting the live worker. */
object PhaseHistoryPreview extends IOApp:
  private final case class Point(eventId: String, channel: String, timeMs: Long, value: Double):
    def observation: Observation = Observation(eventId, channel, timeMs, value)
  private final case class Range(start: Long, end: Long)
  private final case class Input(machine: String, accepted: Vector[Point], delayed: Vector[Point], recoveryRange: Option[Range])
  private given Decoder[Point] = deriveDecoder
  private given Decoder[Range] = deriveDecoder
  private given Decoder[Input] = deriveDecoder

  override def run(args: List[String]): IO[ExitCode] = args match
    case configPath :: inputPath :: Nil =>
      for
        machines <- new ConfigLoad(env = Map.empty).loadMachines(configPath)
        document <- IO.blocking(Files.readString(Path.of(inputPath)))
        input <- IO.fromEither(decode[Input](document))
        machine <- IO.fromOption(machines.find(_.id.raw == input.machine))(
          IllegalArgumentException("The historical rules do not contain the requested machine"))
        points = input.accepted.map(_.observation)
        result = input.recoveryRange match
          case Some(range) => ClassifySealedHistory.closedRows(machine, points, range.start, range.end)
          case None => ClassifySealedHistory.replacements(machine, points, input.delayed.map(_.observation))
        _ <- IO.println(Json.arr(result*).noSpaces)
      yield ExitCode.Success
    case _ => IO.raiseError(IllegalArgumentException("Expected a classifier config and a preview input file"))
