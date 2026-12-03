package scada.processing.runtime

import cats.effect.IO
import cats.syntax.all.*
import doobie.{ConnectionIO, Fragment, WeakAsync}
import doobie.implicits.*
import doobie.postgres.implicits.*
import io.circe.{Decoder, Encoder, Json}
import io.circe.parser.{decode, parse}
import io.circe.syntax.*
import io.yarkivaev.segmentation.{HistoryState, ObservedSegmentation}
import io.yarkivaev.segmentation.ObservedSegmentation.State
import io.yarkivaev.streamworker.{OutputId, ProcessorVersion, TaskIdentity}
import io.yarkivaev.temporal.Observation

/** Fold a legacy tape on the database cursor before loading its checkpoint document into the worker. */
private[runtime] object ClassifyCheckpointUpgrade:
  private val outputChunkSize = 64
  // Shared by all classifier tasks using this database. PostgreSQL releases it on rollback or disconnect.
  private val migrationLock = sql"""
    SELECT 1 FROM pg_advisory_xact_lock(hashtext('scada'), hashtext('classifier-checkpoint-upgrade'))
  """.query[Int].unique.void
  private final case class Tape(
      start: Option[Long], state: State, tail: Vector[(Long, Map[String, Observation])]
  )

  def run(db: WorkerDatabase, task: TaskIdentity, version: ProcessorVersion, classifier: ObservedSegmentation,
      budget: Int, rules: String)(using Decoder[Observation], Encoder[Observation], Encoder[HistoryState]): IO[Unit] =
    val filters = fr"task_id = ${task.taskId} AND input_id = ${task.inputId} AND run_id = ${task.runId}"
    val owned = filters ++ fr"AND ownership = ${db.generation}"
    val legacy = sql"""
      SELECT revision, ARRAY(SELECT jsonb_object_keys(COALESCE(document #> '{state,tapes}', '{}'::jsonb)))
      FROM stream_worker_checkpoint WHERE
    """ ++ owned ++ sql"""
        AND document #> '{state,prefixes}' IS NULL
        AND document #>> '{version,implementation}' = ${version.implementation}
        AND document #>> '{version,rules}' = ${version.rules}
        AND document #>> '{version,stateSchema}' = ${version.stateSchema}
    """
    val check = (sql"SELECT document #>> '{state,rules}' FROM stream_worker_checkpoint WHERE " ++ owned)
      .query[Option[String]].unique.flatMap:
        case Some(previous) if previous != rules =>
          doobie.free.connection.raiseError(IllegalStateException(s"Classifier rules changed for ${task.taskId}; replay required"))
        case _ => ().pure[ConnectionIO]
    val upgrade = legacy.query[(Long, List[String])].option.flatMap:
      case None => ().pure[ConnectionIO]
      case Some((revision, ids)) =>
        ids.traverse(id => compact(owned, id, classifier, budget / ids.size.max(1)).map(id -> _)).flatMap: tapes =>
          val prefixes = Json.obj(tapes.flatMap((id, data) => ClassifyTape.checkpoint(data.state).map(id -> _.asJson))*)
          val starts = Json.obj(tapes.flatMap((id, data) => data.start.map(id -> Json.fromLong(_)))*)
          val retained = Json.obj(tapes.map((id, data) => id -> Json.obj(
            "rows" -> Json.obj(data.tail.map((time, group) => time.toString -> group.asJson)*),
            "seen" -> data.tail.iterator.flatMap(_._2.valuesIterator).map(_.eventId).toSet.asJson
          ))*)
          tapes.traverse((id, data) => knownClosed(owned, id, ClassifyTape.checkpoint(data.state)).map(id -> _)).flatMap: closed =>
            val next = Math.incrementExact(revision)
            for
              header <- fields(owned, Nil, List("task", "version", "position"))
              state <- fields(owned, List("state"), List("pool", "stored", "retired", "recentEvents"))
              compacted = Json.obj((state ++ List("prefixes" -> prefixes, "tapeStarts" -> starts, "tapes" -> retained,
                "rules" -> Json.fromString(rules), "lastClosed" -> Json.obj(closed*)))*)
              replacement = Json.obj((header ++ List("revision" -> Json.fromLong(next), "state" -> compacted))*).noSpaces
              // Keep the outbox on the server, without copying the discarded legacy tape into the new value.
              update = sql"""
                UPDATE stream_worker_checkpoint
                SET revision = $next, document = $replacement::jsonb ||
                  jsonb_build_object('pendingOutputs', document -> 'pendingOutputs')
                WHERE
              """ ++ owned ++ fr"AND revision = $revision"
              changed <- update.update.run
              _ <- requireUpdate(changed)
            yield ()
    (migrationLock *> check *> upgrade).transact(db.transactor)

  private def fields(owned: Fragment, parent: List[String], names: List[String]): ConnectionIO[List[(String, Json)]] =
    names.traverse: name =>
      val path = parent :+ name
      (sql"SELECT (document #> $path)::text FROM stream_worker_checkpoint WHERE " ++ owned)
        .query[Option[String]].unique.flatMap(body =>
          body.traverse(value => parse(value).liftTo[ConnectionIO]).map(_.map(name -> _)))
    .map(_.flatten)

  private def requireUpdate(changed: Int): ConnectionIO[Unit] =
    if changed == 1 then ().pure[ConnectionIO]
    else doobie.free.connection.raiseError(IllegalStateException("Classifier checkpoint changed during upgrade"))

  /** Drain old, unpaged broker outputs before the checkpoint decoder reads their JSON. */
  def drainOversized(db: WorkerDatabase, task: TaskIdentity, ports: ClassifyPorts): IO[Unit] =
    val owned = fr"""task_id = ${task.taskId} AND input_id = ${task.inputId} AND run_id = ${task.runId}
                     AND ownership = ${db.generation}"""
    val oversized = sql"""
      SELECT revision FROM stream_worker_checkpoint WHERE
    """ ++ owned ++ sql"""
        AND pg_column_size(document -> 'pendingOutputs') > 1048576
        AND NOT EXISTS (
          SELECT FROM jsonb_array_elements(document -> 'pendingOutputs') AS pending
          WHERE pending #>> '{value,publication,revision}' IS NOT NULL
             OR pending #>> '{value,deferred}' IS NOT NULL
        )
    """
    WeakAsync.liftK[IO, ConnectionIO].use { lift =>
      val drainLegacy = oversized.query[Long].option.flatMap:
        case None => ().pure[ConnectionIO]
        case Some(revision) => drainRows(owned, revision, task, ports, lift)
      (migrationLock *> drainLegacy).transact(db.transactor)
    }

  private def drainRows(owned: Fragment, revision: Long, task: TaskIdentity, ports: ClassifyPorts,
      lift: cats.~>[IO, ConnectionIO]): ConnectionIO[Unit] =
    val rows = sql"""
      SELECT (pending.value #>> '{id,position}')::bigint, (pending.value #>> '{id,index}')::integer,
             (pending.value #>> '{value,publication,historical}')::boolean, row.value::text
      FROM stream_worker_checkpoint
      CROSS JOIN LATERAL jsonb_array_elements(document -> 'pendingOutputs') WITH ORDINALITY pending
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(pending.value #> '{value,publication,rows}') = 'array'
             THEN pending.value #> '{value,publication,rows}' ELSE '[]'::jsonb END) WITH ORDINALITY row
      WHERE
    """ ++ owned ++ fr"""AND revision = $revision
      AND (pending.value #>> '{value,publication,admitted}')::boolean ORDER BY pending.ordinality, row.ordinality"""
    val drain = rows.query[(Long, Int, Boolean, String)].streamWithChunkSize(outputChunkSize)
      .evalMap((position, index, historical, body) =>
        parse(body).liftTo[ConnectionIO].map(row => ((position, index, historical), row)))
      .chunkN(outputChunkSize).evalMap: chunk =>
        chunk.toVector.groupMap(_._1)(_._2).toList.sortBy((id, _) => (id._1, id._2)).traverse_ {
          case ((position, index, historical), values) =>
            val send = ports.announce(values, historical)
            lift(ports.outputScope.fold(send)(_.within(OutputId(task, position, index))(send)))
        }
    val next = Math.incrementExact(revision)
    val clear = sql"""
      UPDATE stream_worker_checkpoint
      SET revision = $next, document = (document - 'pendingOutputs') ||
        jsonb_build_object('revision', $next::bigint, 'pendingOutputs', '[]'::jsonb)
      WHERE
    """ ++ owned ++ fr"AND revision = $revision"
    drain.compile.drain *> clear.update.run.flatMap(requireUpdate)

  private def compact(owned: Fragment, id: String, classifier: ObservedSegmentation, capacity: Int)
      (using Decoder[Observation]): ConnectionIO[Tape] =
    val rows = sql"""
      SELECT item.key::bigint, item.value::text, row_number() OVER (ORDER BY item.key::bigint), count(*) OVER ()
      FROM stream_worker_checkpoint
      CROSS JOIN LATERAL jsonb_each(document #> ARRAY['state','tapes',$id,'rows']) item
      WHERE
    """ ++ owned ++ fr"ORDER BY item.key::bigint"
    rows.query[(Long, String, Long, Long)].streamWithChunkSize(128)
      .evalMap((time, body, index, total) =>
        decode[Map[String, Observation]](body).liftTo[ConnectionIO].map(group => (time, group, index <= total - capacity)))
      .compile.fold(Tape(None, classifier.initial(None), Vector.empty)):
        case (tape, (time, group, prefix)) =>
          val started = tape.start.fold(tape.copy(start = Some(time)))(_ => tape)
          if prefix then started.copy(state = ClassifyTape.step(classifier, tape.state, time, group).state)
          else started.copy(tail = started.tail :+ (time -> group))

  private def knownClosed(owned: Fragment, id: String, prefix: Option[HistoryState]): ConnectionIO[Json] =
    val filter = prefix.fold(Fragment.empty): anchor =>
      val start = anchor.segment.fold(anchor.position)(_.start)
      fr"AND (row.value ->> 'end_time')::timestamptz >= to_timestamp($start::double precision / 1000)"
    val rows = sql"""
      SELECT COALESCE(jsonb_agg(row.value), '[]'::jsonb)::text FROM stream_worker_checkpoint
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(document #> ARRAY['state','lastClosed',$id]) = 'array'
             THEN document #> ARRAY['state','lastClosed',$id] ELSE '[]'::jsonb END) row
      WHERE
    """ ++ owned ++ filter
    rows.query[String].unique.flatMap(body => parse(body).liftTo[ConnectionIO])
