package scada.processing.runtime

import cats.effect.IO
import cats.syntax.all.*
import io.circe.Json
import io.circe.parser.parse
import io.circe.syntax.*
import io.yarkivaev.streamworker.{OutputId, OutputScope}
import scada.processing.infra.stomp.{StompFrame, StompSender}

/** Publishes processor commands to the durable timeline input. */
final class BrokerTimelinePublisher(
    sender: StompSender,
    destination: String,
    generation: String => IO[Option[Long]],
    scope: OutputScope,
    certify: (Option[OutputId], String, Json) => IO[Unit] = (_, _, _) => IO.unit,
    identify: (Option[OutputId], Json) => String = TimelineWriter.identity
) extends StompSender:

  def send(frame: StompFrame): IO[Unit] =
    for
      payload <- IO.fromEither(parse(frame.body))
      machine <- IO.fromEither(payload.hcursor.get[String]("machine"))
      _ <- applyMessage(machine, payload)
    yield ()

  def applyMessage(machine: String, payload: Json): IO[Unit] = applyMessages(machine, Vector(payload))

  def applyMessages(machine: String, payloads: Vector[Json]): IO[Unit] =
    IO.raiseUnless(payloads.forall(_.hcursor.get[String]("machine").contains(machine)))(
      IllegalArgumentException("Timeline command machine does not match its writer")) *>
      payloads.grouped(64).toVector.traverse_(batch => batch.traverse(frame(machine, _)).flatMap(sender.sendAll))

  private[runtime] def applyRepair(machine: String, outputId: String, payload: Json): IO[Unit] =
    frame(machine, payload, Some(outputId)).flatMap(sender.send)

  private def frame(machine: String, payload: Json, repairId: Option[String] = None): IO[StompFrame] =
    val command = payload.mapObject(_.remove("processorOutput"))
    for
      owner <- generation(machine)
      output <- scope.current
      outputId = repairId.getOrElse(identify(output, command))
      receipt <- IO.randomUUID
      metadata = List("outputId" -> outputId.asJson) ++ owner.toList.map(value => "generation" -> value.asJson)
      body = command.mapObject(_.add("processorOutput", Json.obj(metadata*)))
      _ <- certify(output, outputId, body)
      message = StompFrame.send(destination, "", body.noSpaces)
    yield message.copy(headers = message.headers.updated("receipt", receipt.toString))
