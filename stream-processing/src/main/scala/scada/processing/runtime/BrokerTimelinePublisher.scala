package scada.processing.runtime

import cats.effect.IO
import io.circe.Json
import io.circe.parser.parse
import io.circe.syntax.*
import io.yarkivaev.streamworker.OutputScope
import scada.processing.infra.stomp.{StompFrame, StompSender}

/** Publishes processor commands to the durable timeline input. */
final class BrokerTimelinePublisher(
    sender: StompSender,
    destination: String,
    generation: String => IO[Option[Long]],
    scope: OutputScope
) extends StompSender:

  def send(frame: StompFrame): IO[Unit] =
    for
      payload <- IO.fromEither(parse(frame.body))
      machine <- IO.fromEither(payload.hcursor.get[String]("machine"))
      _ <- publish(machine, payload)
    yield ()

  def applyMessage(machine: String, payload: Json): IO[Unit] =
    IO.raiseUnless(payload.hcursor.get[String]("machine").contains(machine))(
      IllegalArgumentException("Timeline command machine does not match its writer")) *>
      publish(machine, payload)

  private def publish(machine: String, payload: Json): IO[Unit] =
    val command = payload.mapObject(_.remove("processorOutput"))
    for
      owner <- generation(machine)
      outputId <- scope.current.map(TimelineWriter.identity(_, command))
      receipt <- IO.randomUUID
      metadata = List("outputId" -> outputId.asJson) ++ owner.toList.map(value => "generation" -> value.asJson)
      body = command.mapObject(_.add("processorOutput", Json.obj(metadata*)))
      frame = StompFrame.send(destination, "", body.noSpaces)
      _ <- sender.send(frame.copy(headers = frame.headers.updated("receipt", receipt.toString)))
    yield ()
