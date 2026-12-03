package scada.processing.runtime

import io.yarkivaev.segmentation.{HistorySegment, HistoryState}
import cats.effect.IO
import cats.effect.std.Semaphore
import cats.syntax.all.*
import fs2.Stream
import io.circe.{Codec, Decoder, Encoder, Json}
import io.circe.generic.semiauto.deriveCodec
import io.yarkivaev.temporal.{Conflict, Cursor, History, LocalStreams, Observation, Work}
import scala.collection.immutable.TreeMap
import java.time.Instant
import scala.concurrent.duration.*
import io.yarkivaev.streamworker.postgres.PgCheckpointStore
import io.yarkivaev.streamworker.{Checkpoint, CheckpointStore, Delivery, OutputScope, ProcessingError, Processor, ProcessorVersion, StepResult, StreamWorker, TaskIdentity}
import scada.processing.core.MachineConfig

/**
 * Machine AMQP classification with independent event-time cursors.
 * Leased workers checkpoint their active tapes and pending writes in PostgreSQL.
 *
 * {{{
 * ClassifyStreams.start(machine, seed, announce).flatMap(_.accept(point))
 * }}}
 */
final class ClassifyStreams private (
    machine: MachineConfig,
    store: CheckpointStore[StreamState, ClassifyStreams.Command],
    task: TaskIdentity,
    ports: ClassifyPorts,
    watermark: Option[Long],
    lock: Semaphore[IO],
    ownership: Long
):
  import ClassifyStreams.{Command, Input, Publication, version}

  private val processor = new Processor[Unit, StreamState, Input, Command]:
    override def step(config: Unit, state: StreamState, input: Input)
        : Either[ProcessingError, StepResult[StreamState, Command]] =
      input match
        case Input.Single(point, now, timeline) =>
          val (next, routed) = ClassifyStreams.route(state, point, now, machine.window.toLong * 2000)
          val publication = Option.when(routed.changed)(prepare(next, routed.cursor, timeline))
          Right(StepResult(next, Vector(Command(point, routed, publication))))
        case Input.BrokerBatch(points, now) => Right(classifyBatch(state, points, now))

  private def classifyBatch(state: StreamState, points: Vector[Observation], now: Long): StepResult[StreamState, Command] =
    val (next, changed) = points.foldLeft(state -> Map.empty[Long, Observation]):
      case ((snapshot, touched), point) =>
        val (updated, routed) = ClassifyStreams.route(snapshot, point, now, machine.window.toLong * 2000)
        val changes = if routed.changed then touched.updated(routed.cursor.id, point) else touched
        updated -> changes
    val cursors = next.pool.cursors.streams
    val newest = cursors.map(_.position).maxOption
    val retained = next.lastClosed.getOrElse(Map.empty).filter((id, _) => next.tapes.contains(id))
    val (published, outputs) = cursors.sortBy(cursor => (cursor.position, cursor.id))
      .foldLeft(retained -> Vector.empty[Command]):
        case ((known, commands), cursor) =>
          changed.get(cursor.id).fold(known -> commands): point =>
            val publication = prepare(next, cursor, None, newest)
            val previous = known.getOrElse(cursor.id, Set.empty)
            val rows = publication.rows.filterNot(previous)
            val command = Command(point, RoutedPoint(cursor, true), Some(publication.copy(rows = rows)))
            val closed = publication.rows.iterator.filter(_.hcursor.get[Double]("duration").exists(_ > 0)).toSet
            val updated = if publication.admitted then known.updated(cursor.id, closed) else known
            updated -> (commands :+ command)
    StepResult(next.copy(lastClosed = Some(published)), outputs)

  private val worker = StreamWorker(processor, store, (_, output) =>
    val attempt = output.value.publication.filter(_.admitted).traverse_ { publication =>
      ports.atRevision(publication.revision, ports.announce(publication.rows, publication.historical))
    }
    ports.outputScope.fold(attempt)(_.within(output.id)(attempt)) *>
      store.load(task, ownership).flatMap(checkpoint => ports.persist(checkpoint.state.pool)))

  def consume(input: Stream[IO, Observation]): Stream[IO, Unit] = input.evalMap(accept)
  def consumeDurable(input: Stream[IO, (Observation, IO[Unit])]): Stream[IO, Unit] =
    input.evalMap((point, acknowledge) => accept(point) *> acknowledge)
  def consumeBroker(input: Stream[IO, (Observation, IO[Unit])]): Stream[IO, Unit] =
    input.groupWithin(ClassifyStreams.brokerPrefetch, 500.millis).evalMap: batch =>
      lock.permit.use { _ =>
        ports.clock.flatMap: now =>
          worker.run(task, version, (), ownership): cursor =>
            val position = cursor.fold(0L)(Math.incrementExact)
            Stream.emit(Delivery(position, Input.BrokerBatch(batch.toVector.map(_._1), now), IO.unit))
      } *> batch.toVector.traverse_(_._2)
  def flush: IO[Unit] =
    lock.permit.use(_ => worker.run(task, version, (), ownership)(_ => Stream.empty).void)

  def cursors: IO[Vector[Cursor]] = store.load(task, ownership).map(_.state.pool.cursors.streams)
  def accept(point: Observation): IO[Unit] = lock.permit.use: _ =>
    for
      checkpoint <- store.load(task, ownership)
      now <- ports.clock
      retry = checkpoint.pendingOutputs.exists(_.value.point == point)
      position = checkpoint.position.fold(0L)(previous => if retry then previous else previous + 1L)
      pending = checkpoint.pendingOutputs.find(output => output.value.routed.changed && output.value.publication.isEmpty)
      saved <- pending.traverse: output =>
        val routed = output.value.routed
        capture(checkpoint.state, routed).map(timeline => prepare(checkpoint.state, routed.cursor, timeline))
      _ <- replacePendingPlan(checkpoint, saved, when = _.publication.isEmpty)
      next <- if retry then IO.pure(None)
        else
          val (state, routed) = ClassifyStreams.route(checkpoint.state, point, now, machine.window.toLong * 2000)
          capture(state, routed)
      _ <- worker.run(task, version, (), ownership)(_ => Stream.emit(Delivery(position, Input.Single(point, now, next), IO.unit)))
        .handleErrorWith:
          case conflict: HistoryHttpError if conflict.code.contains("REVISION_CONFLICT") =>
            store.load(task, ownership).flatMap(replacePendingPlan(_, None, when = _.publication.nonEmpty)) *> IO.raiseError(conflict)
          case failure => IO.raiseError(failure)
    yield ()

  private def replacePendingPlan(
      checkpoint: Checkpoint[StreamState, Command], publication: Option[Publication], when: Command => Boolean
  ): IO[Unit] =
    val pending = checkpoint.pendingOutputs.map: output =>
      if when(output.value) then output.copy(value = output.value.copy(publication = publication)) else output
    IO.whenA(pending != checkpoint.pendingOutputs)(
      store.commit(ownership, checkpoint.revision, checkpoint.copy(revision = checkpoint.revision + 1L, pendingOutputs = pending)))
  private def capture(state: StreamState, routed: RoutedPoint): IO[Option[TimelineSnapshot]] =
    if !routed.changed then IO.pure(None)
    else
      val rows = state.tapes.getOrElse(routed.cursor.id, History.empty).rows
      (rows.headOption, rows.lastOption) match
        case (Some((from, _)), Some((until, _))) => ports.timeline(from, until)
        case _ => IO.pure(None)

  private def prepare(snapshot: StreamState, cursor: Cursor, timeline: Option[TimelineSnapshot],
      liveEdge: Option[Long] = watermark): Publication =
    val points = ClassifyHistory.collected(snapshot.tapes.getOrElse(cursor.id, History.empty))
    val until = points.map(_.time).maxOption.getOrElse(0L)
    val from = points.map(_.time).minOption.getOrElse(0L)
    val slack = machine.window.toLong * 2000
    val historical = liveEdge.exists(end => cursor.position + slack < end)
    val existing = timeline.fold(snapshot.stored)(_.rows).filter(row => ClassifyStreams.overlaps(row, from, until))
    val result = LocalHistory.classify(machine, points)
    val context = Json.obj("segments" -> Json.arr(existing*), "page" -> Json.obj("until" -> Json.fromLong(until)),
      "rightClosed" -> Json.fromBoolean(historical))
    val rows = ClassifyHistory.published(machine, existing, result, context)
    Publication(timeline.map(_.revision), rows, historical, ports.admit(rows, historical))

