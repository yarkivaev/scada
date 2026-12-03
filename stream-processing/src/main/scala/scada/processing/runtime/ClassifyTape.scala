package scada.processing.runtime

import io.yarkivaev.segmentation.{HistorySegment, HistoryState, ObservedSegmentation, Timeline}
import io.yarkivaev.segmentation.ObservedSegmentation.{Sample, State, segment}
import io.yarkivaev.temporal.{History, Observation}
import scala.collection.immutable.TreeMap

private[runtime] object ClassifyTape:
  final case class Range(start: Long, end: Long)
  def calculate(classifier: ObservedSegmentation, history: History, prefix: Option[HistoryState]): Vector[HistorySegment] =
    val closed = Vector.newBuilder[HistorySegment]
    val last = advance(classifier, history.rows.iterator, prefix, segments => closed ++= segments)
    closed.result() ++ last.segment.map(segment)

  def compact(classifier: ObservedSegmentation, history: History,
      prefix: Option[HistoryState], retain: Int): (History, Option[HistoryState]) =
    val remove = history.rows.size - retain
    if remove <= 0 then history -> prefix
    else
      val last = advance(classifier, history.rows.iterator.take(remove), prefix, _ => ())
      val tail = TreeMap.from(history.rows.iterator.drop(remove))
      val retainedIds = tail.valuesIterator.flatMap(_.valuesIterator).map(_.eventId).toSet
      History(tail, retainedIds) -> checkpoint(last)

  def checkpoint(state: State): Option[HistoryState] =
    state.time.map(time => HistoryState(time, state.parameters, state.segment.map(segment)))

  def step(classifier: ObservedSegmentation, state: State, time: Long, group: Map[String, Observation])
      : ObservedSegmentation.Result =
    classifier.step(state, Sample(time, group.map((channel, point) => channel -> point.value)))

  private def advance(classifier: ObservedSegmentation, rows: Iterator[(Long, Map[String, Observation])],
      prefix: Option[HistoryState], emit: Vector[HistorySegment] => Unit): State =
    val initial = prefix.fold(classifier.initial(None)): seed =>
      State(Some(seed.position), seed.parameters, seed.segment.map(s => Timeline.Interval(s.name, s.start, s.end)))
    rows.foldLeft(initial):
      case (state, (time, group)) =>
        val next = step(classifier, state, time, group)
        emit(next.outputs)
        next.state
