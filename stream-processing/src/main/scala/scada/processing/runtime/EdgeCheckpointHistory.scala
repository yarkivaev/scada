package scada.processing.runtime

import io.circe.{Codec, Decoder, Encoder, Json}
import io.circe.generic.semiauto.deriveDecoder
import io.circe.syntax.*
import io.yarkivaev.temporal.{History, Observation}
import scala.collection.immutable.TreeMap

/** The group keys already carry each observation's timestamp and channel. */
private[runtime] object EdgeCheckpointHistory:
  private given Decoder[Observation] = deriveDecoder
  private val legacy = Decoder.forProduct2("rows", "seen")(
    (rows: Map[Long, Map[String, Observation]], seen: Set[String]) => History(TreeMap.from(rows), seen))

  private type Points = Map[Long, Map[String, (Option[String], Double)]]

  private def derivedId(channel: String, time: Long, value: Double): String = s"$channel:$time:$value"

  private def encode(history: History): Json =
    val points: Points = history.rows.iterator.map { case (time, channels) =>
      time -> channels.map { case (channel, point) =>
        val explicitId = Option.when(point.eventId != derivedId(channel, time, point.value))(point.eventId)
        channel -> (explicitId, point.value)
      }
    }.toMap
    val inRows = history.rows.valuesIterator.flatMap(_.valuesIterator).map(_.eventId).toSet
    Json.obj("points" -> points.asJson, "additionalSeen" -> (history.seen -- inRows).asJson)

  private val compact = Decoder.forProduct2("points", "additionalSeen")((points: Points, extra: Set[String]) =>
    val rows = TreeMap.from(points.iterator.map { case (time, channels) =>
      time -> channels.map { case (channel, (eventId, value)) =>
        channel -> Observation(eventId.getOrElse(derivedId(channel, time, value)), channel, time, value)
      }
    })
    History(rows, extra ++ rows.valuesIterator.flatMap(_.valuesIterator).map(_.eventId)))

  val codec: Codec[History] = Codec.from(Decoder.instance(cursor =>
    if cursor.downField("points").succeeded then compact(cursor) else legacy(cursor)), Encoder.instance(encode))
