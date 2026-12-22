package scada.processing.runtime

import cats.effect.{IO, Ref}
import cats.syntax.all.*
import doobie.Fragment
import doobie.implicits.*
import fs2.Stream
import io.circe.Json
import io.yarkivaev.segmentation.{Condition, SegmentDef}
import io.yarkivaev.streamworker.OutputScope
import io.yarkivaev.temporal.Observation
import java.time.Instant
import munit.CatsEffectSuite
import scada.processing.core.{MachineConfig, MachineId}
import scala.concurrent.duration.*

final class ClassifyLoadSpec extends CatsEffectSuite:
  override val munitTimeout = 4.minutes

  private def machine = MachineConfig(MachineId(s"test-press-${java.util.UUID.randomUUID()}"),
    List(SegmentDef("running", Condition.Above("power", 5)), SegmentDef("idle", Condition.Below("power", 5))),
    Nil, 15)

  private def legacyTape(id: String, samples: Long) = sql"""
    WITH samples AS (
      SELECT (i * 1000) AS time_ms, repeat(md5(i::text), 20) AS event_id
      FROM generate_series(1::bigint, $samples) i
    ), tape AS (
      SELECT jsonb_object_agg(time_ms::text, jsonb_build_object('power', jsonb_build_object(
        'eventId', event_id, 'time', time_ms, 'channel', 'power', 'value', 10))) AS rows,
        jsonb_agg(event_id) AS seen
      FROM samples
    )
    UPDATE stream_worker_checkpoint SET document = document || jsonb_build_object(
      'state', jsonb_set((document -> 'state') - 'prefixes' - 'tapeStarts',
        '{pool,cursors,streams,0,position}', to_jsonb($samples::bigint * 1000)) ||
        jsonb_build_object('tapes', jsonb_build_object('1', jsonb_build_object('rows', tape.rows, 'seen', tape.seen)))
    ) FROM tape WHERE task_id = $id
  """.update.run

  for url <- sys.env.get("SCADA_STREAM_WORKER_TEST_JDBC") do
    val xa = doobie.Transactor.fromDriverManager[IO]("org.postgresql.Driver", url,
      sys.env.getOrElse("PGUSER", sys.props("user.name")), sys.env.getOrElse("PGPASSWORD", ""), None)

    test("a sustained broker backlog keeps restart state bounded and preserves an open phase"):
      val fixture = machine
      val start = 1000000L
      val size = 12288
      val transition = start + size * 1000L
      val points = Stream.range(0, size).map(i => Observation(s"reading-$i", "power", start + i * 1000L, 10.0))
      val checkpointSize = sql"""
        SELECT octet_length(document::text) FROM stream_worker_checkpoint WHERE task_id = ${fixture.id.raw}
      """.query[Int].unique.transact(xa)
      val cleanup = sql"DELETE FROM stream_worker_checkpoint WHERE task_id = ${fixture.id.raw}".update.run.transact(xa).void
      (for
        acked <- Ref.of[IO, Int](0)
        phases <- Ref.of[IO, Map[String, Json]](Map.empty)
        ports = ClassifyPorts(_ => IO.unit, (rows, _) =>
          phases.update(current => current ++ rows.map(row => row.hcursor.get[String]("start_time").toOption.get -> row)))
        first <- ClassifyStreams.open(fixture, Vector.empty, ports, database = Some(WorkerDatabase(xa, 1)))
        _ <- first.consumeBroker(points.map(_ -> acked.update(_ + 1))).compile.drain
        bytes <- checkpointSize
        _ = assert(bytes < 1024 * 1024, s"restart checkpoint grew to $bytes bytes")
        resumed <- ClassifyStreams.open(fixture, Vector.empty, ports, database = Some(WorkerDatabase(xa, 2)))
        _ <- resumed.consumeBroker(Stream.emit(Observation("stop", "power", transition, 0.0) ->
          acked.update(_ + 1))).compile.drain
        count <- acked.get
        rows <- phases.get
      yield
        assertEquals(count, size + 1)
        assertEquals(rows.size, 2)
        val running = rows(Instant.ofEpochMilli(start).toString).hcursor
        assertEquals(running.get[String]("name").toOption, Some("running"))
        assertEquals(running.get[String]("end_time").toOption, Some(Instant.ofEpochMilli(transition - 1000L).toString))
        assertEquals(running.get[Double]("duration").toOption, Some(size.toDouble - 1))
        val idle = rows(Instant.ofEpochMilli(transition).toString).hcursor
        assertEquals(idle.get[String]("name").toOption, Some("idle"))
        assertEquals(idle.get[Double]("duration").toOption, Some(0.0))
      ).guarantee(cleanup)

    test("a sealed observation is durably saved before ACK and redelivery does not create duplicates"):
      val fixture = machine
      val id = fixture.id.raw
      val late = Observation("late-observation", "power", 1000L, 0.0)
      val seed = Stream.range(0, 2048).map(i => Observation(s"sample-$i", "power", i * 1000L, 10.0))
      val read = sql"SELECT time_ms, value FROM classifier_late_input WHERE task_id = $id".query[(Long, Double)].to[Vector].transact(xa)
      val cleanup = (sql"DELETE FROM classifier_late_input WHERE task_id = $id".update.run *>
        sql"DELETE FROM stream_worker_checkpoint WHERE task_id = $id".update.run).transact(xa).void
      (for
        acked <- Ref.of[IO, Int](0)
        first <- ClassifyStreams.open(fixture, Vector.empty, ClassifyPorts(_ => IO.unit, (_, _) => IO.unit,
          defer = _ => IO.raiseError(RuntimeException("storage unavailable"))), database = Some(WorkerDatabase(xa, 1)))
        _ <- first.consumeBroker(seed.map(_ -> IO.unit)).compile.drain
        input = Stream.emit(late -> read.flatMap(rows => IO(assertEquals(rows, Vector(1000L -> 0.0)))) *> acked.update(_ + 1))
        failed <- first.consumeBroker(input).compile.drain.attempt
        before <- acked.get
        db = WorkerDatabase(xa, 2)
        second <- ClassifyStreams.open(fixture, Vector.empty, ClassifyPorts(_ => IO.unit, (_, _) => IO.unit,
          defer = ClassifyLateInput.save(db, id, _)), database = Some(db))
        _ <- second.flush
        _ <- second.consumeBroker(input).compile.drain
        after <- acked.get
        rows <- read
      yield
        assert(failed.isLeft)
        assertEquals(before, 0)
        assertEquals(after, 1)
        assertEquals(rows, Vector(1000L -> 0.0))
      ).guarantee(cleanup)

    test("upgrade folds a large legacy tape without replacing its pending publication"):
      val fixture = machine
      val id = fixture.id.raw
      val samples = 20000L
      val oldTape = legacyTape(id, samples).transact(xa)
      val size = sql"SELECT octet_length(document::text) FROM stream_worker_checkpoint WHERE task_id = $id"
        .query[Int].unique.transact(xa)
      val cleanup = sql"DELETE FROM stream_worker_checkpoint WHERE task_id = $id".update.run.transact(xa).void
      (for
        output <- Ref.of[IO, Vector[Json]](Vector.empty)
        ports = ClassifyPorts(_ => IO.unit, (rows, _) => output.update(_ ++ rows))
        first <- ClassifyStreams.open(fixture, Vector.empty,
          ports.copy(announce = (_, _) => IO.raiseError(RuntimeException("writer unavailable"))),
          database = Some(WorkerDatabase(xa, 1)))
        failed <- first.consumeBroker(Stream.emit(Observation("initial", "power", 1000L, 10.0) -> IO.unit))
          .compile.drain.attempt
        _ <- oldTape
        before <- size
        resumed <- ClassifyStreams.open(fixture, Vector.empty, ports,
          database = Some(WorkerDatabase(xa, 2)), upgradeBrokerCheckpoint = true)
        after <- size
        _ <- resumed.flush
        _ <- resumed.consumeBroker(Stream.emit(Observation("stop", "power", (samples + 1) * 1000L, 0.0) -> IO.unit))
          .compile.drain
        published <- output.get
      yield
        assert(failed.isLeft)
        assert(before > 25 * 1024 * 1024, s"legacy fixture was only $before bytes")
        assert(after < 2 * 1024 * 1024, s"upgraded checkpoint grew to $after bytes")
        assertEquals(published.map(_.hcursor.get[String]("name").toOption.get), Vector("running", "running", "idle"))
        assertEquals(published(1).hcursor.get[String]("start_time").toOption, Some("1970-01-01T00:00:01Z"))
        assertEquals(published(1).hcursor.get[Double]("duration").toOption, Some(samples.toDouble - 1))
      ).guarantee(cleanup)

    test("workers upgrading legacy tapes on separate connections never rewrite them concurrently"):
      val machines = List(machine, machine)
      val schema = s"upgrade_${java.util.UUID.randomUUID().toString.replace("-", "")}"
      val setup = Fragment.const(s"CREATE SCHEMA $schema").update.run *>
        Fragment.const(s"CREATE TABLE $schema.stream_worker_checkpoint (LIKE public.stream_worker_checkpoint INCLUDING ALL)").update.run *>
        Fragment.const(s"""
          CREATE FUNCTION $schema.reject_overlapping_upgrade() RETURNS trigger LANGUAGE plpgsql AS $$$$
          BEGIN
            IF NOT pg_try_advisory_xact_lock(hashtext('$schema'), 0) THEN
              RAISE EXCEPTION 'overlapping heavy checkpoint rewrite';
            END IF;
            PERFORM pg_sleep(3);
            RETURN NEW;
          END $$$$
        """).update.run *>
        Fragment.const(s"""
          CREATE TRIGGER one_upgrade_at_a_time BEFORE UPDATE ON $schema.stream_worker_checkpoint FOR EACH ROW
          WHEN (OLD.document #> '{state,prefixes}' IS NULL AND NEW.document #> '{state,prefixes}' IS NOT NULL)
          EXECUTE FUNCTION $schema.reject_overlapping_upgrade()
        """).update.run
      val cleanup = Fragment.const(s"DROP SCHEMA IF EXISTS $schema CASCADE").update.run.transact(xa).void
      val separator = if url.contains("?") then "&" else "?"
      val scoped = doobie.Transactor.fromDriverManager[IO]("org.postgresql.Driver", s"${url}${separator}currentSchema=$schema",
        sys.env.getOrElse("PGUSER", sys.props("user.name")), sys.env.getOrElse("PGPASSWORD", ""), None)
      val ports = ClassifyPorts(_ => IO.unit, (_, _) => IO.unit)
      (for
        _ <- setup.transact(xa)
        _ <- machines.traverse_ { fixture =>
          ClassifyStreams.open(fixture, Vector.empty, ports, database = Some(WorkerDatabase(scoped, 1))).flatMap: worker =>
            worker.consumeBroker(Stream.emit(Observation("initial", "power", 1000L, 10.0) -> IO.unit)).compile.drain *>
              legacyTape(fixture.id.raw, 28000L).transact(scoped).void
        }
        _ <- machines.parTraverse_(fixture => ClassifyStreams.open(fixture, Vector.empty, ports,
          database = Some(WorkerDatabase(scoped, 2)), upgradeBrokerCheckpoint = true))
        sizes <- sql"SELECT octet_length(document::text) FROM stream_worker_checkpoint".query[Int].to[List].transact(scoped)
      yield
        assertEquals(sizes.size, 2)
        assert(sizes.forall(_ < 2 * 1024 * 1024), sizes.toString)
      ).guarantee(cleanup)

    test("a large pending broker publication resumes in bounded chunks with its original identity"):
      val fixture = machine
      val id = fixture.id.raw
      val largePublication = sql"""
        WITH rows AS (
          SELECT jsonb_agg(jsonb_build_object('number', i, 'metadata', repeat('data', 300)) ORDER BY i) AS payload
          FROM generate_series(1, 1200) i
        )
        UPDATE stream_worker_checkpoint
        SET document = jsonb_set(document, '{pendingOutputs,0,value,publication,rows}', rows.payload)
        FROM rows WHERE task_id = $id
      """.update.run.transact(xa)
      val cleanup = sql"DELETE FROM stream_worker_checkpoint WHERE task_id = $id".update.run.transact(xa).void
      (for
        scope <- OutputScope.create
        observed <- Ref.of[IO, Vector[Int]](Vector.empty)
        ports = ClassifyPorts(_ => IO.unit, (rows, _) =>
          scope.current.flatMap: active =>
            assertEquals(active.map(value => (value.task.taskId, value.position, value.index)), Some((id, 0L, 0)))
            assert(rows.size <= 64)
            observed.update(_ ++ rows.map(_.hcursor.get[Int]("number").toOption.get)),
          outputScope = Some(scope))
        first <- ClassifyStreams.open(fixture, Vector.empty,
          ports.copy(announce = (_, _) => IO.raiseError(RuntimeException("publisher unavailable"))),
          database = Some(WorkerDatabase(xa, 1)))
        failed <- first.consumeBroker(Stream.emit(Observation("initial", "power", 1000L, 10.0) -> IO.unit))
          .compile.drain.attempt
        _ <- largePublication
        resumed <- ClassifyStreams.open(fixture, Vector.empty, ports,
          database = Some(WorkerDatabase(xa, 2)), upgradeBrokerCheckpoint = true)
        _ <- resumed.flush
        numbers <- observed.get
      yield
        assert(failed.isLeft)
        assertEquals(numbers, (1 to 1200).toVector)
      ).guarantee(cleanup)

    test("a checkpoint retains the live seam after the head observations are compacted"):
      val fixture = machine
      val boundary = 100000L
      val liveEnd = boundary + 1500000L
      def point(time: Long, value: Double) = Observation(s"reading-$time", "power", time, value)
      def series(start: Long, size: Int) = Vector.tabulate(size)(i => point(start + i * 1000L, 10.0))
      def feed(worker: ClassifyStreams, points: Vector[Observation]) =
        worker.consumeBroker(Stream.emits(points.map(_ -> IO.unit))).compile.drain
      val cleanup = sql"DELETE FROM stream_worker_checkpoint WHERE task_id = ${fixture.id.raw}".update.run.transact(xa).void
      (for
        published <- Ref.of[IO, Vector[Json]](Vector.empty)
        ports = ClassifyPorts(_ => IO.unit, (rows, _) => published.update(_ ++ rows))
        primary <- ClassifyStreams.open(fixture, Vector.empty, ports, database = Some(WorkerDatabase(xa, 1)))
        _ <- feed(primary, series(0L, 3))
        _ <- feed(primary, series(boundary, 1501))
        reserve <- ClassifyStreams.open(fixture, Vector.empty, ports, database = Some(WorkerDatabase(xa, 2)))
        _ <- feed(reserve, series(3000L, 97))
        _ <- feed(reserve, Vector(point(liveEnd + 1000L, 0.0)))
        rows <- published.get
      yield
        val merged = rows.filter(_.hcursor.get[String]("start_time").contains(Instant.EPOCH.toString)).last
        assertEquals(merged.hcursor.get[String]("end_time").toOption, Some(Instant.ofEpochMilli(liveEnd).toString))
        assertEquals(merged.hcursor.get[Double]("duration").toOption, Some(liveEnd / 1000.0))
        assertEquals(HistoryBus.message(fixture.id, merged).hcursor.downField("recoveredJoin")
          .get[Long]("rightStart").toOption, Some(boundary))
      ).guarantee(cleanup)

  for (gap, expectedEnd) <- List((0L, 121000L), (180000L, 99000L)) do
    test(s"recovered observations join a continuous live phase and preserve real gaps ($gap ms)"):
      val fixture = machine
      def point(time: Long, value: Double) = Observation(s"reading-$time", "power", time, value)
      val old = Vector.tabulate(100)(i => point(i * 1000L, 10.0))
      val live = Vector.tabulate(22)(i => point(100000L + gap + i * 1000L, 10.0))
      val stop = point(122000L + gap, 0.0)
      for
        published <- Ref.of[IO, Vector[Json]](Vector.empty)
        worker <- ClassifyStreams.start(fixture, Vector.empty, (rows, _) => published.update(_ ++ rows))
        feed = (points: Vector[Observation]) => worker.consumeBroker(Stream.emits(points.map(_ -> IO.unit))).compile.drain
        _ <- feed(old.take(3))
        _ <- feed(live :+ stop)
        _ <- feed(old.slice(3, 50))
        _ <- feed(old.drop(50))
        rows <- published.get
      yield
        val at = Instant.ofEpochMilli(0L).toString
        val running = rows.filter(_.hcursor.get[String]("start_time").contains(at)).last.hcursor
        assertEquals(running.get[String]("end_time").toOption, Some(Instant.ofEpochMilli(expectedEnd).toString))
        assertEquals(running.get[Double]("duration").toOption, Some(expectedEnd.toDouble / 1000.0))

  test("a burst containing more islands than fit in a checkpoint still publishes each island"):
    val fixture = machine
    val samples = Vector.tabulate(128)(i => Observation(s"island-$i", "power", i * 60000L, 10.0))
    for
      published <- Ref.of[IO, Vector[String]](Vector.empty)
      worker <- ClassifyStreams.start(fixture, Vector.empty, (rows, _) =>
        published.update(_ ++ rows.map(_.hcursor.get[String]("start_time").toOption.get)))
      _ <- worker.consumeBroker(Stream.emits(samples.map(_ -> IO.unit))).compile.drain
      starts <- published.get
    yield assertEquals(starts, samples.map(sample => Instant.ofEpochMilli(sample.time).toString))

  test("a retired island does not hide an unrelated track in an earlier empty interval"):
    val fixture = machine
    val removed = 10000000L
    val first = Observation("retired", "power", removed, 10.0)
    val samples = Vector.tabulate(64)(i => Observation(s"island-$i", "power", i * 60000L, 10.0))
    val unrelated = Observation("unrelated", "power", removed - 60000L, 10.0)
    val continuation = Observation("continuation", "power", removed + 1000L, 10.0)
    for
      published <- Ref.of[IO, Vector[String]](Vector.empty)
      deferred <- Ref.of[IO, Vector[Observation]](Vector.empty)
      worker <- ClassifyStreams.open(fixture, Vector.empty, ClassifyPorts(_ => IO.unit, (rows, _) =>
        published.update(_ ++ rows.map(_.hcursor.get[String]("start_time").toOption.get)), defer = batch => deferred.update(_ ++ batch)))
      _ <- worker.consumeBroker(Stream.emits((first +: samples).map(_ -> IO.unit))).compile.drain
      _ <- worker.consumeBroker(Stream.emits(Vector(unrelated, continuation).map(_ -> IO.unit))).compile.drain
      starts <- published.get
      parked <- deferred.get
    yield
      assert(starts.contains(Instant.ofEpochMilli(unrelated.time).toString))
      assert(!starts.contains(Instant.ofEpochMilli(continuation.time).toString))
      assertEquals(parked, Vector(continuation))

  test("a retrying task does not cancel the healthy task in the same process"):
    val failure = RuntimeException("temporary output failure")
    for
      attempts <- Ref.of[IO, Int](0)
      peer <- Ref.of[IO, Boolean](false)
      task = Stream.eval(attempts.getAndUpdate(_ + 1)).evalMap:
        case 0 => IO.raiseError(failure)
        case _ => IO.pure(true)
      retried = ProcessingApplication.keepRunning(task, _ => IO.unit, 1.millis)
      healthy = Stream.eval(peer.set(true).as(false))
      result <- Stream.emits(List(retried, healthy)).covary[IO].parJoin(2).compile.toVector
      reached <- peer.get
    yield
      assert(reached)
      assertEquals(result.sorted, Vector(false, true))
