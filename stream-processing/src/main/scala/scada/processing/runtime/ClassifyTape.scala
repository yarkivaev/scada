package scada.processing.runtime

import io.yarkivaev.segmentation.{HistorySegment, HistoryState, ObservedSegmentation, Timeline}
import io.yarkivaev.segmentation.ObservedSegmentation.{Sample, State, segment}
import io.yarkivaev.temporal.{History, Observation}
import scala.collection.immutable.TreeMap

private[runtime] object ClassifyTape:
  final case class Range(start: Long, end: Long)
  final case class Head(time: Long, values: Map[String, Double], phase: HistorySegment, closed: Boolean)
  final case class Projection(phases: Vector[HistorySegment], tail: State):
    def head(history: History, start: Long, previous: Option[Head]): Option[Head] =
      val first = history.rows.headOption.filter(_._1 == start)
      val origin = first.map((time, group) => (time, values(group))).orElse(previous.map(h => (h.time, h.values)))
      origin.flatMap: (time, params) =>
        phases.headOption.filter(_.start == time).map: phase =>
          Head(time, params, phase, !tail.segment.exists(s => s.start == phase.start && s.name == phase.name))
      .orElse(previous.filter(h => first.isEmpty && h.time == start))

    def join(classifier: ObservedSegmentation, head: Head): Option[HistorySegment] =
      for
        phase <- tail.segment
        time <- tail.time if time < head.time && phase.name == head.phase.name
        next = classifier.step(tail, Sample(head.time, head.values))
        continuing <- next.state.segment if next.outputs.isEmpty && continuing.start == phase.start &&
          next.state.parameters.keySet == head.values.keySet
      yield segment(continuing.copy(end = head.phase.end))

  def project(classifier: ObservedSegmentation, history: History, prefix: Option[HistoryState],
      transitionWindow: Option[Int] = None): Projection =
    val closed = Vector.newBuilder[HistorySegment]
    val last = advance(classifier, history.rows.iterator, prefix, segments => closed ++= segments, transitionWindow)
    Projection(closed.result() ++ last.segment.map(segment), last)

  def calculate(classifier: ObservedSegmentation, history: History, prefix: Option[HistoryState]): Vector[HistorySegment] =
    project(classifier, history, prefix).phases

  def compact(classifier: ObservedSegmentation, history: History,
      prefix: Option[HistoryState], retain: Int): (History, Option[HistoryState]) =
    val remove = history.rows.size - retain
    if remove <= 0 then history -> prefix
    else
      val last = advance(classifier, history.rows.iterator.take(remove), prefix, _ => (), None)
      val tail = TreeMap.from(history.rows.iterator.drop(remove))
      val retainedIds = tail.valuesIterator.flatMap(_.valuesIterator).map(_.eventId).toSet
      History(tail, retainedIds) -> checkpoint(last)

  def checkpoint(state: State): Option[HistoryState] =
    state.time.map(time => HistoryState(time, state.parameters, state.segment.map(segment)))

  def step(classifier: ObservedSegmentation, state: State, time: Long, group: Map[String, Observation], transitionWindow: Option[Int] = None)
      : ObservedSegmentation.Result =
    ObservedPhaseStep(classifier, state, Sample(time, values(group)), transitionWindow)

  private def values(group: Map[String, Observation]): Map[String, Double] =
    group.map((channel, point) => channel -> point.value)

  private def advance(classifier: ObservedSegmentation, rows: Iterator[(Long, Map[String, Observation])],
      prefix: Option[HistoryState], emit: Vector[HistorySegment] => Unit, transitionWindow: Option[Int]): State =
    val initial = prefix.fold(classifier.initial(None)): seed =>
      State(Some(seed.position), seed.parameters, seed.segment.map(s => Timeline.Interval(s.name, s.start, s.end)))
    rows.foldLeft(initial):
      case (state, (time, group)) =>
        val next = step(classifier, state, time, group, transitionWindow)
        emit(next.outputs)
        next.state
