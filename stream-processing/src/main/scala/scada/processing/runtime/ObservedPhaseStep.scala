package scada.processing.runtime

import io.yarkivaev.segmentation.ObservedSegmentation
import io.yarkivaev.segmentation.ObservedSegmentation.{Result, Sample, State, connected}

private[runtime] object ObservedPhaseStep:
  def apply(classifier: ObservedSegmentation, state: State, sample: Sample, transitionWindow: Option[Int],
      pointWindow: Option[Int] = None): Result =
    val next = classifier.step(state, sample)
    val stitch = for
      window <- transitionWindow.orElse(pointWindow)
      previousTime <- state.time if connected(previousTime, sample.time, window.toLong * 2000, Vector.empty)
      previous <- state.segment
      successor <- next.state.segment if successor.name != previous.name && successor.start == sample.time
    yield previous
    stitch.fold(next): previous =>
      next.copy(outputs = next.outputs.map: closed =>
        if (transitionWindow.nonEmpty || closed.end == closed.start) &&
          closed.start == previous.start && closed.end == previous.end && closed.name == previous.name
        then closed.copy(end = sample.time)
        else closed
      )
