package scada.processing.runtime

import cats.effect.{IO, Ref}
import fs2.Stream
import io.circe.Json
import io.yarkivaev.segmentation.{Condition, HistorySegment, HistoryState, SegmentDef}
import io.yarkivaev.temporal.{Cursor, History, LocalStreams, Observation}
import munit.CatsEffectSuite
import scada.processing.core.{MachineConfig, MachineId}

final class CompactedGapSpec extends CatsEffectSuite:
  private val lateTimes = Vector(68177L, 73368L, 78558L, 83749L, 88943L, 94132L, 99355L)

  test("gap replay waits for historical input when the following phase is compacted"):
    // Shifted timestamps reproduce the live 35.904 s gap and the retained suffix.
    val leftEnd = 66257L
    val rightStart = 102161L
    val nextCursor = Cursor(1369, 4345332L, 4345332L)
    val cursors = LocalStreams.empty(30000L, 10000).copy(
      streams = Vector(Cursor(1, leftEnd, leftEnd), nextCursor))
    val prefixAt = 1771241L
    val prefix = HistoryState(prefixAt, Map.empty, Some(HistorySegment("off", 1686066L, prefixAt)))
    val state = StreamState(HistoryPool(cursors, Map.empty), Map(1L -> History.empty, 1369L -> History.empty), Vector.empty,
      tapeStarts = Some(Map(1L -> 1000L, 1369L -> rightStart)), prefixes = Some(Map(1369L -> prefix)))
    assert(lateTimes.forall(time => ClassifyStreams.sealedAt(state, time)))
    assert(lateTimes.forall(time => !ClassifyStreams.sealedAt(state.copy(prefixes = None), time)))
    assert(!ClassifyStreams.sealedAt(state, 4350332L))
    assert(!ClassifyStreams.sealedAt(state, 5000L))
    val beyondLeft = state.copy(pool = HistoryPool(cursors.copy(streams = Vector(Cursor(1, 2000L, 2000L), nextCursor)), Map.empty))
    assert(ClassifyStreams.sealedAt(beyondLeft, 99355L))
    assert(!ClassifyStreams.sealedAt(beyondLeft, 30000L))
    val continuous = HistorySegment("off", rightStart, nextCursor.position)
    val proved = state.copy(prefixes = Some(Map(1369L -> prefix.copy(segment = Some(continuous.copy(end = prefixAt))))),
      heads = Some(Map(1369L -> ClassifyTape.Head(rightStart, Map("power" -> 0), continuous, false))))
    assert(lateTimes.forall(time => !ClassifyStreams.sealedAt(proved, time)))

  test("a compacted gap preserves the later on phase and acknowledges only after the history handoff"):
    val machine = MachineConfig(MachineId("fixture-furnace"),
      List(SegmentDef("on", Condition.Above("power", 10)), SegmentDef("off", Condition.Below("power", 10))), Nil, 15)
    val left = Vector(Observation("left-start", "power", 61257L, 0), Observation("left-end", "power", 66257L, 0))
    val right = Vector.tabulate(760): index =>
      Observation(s"right-$index", "power", 102161L + index * 5000L,
        if index >= 130 && index <= 132 then 42 else 0)
    val channels = Vector("power", "voltage", "current", "temperature", "frequency", "pressure")
    val late = lateTimes.flatMap(time => channels.map(channel => Observation(s"$channel-$time", channel, time, 0)))

    for
      published <- Ref.of[IO, Vector[Json]](Vector.empty)
      handedOff <- Ref.of[IO, Vector[Observation]](Vector.empty)
      blocked <- Ref.of[IO, Boolean](true)
      acked <- Ref.of[IO, Vector[String]](Vector.empty)
      ports = ClassifyPorts(_ => IO.unit, (rows, _) => published.update(_ ++ rows), defer = points =>
        blocked.get.flatMap(fail =>
          if fail then IO.raiseError(IllegalStateException("history receipt unavailable"))
          else handedOff.update(_ ++ points)))
      worker <- ClassifyStreams.open(machine, Vector.empty, ports)
      _ <- worker.consumeBroker(Stream.emits((left ++ right).map(_ -> IO.unit))).compile.drain
      baseline <- published.get
      _ = assert(baseline.exists(row => row.hcursor.get[String]("name").contains("on") &&
        row.hcursor.get[Double]("duration").exists(_ > 0)))
      input = Stream.emits(late.map(point => point -> acked.update(_ :+ point.eventId)))
      failed <- worker.consumeBroker(input).compile.drain.attempt
      beforeAck <- acked.get
      _ = assertEquals(failed.left.toOption.map(_.getMessage), Some("history receipt unavailable"))
      _ = assertEquals(beforeAck, Vector.empty)
      _ <- blocked.set(false)
      _ <- worker.consumeBroker(input).compile.drain
      _ <- worker.consumeBroker(input).compile.drain
      forwarded <- handedOff.get
      acknowledgements <- acked.get
      after <- published.get
    yield
      assertEquals(forwarded, late)
      assertEquals(acknowledgements, (late ++ late).map(_.eventId))
      assertEquals(after, baseline)
