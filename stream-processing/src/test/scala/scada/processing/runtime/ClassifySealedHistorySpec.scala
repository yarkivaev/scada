package scada.processing.runtime

import io.yarkivaev.segmentation.{Condition, SegmentDef}
import io.yarkivaev.temporal.Observation
import munit.CatsEffectSuite
import scada.processing.core.{MachineConfig, MachineId}

final class ClassifySealedHistorySpec extends CatsEffectSuite:
  private val machine = MachineConfig(MachineId("test-vessel"),
    List(SegmentDef("hot", Condition.Above("power", 10)), SegmentDef("idle", Condition.Below("power", 10))), Nil, 15)
  private val hour = 3600000L
  private def readings(from: Long, until: Long, value: Double): Vector[Observation] =
    (from to until by 10000L).map(time => Observation(s"power-$time", "power", time, value)).toVector

  test("replaces a sealed phase when delayed broker samples move its start three hours earlier"):
    val original = readings(4 * hour, 5 * hour - 10000, 42) ++ readings(5 * hour, 5 * hour + 60000, 0)
    val delayed = readings(hour, 4 * hour - 10000, 42)
    val repairs = ClassifySealedHistory.replacements(machine, original, delayed)
    assertEquals(repairs.size, 1)
    val correction = repairs.head.hcursor
    assertEquals(correction.get[String]("type").toOption, Some("phase-correction"))
    assertEquals(correction.downField("expected").downArray.get[Long]("start").toOption,
      Some(4 * hour))
    assertEquals(correction.downField("pieces").downArray.get[Long]("start").toOption,
      Some(hour))
    assertEquals(correction.downField("pieces").downArray.get[Long]("end").toOption,
      correction.downField("expected").downArray.get[Long]("end").toOption)

  test("a duplicate collector sample cannot replace the accepted value"):
    val original = readings(4 * hour, 4 * hour + 60000, 42)
    val duplicate = Observation("second-collector", "power", 4 * hour + 10000, 0)
    assertEquals(ClassifySealedHistory.replacements(machine, original, Vector(duplicate)), Vector.empty)

  test("replays across the affected seam and keeps the next real break"):
    val original = readings(4 * hour, 5 * hour - 10000, 42) ++ readings(6 * hour, 7 * hour, 42)
    val delayed = readings(hour, 4 * hour - 10000, 42)
    val repairs = ClassifySealedHistory.replacements(machine, original, delayed)
    assertEquals(repairs.size, 1)
    val phases = repairs.head.hcursor.downField("pieces").focus.flatMap(_.asArray).get
    assertEquals(phases.size, 1)
    assertEquals(phases.head.hcursor.get[Long]("start").toOption, Some(hour))
    assert(phases.head.hcursor.get[Long]("end").exists(_ < 6 * hour))

  for url <- sys.env.get("SCADA_STREAM_WORKER_TEST_JDBC") do
    test("resumes a sealed repair after takeover and retains pending observations until the sink applies it"):
      import cats.effect.IO
      import doobie.implicits.*
      import fs2.Stream

      val xa = doobie.Transactor.fromDriverManager[IO]("org.postgresql.Driver", url,
        sys.env.getOrElse("PGUSER", sys.props("user.name")), sys.env.getOrElse("PGPASSWORD", ""), None)
      val config = machine.copy(id = MachineId(s"test-repair-${java.util.UUID.randomUUID()}"))
      val task = config.id.raw
      val recorded = readings(4 * hour, 5 * hour - 10000, 42) ++ readings(5 * hour, 8 * hour, 0)
      val delayed = readings(hour, 4 * hour - 10000, 42)
      val ports = ClassifyPorts(_ => IO.unit, (_, _) => IO.unit)
      val pending = sql"SELECT count(*) FROM classifier_observation_journal WHERE task_id=$task AND pending"
        .query[Long].unique.transact(xa)
      for
        first <- ClassifyStreams.open(config, Vector.empty, ports, database = Some(WorkerDatabase(xa, 1)),
          upgradeBrokerCheckpoint = true, repairSealedHistory = true)
        _ <- first.consumeBroker(Stream.emits(recorded.map(_ -> IO.unit))).compile.drain
        acknowledged <- cats.effect.Ref.of[IO, Int](0)
        _ <- first.consumeBroker(Stream.emits(delayed.map(_ -> acknowledged.update(_ + 1)))).compile.drain
        before <- pending
        acks <- acknowledged.get
        _ <- sql"""
          UPDATE classifier_observation_journal SET next_attempt = now() - interval '5 seconds'
          WHERE task_id=$task AND pending
        """.update.run.transact(xa)
        published <- cats.effect.Ref.of[IO, Vector[(String, io.circe.Json)]](Vector.empty)
        publish = (id: String, command: io.circe.Json) => published.update(_ :+ (id -> command))
        _ <- first.repairSealed(publish)
        inFlight <- pending
        _ <- sql"UPDATE classifier_repair_outbox SET next_attempt = now() WHERE task_id=$task".update.run.transact(xa)
        second <- ClassifyStreams.open(config, Vector.empty, ports, database = Some(WorkerDatabase(xa, 2)),
          upgradeBrokerCheckpoint = true, repairSealedHistory = true)
        _ <- second.repairSealed(publish)
        commands <- published.get
        _ <- IO(assertEquals(commands.size, 2))
        _ <- IO(assertEquals(commands(0), commands(1)))
        (outputId, command) = commands.head
        _ <- sql"""INSERT INTO segment_write_receipts(machine,output_id,fingerprint,outcome)
          VALUES ($task,$outputId,'fixture','{"applied":true}')""".update.run.transact(xa)
        _ <- second.repairSealed(publish)
        after <- pending
      yield
        assertEquals(acks, delayed.size)
        assertEquals(before, delayed.size.toLong)
        assertEquals(inFlight, before)
        assertEquals(after, 0L)
        assertEquals(command.hcursor.downField("expected").downArray.get[Long]("start").toOption, Some(4 * hour))
        assertEquals(command.hcursor.downField("pieces").downArray.get[Long]("start").toOption, Some(hour))

  test("reordering within an open phase uses the ordinary monotonic heartbeat"):
    def heartbeat(end: Long): io.circe.Json =
      LocalHistory.commitRows(machine, Vector(io.yarkivaev.segmentation.HistorySegment("hot", hour, end)),
        io.circe.Json.obj()).head
    val previous = heartbeat(hour + 20000)
    val next = heartbeat(hour + 25000)
    assertNotEquals(previous, next)
    assertEquals(ClassifyCorrection.plan(machine.id, Vector(previous), Vector(next)), None)

  test("keeps an open heartbeat when replacing an earlier closed phase"):
    def projection(start: Long, end: Long): Vector[io.circe.Json] =
      import io.yarkivaev.segmentation.HistorySegment
      LocalHistory.commitRows(machine, Vector(HistorySegment("idle", start, hour),
        HistorySegment("hot", hour, end)), io.circe.Json.obj())
    val before = projection(10000L, hour + 20000)
    val after = projection(0L, hour + 25000)
    val updates = ClassifyCorrection.plan(machine.id, before, after).get
    assertEquals(updates.size, 2)
    assertEquals(updates.head.hcursor.get[String]("type").toOption, Some("phase-correction"))
    assertEquals(updates.last, after.last)

  test("late delivery in a growing phase does not turn its ordinary close into a history correction"):
    import io.yarkivaev.segmentation.HistorySegment
    val open = LocalHistory.commitRows(machine, Vector(HistorySegment("hot", hour, hour + 20000)), io.circe.Json.obj())
    val closed = LocalHistory.commitRows(machine, Vector(HistorySegment("hot", hour, hour + 25000),
      HistorySegment("idle", hour + 30000, hour + 35000)), io.circe.Json.obj())
    assertEquals(ClassifyCorrection.plan(machine.id, open, closed), None)

  test("a compacted suffix cannot erase a previously observed phase by omission"):
    import io.yarkivaev.segmentation.HistorySegment
    val observed = LocalHistory.commitRows(machine, Vector(
      HistorySegment("hot", hour, hour + 10000),
      HistorySegment("idle", hour + 10000, hour + 30000)), io.circe.Json.obj())
    assertEquals(ClassifyCorrection.plan(machine.id, observed, observed.takeRight(1)), None)

  test("the last observed sample closes the previous phase and opens only its successor"):
    val config = machine.copy(closeTransitionAtNextObservation = true)
    val change = hour + 10022L
    val points = Vector(Observation("first", "power", hour, 42), Observation("last-on", "power", hour + 5011L, 42),
      Observation("first-off", "power", change, 0))
    val phases = LocalHistory.classify(config, points)
    val output = ClassifyHistory.published(config, Vector.empty, phases, io.circe.Json.obj())
      .map(HistoryBus.message(config.id, _))
    val observed = output.map: row =>
      val cursor = row.hcursor
      (cursor.get[String]("name").toOption.get, cursor.get[Long]("start").toOption.get, cursor.get[Long]("end").toOption.get,
        cursor.get[String]("status").toOption.get)
    assertEquals(observed, Vector(("hot", hour, change, "completed"), ("idle", change, change, "pending")))
