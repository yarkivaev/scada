package scada.processing.runtime

import io.circe.Json
import java.time.Instant
import scada.processing.core.MachineId

/** Build compare-and-replace commands from the previously published and newly observed projections. */
private[runtime] object ClassifyCorrection:
  private case class Geometry(start: Long, end: Long, name: String, duration: Double)

  private def geometry(row: Json): Option[Geometry] =
    val cursor = row.hcursor
    for
      start <- cursor.get[String]("start_time").toOption
      end <- cursor.get[String]("end_time").toOption
      name <- cursor.get[String]("name").toOption
      duration <- cursor.get[Double]("duration").toOption
    yield Geometry(Instant.parse(start).toEpochMilli, Instant.parse(end).toEpochMilli, name, duration)

  private def windows(rows: Vector[(Geometry, Json)], unchanged: Set[Geometry]): Vector[Vector[Json]] =
    val result = Vector.newBuilder[Vector[Json]]
    val window = Vector.newBuilder[Json]
    rows.foreach: (shape, row) =>
      if unchanged(shape) then
        result += window.result()
        window.clear()
      else window += row
    result += window.result()
    result.result()

  def plan(machine: MachineId, previous: Iterable[Json], current: Vector[Json]): Option[Vector[Json]] =
    val before = previous.iterator.flatMap(row => geometry(row).map(_ -> row)).toVector.sortBy(_._1.start)
    val after = current.flatMap(row => geometry(row).map(_ -> row)).sortBy(_._1.start)
    val published = before.iterator.map(_._1).toSet
    val continued = after.iterator.map(_._1).map(row => (row.start, row.name) -> row).toMap
    // The normal sink advances and closes a growing phase when its start and name stay the same.
    val anchors = before.map: (shape, row) =>
      val next = if shape.duration == 0 then continued.get((shape.start, shape.name)).filter(_.end >= shape.end) else None
      next.getOrElse(shape) -> row
    val unchanged = anchors.iterator.map(_._1).toSet.intersect(after.iterator.map(_._1).toSet)
    // A compacted projection can omit previously published history. A broker
    // correction needs a replacement built from actual retained observations.
    val revisions = windows(anchors, unchanged).zip(windows(after, unchanged))
      .filter((old, next) => old.nonEmpty && next.nonEmpty)
    Option.when(revisions.nonEmpty):
      val consumed = revisions.iterator.flatMap(_._2).toSet
      val corrected = revisions.map: (old, next) =>
        require(old.size <= 128 && next.size <= 128, "Phase correction exceeds the bounded replacement size")
        HistoryBus.correction(machine, old, next)
      corrected ++ current.filterNot(row => consumed(row) || geometry(row).exists(published))
