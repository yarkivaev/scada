package scada.processing.runtime

import io.yarkivaev.segmentation.{Condition, SegmentDef}
import cats.effect.{IO, Ref}
import fs2.Stream
import doobie.implicits.*
import io.yarkivaev.temporal.{LocalStreams, Observation}
import io.circe.Json
import munit.CatsEffectSuite
import scada.processing.core.{MachineConfig, MachineId}
final class ClassifyCheckpointSpec extends CatsEffectSuite:
  for url <- sys.env.get("SCADA_STREAM_WORKER_TEST_JDBC") do
    test("AMQP takeover restores a queued write from an older checkpoint before acknowledging input"):
      val xa = doobie.Transactor.fromDriverManager[IO]("org.postgresql.Driver", url,
        sys.env.getOrElse("PGUSER", sys.props("user.name")), sys.env.getOrElse("PGPASSWORD", ""), None)
      val machine = MachineConfig(MachineId(java.util.UUID.randomUUID().toString),
        List(SegmentDef("hot", Condition.Above("power", 10))), Nil, 15)
      val point = Observation("immutable-observation", "power", 1000, 42)
      for
        ack <- Ref.of[IO, Int](0)
        deliveries <- Ref.of[IO, Int](0)
        first <- ClassifyStreams.open(machine, Vector.empty,
          ClassifyPorts(_ => IO.unit, (_, _) => IO.raiseError(RuntimeException("writer unavailable"))),
          database = Some(WorkerDatabase(xa, 8)))
        failure <- first.consumeDurable(Stream.emit(point -> ack.update(_ + 1))).compile.drain.attempt
        before <- ack.get
        // The old AMQP command stored the routed point without its precomputed publication.
        changed <- sql"""
          UPDATE stream_worker_checkpoint
          SET document = document #- '{pendingOutputs,0,value,publication}'
          WHERE task_id = ${machine.id.raw} AND input_id = 'amqp-classify' AND run_id = 'live'
        """.update.run.transact(xa)
        second <- ClassifyStreams.open(machine, Vector.empty, ClassifyPorts(_ => IO.unit, (_, _) => deliveries.update(_ + 1)),
          database = Some(WorkerDatabase(xa, 9)))
        _ <- second.consumeDurable(Stream.emit(point -> ack.update(_ + 1))).compile.drain
        after <- ack.get
        published <- deliveries.get
      yield
        assert(failure.isLeft)
        assertEquals(before, 0)
        assertEquals(changed, 1)
        assertEquals(after, 1)
        assertEquals(published, 1)

    test("takeover keeps the approved wire rows when the live watermark changes"):
      val xa = doobie.Transactor.fromDriverManager[IO]("org.postgresql.Driver", url,
        sys.env.getOrElse("PGUSER", sys.props("user.name")), sys.env.getOrElse("PGPASSWORD", ""), None)
      val id = MachineId(java.util.UUID.randomUUID().toString)
      val config = machine.copy(id = id)
      for
        attempts <- Ref.of[IO, List[(Vector[Json], Boolean)]](Nil)
        first <- ClassifyStreams.open(config, Vector.empty,
          ClassifyPorts(_ => IO.unit, (rows, late) =>
            attempts.update(_ :+ (rows -> late)) *> IO.raiseError(RuntimeException("missing broker receipt"))),
          database = Some(WorkerDatabase(xa, 1)))
        failed <- first.accept(point).attempt
        second <- ClassifyStreams.open(config, Vector.empty,
          ClassifyPorts(_ => IO.unit, (rows, late) => attempts.update(_ :+ (rows -> late)), admit = (_, _) => false),
          watermark = Some(1000000L), database = Some(WorkerDatabase(xa, 2)))
        _ <- second.accept(point)
        sent <- attempts.get
      yield
        assert(failed.isLeft)
        assertEquals(sent.size, 2)
        assertEquals(sent(1), sent.head)
        assert(!sent.head._2)

    test("a PostgreSQL checkpoint resumes the old and live timelines after a long pause"):
      val xa = doobie.Transactor.fromDriverManager[IO]("org.postgresql.Driver", url,
        sys.env.getOrElse("PGUSER", sys.props("user.name")), sys.env.getOrElse("PGPASSWORD", ""), None)
      val config = machine.copy(id = MachineId(java.util.UUID.randomUUID().toString))
      for
        before <- ClassifyStreams.open(config, Vector.empty,
          ClassifyPorts(_ => IO.unit, (_, _) => IO.unit, clock = IO.pure(0L)),
          database = Some(WorkerDatabase(xa, 1)))
        _ <- before.accept(point)
        original <- before.cursors.map(_.head)
        _ <- sql"""
          UPDATE stream_worker_checkpoint
          SET document = jsonb_set(document, '{state,pool,cursors,pending}',
            '[{"id":2,"streamId":1,"from":1000,"until":1000}]'::jsonb)
          WHERE task_id = ${config.id.raw}
        """.update.run.transact(xa)
        acknowledged <- Ref.of[IO, Int](0)
        after <- ClassifyStreams.open(config, Vector.empty,
          ClassifyPorts(_ => IO.unit, (_, _) => IO.unit, clock = IO.pure(3600000L)),
          database = Some(WorkerDatabase(xa, 2)))
        points = List(point.copy(eventId = "live", time = 3600000), point.copy(eventId = "old-next", time = 2000),
          point.copy(eventId = "old-late", time = 1500), point.copy(eventId = "live-next", time = 3601000))
        _ <- after.consumeDurable(Stream.emits(points.map(_ -> acknowledged.update(_ + 1)))).compile.drain
        cursors <- after.cursors
        count <- acknowledged.get
        pending <- sql"""
          SELECT jsonb_array_length(document #> '{state,pool,cursors,pending}')
          FROM stream_worker_checkpoint WHERE task_id = ${config.id.raw}
        """.query[Int].unique.transact(xa)
      yield
        assertEquals(cursors.map(_.position).sorted, Vector(2000L, 3601000L))
        assert(cursors.exists(cursor => cursor.id == original.id && cursor.position == 2000L))
        assertEquals(count, 4)
        assertEquals(pending, 0)

  private val machine = MachineConfig(MachineId("history-machine"),
    List(SegmentDef("hot", Condition.Above("power", 10))), Nil, 15)
  private val point = Observation("point-1", "power", 1000, 42)

  test("a long pause keeps the old tape available while a new live tape advances"):
    val empty = StreamState(HistoryPool(LocalStreams.empty(30000, 10000), Map.empty), Map.empty, Vector.empty)
    val (first, historical) = ClassifyStreams.route(empty, point, 0, 30000)
    val (running, live) = ClassifyStreams.route(first, point.copy(eventId = "live", time = 3600000), 3600000, 30000)
    val (continued, old) = ClassifyStreams.route(running, point.copy(eventId = "old-next", time = 2000), 3600001, 30000)
    val (updated, late) = ClassifyStreams.route(continued, point.copy(eventId = "old-late", time = 1500), 3600002, 30000)
    assertNotEquals(live.cursor.id, historical.cursor.id)
    assertEquals(old.cursor.id, historical.cursor.id)
    assertEquals(late.cursor.id, historical.cursor.id)
    assertEquals(late.cursor.position, 2000L)
    assertEquals(updated.tapes(live.cursor.id).rows.keys.toList, List(3600000L))
    assertEquals(updated.tapes(old.cursor.id).rows.keys.toList, List(1000L, 1500L, 2000L))

  test("classified observations do not accumulate a second work queue in the checkpoint"):
    val empty = StreamState(HistoryPool(LocalStreams.empty(30000, 10000), Map.empty), Map.empty, Vector.empty)
    val state = (1 to 100).foldLeft(empty): (snapshot, index) =>
      ClassifyStreams.route(snapshot, point.copy(eventId = s"point-$index", time = index * 1000L), index.toLong, 30000)._1
    assertEquals(state.pool.cursors.pending.size, 0)

  test("a broker batch publishes each affected timeline once before acknowledging its observations"):
    val points = List(point, point.copy(eventId = "live", time = 3600000),
      point.copy(eventId = "old-next", time = 2000), point.copy(eventId = "live-next", time = 3601000))
    for
      trace <- Ref.of[IO, Vector[String]](Vector.empty)
      classifier <- ClassifyStreams.start(machine, Vector.empty, (rows, historical) =>
        assertEquals(rows.size, 1)
        assertEquals(rows.head.hcursor.get[Double]("duration").toOption, Some(if historical then 1.0 else 0.0))
        trace.update(_ :+ rows.head.hcursor.get[String]("start_time").getOrElse("missing")))
      _ <- classifier.consumeBroker(Stream.emits(points.map(_ -> trace.update(_ :+ "ack")))).compile.drain
      events <- trace.get
    yield assertEquals(events, Vector("1970-01-01T00:00:01Z", "1970-01-01T01:00:00Z", "ack", "ack", "ack", "ack"))

  test("a catch-up burst checkpoints and confirms one timeline before ACKing the batch"):
    val points = Vector.tabulate(640)(i => point.copy(eventId = s"burst-$i", time = 1000L + i))
    for
      publications <- Ref.of[IO, Int](0)
      acks <- Ref.of[IO, Int](0)
      classifier <- ClassifyStreams.start(machine, Vector.empty, (_, _) => publications.update(_ + 1))
      _ <- classifier.consumeBroker(Stream.emits(points.map(_ -> acks.update(_ + 1)))).compile.drain
      published <- publications.get
      acknowledged <- acks.get
    yield assertEquals((published, acknowledged), (1, 640))

  test("catch-up publishes the changed tail without rewriting closed phases"):
    val profile = MachineConfig(MachineId("closed-history"),
      List(SegmentDef("on", Condition.Above("power", 10)), SegmentDef("off", Condition.Below("power", 10))), Nil, 15)
    val first = Vector(0.0, 0.0, 42.0, 42.0).zipWithIndex.map:
      (value, i) => Observation(s"first-$i", "power", i * 1000L, value)
    for
      writes <- Ref.of[IO, Vector[Vector[String]]](Vector.empty)
      worker <- ClassifyStreams.start(profile, Vector.empty, (rows, _) =>
        writes.update(_ :+ rows.flatMap(_.hcursor.get[String]("name").toOption)))
      _ <- worker.consumeBroker(Stream.emits(first.map(_ -> IO.unit))).compile.drain
      _ <- worker.consumeBroker(Stream.emit(Observation("tail", "power", 4000L, 42) -> IO.unit)).compile.drain
      published <- writes.get
    yield assertEquals(published, Vector(Vector("off", "on"), Vector("on")))

  test("the checkpoint route acknowledges steady samples without republishing the same open phase"):
    val profile = MachineConfig(MachineId("stable-tail"),
      List(SegmentDef("on", Condition.Above("power", 10)), SegmentDef("off", Condition.Below("power", 10))), Nil, 15)
    for
      writes <- Ref.of[IO, Vector[Vector[String]]](Vector.empty)
      acks <- Ref.of[IO, Int](0)
      worker <- ClassifyStreams.open(profile, Vector.empty, ClassifyPorts(_ => IO.unit, (rows, _) =>
        writes.update(_ :+ rows.flatMap(_.hcursor.get[String]("name").toOption)), coalescePending = true))
      _ <- worker.consumeBroker(Stream.emit(Observation("first", "power", 1000L, 42) -> acks.update(_ + 1))).compile.drain
      _ <- worker.consumeBroker(Stream.emit(Observation("second", "power", 2000L, 42) -> acks.update(_ + 1))).compile.drain
      steady <- writes.get
      _ <- worker.consumeBroker(Stream.emit(Observation("third", "power", 3000L, 0) -> acks.update(_ + 1))).compile.drain
      after <- writes.get
      count <- acks.get
    yield
      assertEquals(steady, Vector(Vector("on")))
      assertEquals(after, Vector(Vector("on"), Vector("on", "off")))
      assertEquals(count, 3)

  test("late input publishes an atomic replacement when the beginning or end of a closed phase moves"):
    val profile = MachineConfig(MachineId("late-range"),
      List(SegmentDef("on", Condition.Above("power", 10)), SegmentDef("off", Condition.Below("power", 10))), Nil, 15)
    def reading(at: Long, value: Double) = Observation(s"point-$at", "power", at, value)
    val initial = Vector(reading(0L, 0.0), reading(1000L, 0.0), reading(3000L, 42.0),
      reading(4000L, 42.0), reading(7000L, 0.0), reading(8000L, 0.0))
    def bounds(row: Json) =
      (row.hcursor.get[Long]("start").toOption.get, row.hcursor.get[Long]("end").toOption.get)
    for
      output <- Ref.of[IO, Vector[Json]](Vector.empty)
      worker <- ClassifyStreams.start(profile, Vector.empty, (rows, _) => output.update(_ ++ rows))
      _ <- worker.consumeBroker(Stream.emits(initial.map(_ -> IO.unit))).compile.drain
      _ <- output.set(Vector.empty)
      _ <- worker.consumeBroker(Stream.emits(Vector(reading(2000L, 42.0), reading(5000L, 42.0)).map(_ -> IO.unit))).compile.drain
      rows <- output.get
    yield
      val correction = rows.find(_.hcursor.get[String]("type").contains("phase-correction"))
      assert(correction.nonEmpty, rows.toString)
      val body = correction.get.hcursor
      assertEquals(body.get[Vector[Json]]("expected").toOption.get.map(bounds), Vector(3000L -> 4000L))
      assertEquals(body.get[Vector[Json]]("pieces").toOption.get.map(bounds), Vector(2000L -> 5000L))
      assert(!rows.exists(_.hcursor.get[String]("start_time").contains("1970-01-01T00:00:02Z")))

  test("an additional channel at an already published timestamp revises the phase atomically"):
    val profile = MachineConfig(MachineId("coincident-input"),
      List(SegmentDef("off", Condition.Above("interlock", 0)), SegmentDef("on", Condition.Above("power", 5))), Nil, 15)
    val power = Vector.tabulate(3)(i => Observation(s"power-$i", "power", i * 1000L, 42.0))
    for
      output <- Ref.of[IO, Vector[Json]](Vector.empty)
      worker <- ClassifyStreams.start(profile, Vector.empty, (rows, _) => output.update(_ ++ rows))
      _ <- worker.consumeBroker(Stream.emits(power.map(_ -> IO.unit))).compile.drain
      _ <- output.set(Vector.empty)
      _ <- worker.consumeBroker(Stream.emit(Observation("trip", "interlock", 2000L, 1.0) -> IO.unit)).compile.drain
      rows <- output.get
    yield assert(rows.exists(_.hcursor.get[String]("type").contains("phase-correction")), rows.toString)

  private def retry(firstFailure: Throwable, expected: List[Option[String]]): IO[Unit] =
    for
      revision <- Ref.of[IO, String]("10")
      attempts <- Ref.of[IO, List[Option[String]]](Nil)
      acknowledged <- Ref.of[IO, Int](0)
      ports = ClassifyPorts(_ => IO.unit, (_, _) => IO.unit,
        timeline = (_, _) => revision.get.map(value => Some(TimelineSnapshot(value, Vector.empty))),
        atRevision = (value, write) => attempts.getAndUpdate(_ :+ value).flatMap:
          case Nil => revision.set("11") *> IO.raiseError(firstFailure)
          case _ => write)
      classifier <- ClassifyStreams.open(machine, Vector.empty, ports)
      input = Stream.emit(point -> acknowledged.update(_ + 1))
      first <- classifier.consumeDurable(input).compile.drain.attempt
      before <- acknowledged.get
      _ <- classifier.consumeDurable(input).compile.drain
      after <- acknowledged.get
      planned <- attempts.get
    yield
      assertEquals(first, Left(firstFailure))
      assertEquals(before, 0)
      assertEquals(after, 1)
      assertEquals(planned, expected)

  test("lost publication acknowledgement retries the frozen timeline plan"):
    retry(RuntimeException("missing broker receipt"), List(Some("10"), Some("10")))

  test("a definite revision conflict discards the plan before reprocessing the unacknowledged input"):
    retry(HistoryHttpError("/v1/history/live-apply", 409, Some("REVISION_CONFLICT")), List(Some("10"), Some("11")))
