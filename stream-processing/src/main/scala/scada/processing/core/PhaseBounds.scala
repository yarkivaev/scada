package scada.processing.core

import io.yarkivaev.segmentation.{Segment, TaggedSegment, Timestamp}

/** An observed phase interval. Matching includes the start of a range and excludes its end. */
final case class PhaseBounds(start: Timestamp, end: Timestamp, name: Option[String]):
  require(start.epoch.isFinite && end.epoch.isFinite && start.millis <= end.millis, "Invalid phase bounds")

  def matches(segment: Segment): Boolean =
    val left = start.millis
    val right = end.millis
    val from = segment.start.millis
    val until = segment.end.millis
    val overlap = if left == right then
      if from == until then left == from else from <= left && left < until
    else if from == until then left <= from && from < right
    else left < until && from < right
    name.forall(_ == segment.name) && overlap

  def nested(segment: Segment): Boolean =
    val inside = start.millis <= segment.start.millis && segment.end.millis <= end.millis
    val outside = segment.start.millis <= start.millis && end.millis <= segment.end.millis
    inside || outside

  def unique(rows: List[TaggedSegment]): Either[IllegalArgumentException, TaggedSegment] =
    rows.filter(row => matches(row.segment)) match
      case one :: Nil if nested(one.segment) => Right(one)
      case _ => Left(IllegalArgumentException("Phase reference no longer identifies one interval"))

object PhaseBounds:
  def apply(segment: Segment): PhaseBounds = PhaseBounds(segment.start, segment.end, Some(segment.name))
