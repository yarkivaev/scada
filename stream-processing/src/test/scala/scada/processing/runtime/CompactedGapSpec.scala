package scada.processing.runtime

import io.yarkivaev.segmentation.{HistorySegment, HistoryState}
import io.yarkivaev.temporal.{Cursor, History, LocalStreams}
import munit.FunSuite

final class CompactedGapSpec extends FunSuite:
  test("IChT-2 gap replay waits for central when the following phase is compacted"):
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
    val late = Vector(68177L, 73368L, 78558L, 83749L, 88943L, 94132L, 99355L)
    assert(late.forall(time => ClassifyStreams.sealedAt(state, time)))
    assert(late.forall(time => !ClassifyStreams.sealedAt(state.copy(prefixes = None), time)))
    assert(!ClassifyStreams.sealedAt(state, 4350332L))
    assert(!ClassifyStreams.sealedAt(state, 5000L))
