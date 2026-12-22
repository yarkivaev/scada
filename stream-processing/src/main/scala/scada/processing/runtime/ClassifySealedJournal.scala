package scada.processing.runtime

import cats.effect.IO
import cats.syntax.all.*
import doobie.{ConnectionIO, Update}
import doobie.implicits.*
import io.circe.Json
import io.circe.parser.parse
import io.yarkivaev.temporal.Observation
import scada.processing.core.MachineConfig

/** Internal replay state for one leased broker input. Source telemetry is never queried. */
private[runtime] final class ClassifySealedJournal(db: WorkerDatabase, machine: MachineConfig, rules: String):
  private val task = machine.id.raw
  private val horizon = 6L * 60 * 60 * 1000
  private val readLimit = 65536

  private case class Sample(eventId: String, channel: String, time: Long, value: Double, pending: Boolean):
    def point: Observation = Observation(eventId, channel, time, value)

  private case class Repair(id: String, outputId: String, rules: String, from: Long, until: Long, command: String, due: Boolean)

  private val insert = Update[(String, String, String, Long, Double, String, Boolean)]("""
    INSERT INTO classifier_observation_journal(task_id,event_id,channel,time_ms,value,rules,pending)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING
  """)

  private def entries(points: Vector[Observation], sealedAt: Long => Boolean) =
    points.map(p => (task, p.eventId, p.channel, p.time, p.value, rules, sealedAt(p.time)))

  def stage(points: Vector[Observation], sealedAt: Long => Boolean): IO[Vector[Observation]] =
    val ids = Json.arr(points.map(point => Json.fromString(point.eventId))*).noSpaces
    val staged = insert.updateMany(entries(points, sealedAt)) *> sql"""
      SELECT event_id, channel, time_ms, value, pending FROM classifier_observation_journal
      WHERE task_id = $task AND rules = $rules AND event_id IN
        (SELECT jsonb_array_elements_text($ids::jsonb))
    """.query[Sample].to[Vector]
    staged.transact(db.transactor).map: saved =>
      val accepted = saved.iterator.filterNot(_.pending).map(_.point).toSet
      points.filter(point => accepted(point) && !sealedAt(point.time))

  def defer(points: Vector[Observation]): IO[Unit] =
    val ids = Json.arr(points.map(point => Json.fromString(point.eventId))*).noSpaces
    (insert.updateMany(entries(points, _ => true)) *> sql"""
      UPDATE classifier_observation_journal SET pending = true, next_attempt = now()
      WHERE task_id = $task AND rules = $rules AND NOT pending
        AND event_id IN (SELECT jsonb_array_elements_text($ids::jsonb))
    """.update.run).transact(db.transactor).void

  def repair(publish: (String, Json) => IO[Unit]): IO[Unit] =
    (load.flatMap:
      case Some(repair) =>
        confirmed(repair).flatMap:
          case Some(applied) => complete(repair, applied).as(None)
          case None => Option.when(repair.due)(repair).pure[ConnectionIO]
      case None => prepare
    ).transact(db.transactor).flatMap: due =>
      due.traverse_ { repair =>
        IO.fromEither(parse(repair.command)).flatMap(publish(repair.outputId, _)) *>
          sql"""
            UPDATE classifier_repair_outbox SET next_attempt = now() + interval '30 seconds'
            WHERE task_id = $task AND repair_id = ${repair.id}
          """.update.run.transact(db.transactor).void
      }

  private def load: ConnectionIO[Option[Repair]] =
    sql"""
      SELECT repair_id, output_id, rules, from_ms, until_ms, command, next_attempt <= now()
      FROM classifier_repair_outbox WHERE task_id = $task
    """.query[Repair].option

  private def confirmed(repair: Repair): ConnectionIO[Option[Boolean]] =
    sql"""
      SELECT (outcome->>'applied')::boolean FROM segment_write_receipts
      WHERE machine = $task AND output_id = ${repair.outputId}
    """.query[Boolean].option

  private def complete(repair: Repair, applied: Boolean): ConnectionIO[Unit] =
    sql"""
      UPDATE classifier_observation_journal
      SET pending = NOT $applied, next_attempt = now() + interval '5 minutes'
      WHERE task_id = $task AND rules = ${repair.rules} AND pending
        AND time_ms BETWEEN ${repair.from} AND ${repair.until}
        AND next_attempt = 'infinity'
    """.update.run *>
      sql"DELETE FROM classifier_repair_outbox WHERE task_id = $task AND repair_id = ${repair.id}".update.run.void

  private def prepare: ConnectionIO[Option[Repair]] =
    sql"""
      SELECT time_ms FROM classifier_observation_journal
      WHERE task_id = $task AND rules = $rules AND pending AND next_attempt < now() - interval '3 seconds'
      ORDER BY next_attempt, time_ms LIMIT 1
    """.query[Long].option.flatMap(_.traverse(prepareAt).map(_.flatten))

  private def prepareAt(at: Long): ConnectionIO[Option[Repair]] =
    val from = at - horizon
    val until = at + horizon
    sql"""
      SELECT event_id, channel, time_ms, value, pending FROM classifier_observation_journal
      WHERE task_id = $task AND rules = $rules AND time_ms BETWEEN $from AND $until
      ORDER BY time_ms, channel LIMIT ${readLimit + 1}
    """.query[Sample].to[Vector].flatMap: batch =>
      val (pending, accepted) = batch.partition(_.pending)
      val plans = if batch.size > readLimit then Vector.empty
        else ClassifySealedHistory.replacements(machine, accepted.map(_.point), pending.map(_.point))
      plans.headOption match
        case Some(correction) =>
          val command = correction.mapObject(_.add("sealedReplay", Json.True))
          val id = java.util.UUID.randomUUID().toString
          val outputId = HistoryClient.fingerprint(Json.arr(Json.fromString(task), Json.fromString(id), command))
          val repair = Repair(id, outputId, rules, from, until, command.noSpaces, true)
          sql"""
            INSERT INTO classifier_repair_outbox(task_id,repair_id,output_id,rules,from_ms,until_ms,command)
            VALUES ($task,$id,$outputId,$rules,$from,$until,${repair.command})
          """.update.run *> postpone(from, until, staged = true).as(Some(repair))
        case None => postpone(from, until, staged = false).as(None)

  private def postpone(from: Long, until: Long, staged: Boolean): ConnectionIO[Unit] =
    sql"""
      UPDATE classifier_observation_journal
      SET next_attempt = CASE WHEN $staged THEN 'infinity'::timestamptz ELSE now() + interval '30 seconds' END
      WHERE task_id = $task AND rules = $rules AND pending AND time_ms BETWEEN $from AND $until
    """.update.run.void
