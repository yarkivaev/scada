package scada.processing.infra

import cats.effect.IO
import io.circe.Json
import io.yarkivaev.temporal.Observation

/** Last durably applied delivery on one physical journal. */
final case class ClassifierStreamAnchor(incarnation: String, offset: String, eventId: String)

private[processing] final case class StreamDecision(destination: String, body: Json, legacyWire: Option[Boolean] = None)

private[processing] final case class ClassifierStreamRecord(
    sourceId: String,
    anchor: ClassifierStreamAnchor,
    payload: Option[Either[StreamDecision, Observation]],
    acknowledge: IO[Unit]
)
