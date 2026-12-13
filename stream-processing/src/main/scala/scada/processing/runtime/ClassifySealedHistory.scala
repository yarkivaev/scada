package scada.processing.runtime

import io.circe.Json
import io.yarkivaev.temporal.Observation
import scada.processing.core.MachineConfig

private[runtime] object ClassifySealedHistory:
  private def rows(machine: MachineConfig, points: Vector[Observation]): Vector[Json] =
    val result = LocalHistory.classify(machine, points)
    val page = Json.obj("until" -> Json.fromLong(points.lastOption.fold(0L)(_.time)))
    LocalHistory.commitRows(machine, result, Json.obj("page" -> page))

  /** Recover completed spans only inside the requested interval. */
  def closedRows(machine: MachineConfig, accepted: Vector[Observation], start: Long, end: Long): Vector[Json] =
    rows(machine, accepted.sortBy(_.time)).map(HistoryBus.message(machine.id, _)).filter: row =>
      val cursor = row.hcursor
      cursor.get[Double]("duration").exists(_ > 0) &&
        cursor.get[Long]("start").exists(_ >= start) && cursor.get[Long]("end").exists(_ <= end)

  /** Compare complete projections. Leave a changing open phase to the live classifier. */
  def replacements(machine: MachineConfig, accepted: Vector[Observation], delayed: Vector[Observation]): Vector[Json] =
    val original = accepted.sortBy(_.time)
    val updated = (accepted ++ delayed).distinctBy(point => point.channel -> point.time).sortBy(_.time)
    val before = rows(machine, original)
    val after = rows(machine, updated)
    def open(rows: Vector[Json]) = rows.lastOption.filter(_.hcursor.get[Double]("duration").contains(0d))
    if before == after || open(before) != open(after) then Vector.empty
    else
      val commonStart = before.zip(after).takeWhile(_ == _).size
      val oldTail = before.drop(commonStart)
      val newTail = after.drop(commonStart)
      val commonEnd = oldTail.reverseIterator.zip(newTail.reverseIterator).takeWhile(_ == _).size
      val old = oldTail.dropRight(commonEnd)
      val next = newTail.dropRight(commonEnd)
      if old.isEmpty || old.size > 128 || next.size > 128 then Vector.empty
      else Vector(HistoryBus.correction(machine.id, old, next))
