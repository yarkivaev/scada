package scada.processing.runtime

import cats.effect.IO
import cats.syntax.all.*
import doobie.Update
import doobie.implicits.*
import io.circe.Json
import io.yarkivaev.temporal.Observation
import scada.processing.infra.stomp.{StompFrame, StompSender}

private[runtime] object ClassifyLateInput:
  def save(db: WorkerDatabase, machine: String, observations: Vector[Observation]): IO[Unit] =
    val insert = Update[(String, String, String, Long, Double)]("""
      INSERT INTO classifier_late_input (task_id, event_id, channel, time_ms, value)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (task_id, event_id) DO NOTHING
    """)
    insert.updateMany(observations.map(point => (machine, point.eventId, point.channel, point.time, point.value)))
      .transact(db.transactor).void

  def forward(sender: StompSender, machine: String, observations: Vector[Observation], predeclared: Boolean = false): IO[Unit] =
    val prefix = if predeclared then "/amq/queue" else "/queue"
    observations.grouped(64).toVector.traverse_ { batch =>
      batch.traverse(point => IO.randomUUID.map: receipt =>
        val body = Json.obj("machine" -> Json.fromString(machine), "eventId" -> Json.fromString(point.eventId),
          "channel" -> Json.fromString(point.channel), "timeMs" -> Json.fromLong(point.time),
          "value" -> Json.fromDoubleOrNull(point.value))
        val frame = StompFrame.send(s"$prefix/scada.classify.late.$machine", "", body.noSpaces)
        frame.copy(headers = frame.headers.updated("receipt", receipt.toString))
      ).flatMap(sender.sendAll)
    }