final case class TimelineSnapshot(revision: String, rows: Vector[Json])

final case class ClassifyPorts(
    persist: HistoryPool => IO[Unit], announce: (Vector[Json], Boolean) => IO[Unit],
    clock: IO[Long] = IO.realTime.map(_.toMillis),
    timeline: (Long, Long) => IO[Option[TimelineSnapshot]] = (_, _) => IO.pure(None),
    atRevision: (Option[String], IO[Unit]) => IO[Unit] = (_, action) => action,
    admit: (Vector[Json], Boolean) => Boolean = (_, _) => true,
    outputScope: Option[OutputScope] = None
)
final case class StreamState(
    pool: HistoryPool, tapes: Map[Long, History], stored: Vector[Json],
    lastClosed: Option[Map[Long, Set[Json]]] = None
)
final case class RoutedPoint(cursor: Cursor, changed: Boolean)

object ClassifyStreams:
  private[runtime] val brokerPrefetch = 1024
  private enum Input:
    case Single(point: Observation, now: Long, timeline: Option[TimelineSnapshot])
    case BrokerBatch(points: Vector[Observation], now: Long)
  private final case class Publication(revision: Option[String], rows: Vector[Json], historical: Boolean, admitted: Boolean)
  private final case class Command(point: Observation, routed: RoutedPoint, publication: Option[Publication])
  private given Codec.AsObject[Cursor] = deriveCodec
  private given Codec.AsObject[Work] = deriveCodec
  private given Codec.AsObject[LocalStreams] = deriveCodec
  private given Codec.AsObject[Observation] = deriveCodec
  private given Codec.AsObject[HistorySegment] = deriveCodec
  private given Codec.AsObject[HistoryState] = deriveCodec
  private given Codec.AsObject[HistoryPool] = deriveCodec
  private given Encoder.AsObject[History] = Encoder.forProduct2("rows", "seen")(value => (value.rows.toMap, value.seen))
  private given Decoder[History] = Decoder.forProduct2("rows", "seen")(
    (rows: Map[Long, Map[String, Observation]], seen: Set[String]) => History(TreeMap.from(rows), seen))
  private given Codec.AsObject[StreamState] = deriveCodec
  private given Codec.AsObject[RoutedPoint] = deriveCodec
  private given Codec.AsObject[Publication] = deriveCodec
  private given Codec.AsObject[Command] = deriveCodec
  private val version = ProcessorVersion("amqp-classify/1", "session", "history-cursors/1")

  def start(machine: MachineConfig, seed: Vector[Json], announce: (Vector[Json], Boolean) => IO[Unit]): IO[ClassifyStreams] =
    open(machine, seed, ClassifyPorts(_ => IO.unit, announce))
  def open(machine: MachineConfig, seed: Vector[Json], ports: ClassifyPorts,
      watermark: Option[Long] = None, database: Option[WorkerDatabase] = None): IO[ClassifyStreams] =
    val pool = HistoryPool(LocalStreams.empty(machine.window.toLong * 2000, 10000), Map.empty)
    val owner = database.fold(1L)(_.generation)
    val run = database.fold(IO.randomUUID.map(_.toString))(_ => IO.pure("live"))
    for
      id <- run
      task = TaskIdentity(machine.id.raw, "amqp-classify", id)
      snapshot = Checkpoint[StreamState, Command](task, version, 0L, None, StreamState(pool, Map.empty, seed), Vector.empty)
      store <- database match
        case Some(db) =>
          val durable = PgCheckpointStore[StreamState, Command](db.transactor)
          durable.claim(owner, snapshot).as(durable)
        case None => CheckpointStore.session(snapshot, owner)
      lock <- Semaphore[IO](1)
    yield new ClassifyStreams(machine, store, task, ports, watermark, lock, owner)
  private[runtime] def route(current: StreamState, point: Observation, now: Long, maxGap: Long): (StreamState, RoutedPoint) =
    val cursors = current.pool.cursors
    val gap = if cursors.maxGap > 0 then cursors.maxGap else maxGap
    // Only event time determines whether a restored tape can continue after downtime.
    val covering = cursors.streams.filter(cursor =>
      cursor.position > point.time &&
        current.tapes.get(cursor.id).flatMap(_.rows.headOption).exists(_._1 <= point.time)
    ).minByOption(cursor => (cursor.position, cursor.id))
    val eligible = covering.fold(cursors.streams)(cursor => Vector(cursor.copy(position = point.time)))
    // StreamWorker's checkpoint owns in-flight work. LocalStreams' pending list is unused here.
    val routed = cursors.copy(maxGap = gap, streams = eligible, pending = Vector.empty).route(point, now)
    val cursor = covering.fold(routed.stream)(_.copy(touchedAt = now))
    val streams = (cursors.streams.filterNot(_.id == cursor.id) :+ cursor).takeRight(64)
    val retained = streams.map(_.id).toSet
    val kept = routed.state.copy(streams = streams, pending = Vector.empty)
    val pool = HistoryPool(kept, current.pool.states.filter((id, _) => retained(id)))
    val history = current.tapes.getOrElse(cursor.id, History.empty)
    val next = history.accept(point, Conflict.first)
    val tapes = current.tapes.filter((id, _) => retained(id)).updated(cursor.id, next)
    (current.copy(pool = pool, tapes = tapes), RoutedPoint(cursor, next.rows != history.rows))
  private[runtime] def overlaps(row: Json, from: Long, until: Long): Boolean =
    val start = row.hcursor.get[String]("start_time").toOption.map(Instant.parse(_).toEpochMilli).getOrElse(0L)
    val end = row.hcursor.get[String]("end_time").toOption.map(Instant.parse(_).toEpochMilli).getOrElse(0L)
    start <= until && end >= from
