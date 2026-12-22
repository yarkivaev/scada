package scada.processing.runtime

import io.yarkivaev.segmentation.{HistorySegment, HistoryState, ObservedSegmentation}
import cats.effect.{IO, Resource}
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
import scada.processing.infra.{ClassifierStreamAnchor, ClassifierStreamRecord, StreamDecision}
import scada.processing.infra.checkpoint.{EdgeCheckpointConfig, EdgeCheckpointStore}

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
    ownership: Long,
    journal: Option[ClassifySealedJournal]
):
  import ClassifyStreams.{Command, Input, Publication, version}

  // Accessed only under lock. A new owner must publish its first open phase
  // even when an older owner already published the same bounds.
  private val announcedPending = scala.collection.mutable.LinkedHashSet.empty[Long]
  private val classifier = ObservedSegmentation(machine.segments, machine.window, Vector.empty)

  private val processor = new Processor[Unit, StreamState, Input, Command]:
    override def step(config: Unit, state: StreamState, input: Input)
        : Either[ProcessingError, StepResult[StreamState, Command]] =
      input match
        case Input.Single(point, now, timeline) =>
          val (next, routed) = ClassifyStreams.route(state, point, now, machine.window.toLong * 2000)
          val publication = Option.when(routed.changed)(prepare(next, routed.cursor, timeline))
          Right(StepResult(next, Vector(Command.observation(point, routed, publication))))
        case Input.BrokerBatch(points, now, announced, anchors, decisions) =>
          val classified = classifyBatch(state, points, now, announced)
          val applied = if anchors.isEmpty then classified.state
            else classified.state.copy(streamAnchors = Some(state.streamAnchors.getOrElse(Map.empty) ++ anchors))
          Right(StepResult(applied, classified.outputs ++ decisions.map(Command.operatorDecision)))

  private def classifyBatch(state: StreamState, points: Vector[Observation], now: Long, announced: Set[Long]): StepResult[StreamState, Command] =
    val recent = state.recentEvents.getOrElse(Vector.empty)
    val seen = recent.toSet
    val fresh = points.distinctBy(_.eventId).filterNot(point => seen(point.eventId))
    val (next, changed, revised, late) = fresh.foldLeft((state, Map.empty[Long, Observation], Set.empty[Long], Vector.empty[Observation])):
      case ((snapshot, touched, revised, late), point) =>
        if ClassifyStreams.sealedAt(snapshot, point.time) then (snapshot, touched, revised, late :+ point)
        else
          val (updated, routed) = ClassifyStreams.route(snapshot, point, now, machine.window.toLong * 2000,
            retain = Int.MaxValue)
          val changes = if routed.changed then touched.updated(routed.cursor.id, point) else touched
          val reorders = routed.changed && snapshot.pool.cursors.streams.exists(cursor =>
            cursor.id == routed.cursor.id && point.time <= cursor.position)
          (updated, changes, if reorders then revised + routed.cursor.id else revised, late)
    val cursors = next.pool.cursors.streams
    val projected = changed.keysIterator.map(id => id -> project(next, id)).toMap
    val heads = projected.foldLeft(next.heads.getOrElse(Map.empty)): (known, item) =>
      val (id, projection) = item
      val head = ClassifyStreams.tapeStart(next, id).flatMap: start =>
        projection.head(next.tapes(id), start, known.get(id))
      head.fold(known - id)(value => known.updated(id, value))
    val following = cursors.sortBy(cursor => ClassifyStreams.tapeStart(next, cursor.id).getOrElse(cursor.position))
      .sliding(2).collect { case Vector(left, right) => left -> right }.toMap
    val touched = following.foldLeft(changed): (points, pair) =>
      val (left, right) = pair
      val neighbor = heads.get(right.id).filter(h => h.time > left.position &&
        h.time - left.position <= next.pool.cursors.maxGap)
      changed.get(right.id).filter(_ => neighbor.nonEmpty && !points.contains(left.id))
        .fold(points)(point => points.updated(left.id, point))
    val newest = cursors.map(_.position).maxOption
    val retained = next.lastClosed.getOrElse(Map.empty).filter((id, _) => next.tapes.contains(id))
    val pending = next.lastPending.getOrElse(Map.empty)
    val (published, pendingPhases, outputs) = cursors.sortBy(cursor => (cursor.position, cursor.id))
      .foldLeft((retained, pending, Vector.empty[Command])):
        case ((known, open, commands), cursor) =>
          touched.get(cursor.id).fold((known, open, commands)): point =>
            val projection = projected.getOrElse(cursor.id, project(next, cursor.id))
            val continuation = for
              right <- following.get(cursor)
              head <- heads.get(right.id)
              phase <- projection.join(classifier, head)
            yield (phase, head.closed || newest.exists(_ - right.position > machine.window.toLong * 2000), head.time)
            val publication = prepare(next, cursor, None, newest, Some(projection), continuation)
            val previous = known.getOrElse(cursor.id, Set.empty)
            val correction = Option.when(revised(cursor.id) && continuation.isEmpty)(previous ++ open.get(cursor.id))
              .flatMap(ClassifyCorrection.plan(machine.id, _, publication.rows))
            val rows = correction.getOrElse(publication.rows.filterNot(row =>
              previous(row) || (announced(cursor.id) && open.get(cursor.id).exists(ClassifyStreams.samePending(_, row)))))
            val command = Command.observation(point, RoutedPoint(cursor, true), Some(publication.copy(rows = rows)))
            val closed = publication.rows.iterator.filter(_.hcursor.get[Double]("duration").exists(_ > 0)).toSet
            val updated = if publication.admitted then known.updated(cursor.id, closed) else known
            val pendingRow = publication.rows.find(_.hcursor.get[Double]("duration").contains(0.0))
            val nextOpen = if !publication.admitted then open else
              pendingRow.fold(open - cursor.id)(row => open.updated(cursor.id, row))
            val nextCommands = if ports.coalescePending && rows.isEmpty then commands else commands :+ command
            (updated, nextOpen, nextCommands)
    val active = cursors.takeRight(ClassifyStreams.activeTapes)
    val capacity = ClassifyStreams.replayRows / active.size.max(1)
    val compacted = active.foldLeft(ClassifyStreams.retain(next.copy(lastClosed = Some(published), lastPending = Some(pendingPhases), heads = Some(heads)), active)): (snapshot, cursor) =>
      val id = cursor.id
      val prefixes = snapshot.prefixes.getOrElse(Map.empty)
      val (tail, prefix) = ClassifyTape.compact(classifier, snapshot.tapes(id), prefixes.get(id), capacity)
      prefix.fold(snapshot): anchor =>
        val keepFrom = anchor.segment.fold(anchor.position)(_.start)
        val closed = published.getOrElse(id, Set.empty).filter(ClassifyStreams.overlaps(_, keepFrom, Long.MaxValue))
        snapshot.copy(tapes = snapshot.tapes.updated(id, tail),
          prefixes = Some(prefixes.updated(id, anchor)),
          lastClosed = snapshot.lastClosed.map(_.updated(id, closed)))
    val deferred = late.headOption.toVector.map(point =>
      Command.observation(point, RoutedPoint(Cursor(0L, point.time, now), false), None, Some(late)))
    val retainedEvents = (recent ++ fresh.map(_.eventId)).takeRight(2 * ClassifyStreams.brokerPrefetch)
    StepResult(compacted.copy(recentEvents = Some(retainedEvents)), outputs ++ deferred)

  private def publish(output: io.yarkivaev.streamworker.Output[Command]): IO[Unit] =
    val attempt = output.value.publication.filter(_.admitted).traverse_ { publication =>
      ports.atRevision(publication.revision, ports.announce(publication.rows, publication.historical)) *>
        IO.whenA(ports.coalescePending && publication.rows.exists(_.hcursor.get[Double]("duration").contains(0.0)))(
          IO {
            output.value.routed.foreach(routed => announcedPending.add(routed.cursor.id))
            if announcedPending.size > 2 * ClassifyStreams.activeTapes then announcedPending.remove(announcedPending.head)
            ()
          })
    } *> output.value.deferred.traverse_(points => journal.fold(ports.defer(points))(_.defer(points))) *>
      output.value.decision.traverse_(decision =>
        ports.decide(decision.destination, decision.body, ownership, decision.legacyWire.contains(true)))
    ports.outputScope.fold(attempt)(_.within(output.id)(attempt))

  private val brokerWorker = StreamWorker(processor, store, (_, output) => publish(output))
  private val worker = StreamWorker(processor, store, (_, output) =>
    publish(output) *> store.load(task, ownership).flatMap(checkpoint => ports.persist(checkpoint.state.pool)))

  def consume(input: Stream[IO, Observation]): Stream[IO, Unit] = input.evalMap(accept)
  def consumeDurable(input: Stream[IO, (Observation, IO[Unit])]): Stream[IO, Unit] =
    input.evalMap((point, acknowledge) => accept(point) *> acknowledge)
  def consumeBroker(input: Stream[IO, (Observation, IO[Unit])], batchSize: Int = ClassifyStreams.brokerPrefetch)
      : Stream[IO, Unit] =
    input.groupWithin(batchSize, 500.millis).evalMap: batch =>
      processBrokerBatch(batch.toVector.map(_._1), Map.empty, Vector.empty) *> batch.toVector.traverse_(_._2)

  private[runtime] def streamAnchors: IO[Map[String, ClassifierStreamAnchor]] =
    store.load(task, ownership).map(_.state.streamAnchors.getOrElse(Map.empty))

  private[runtime] def consumeStreams(input: Stream[IO, ClassifierStreamRecord], batchSize: Int): Stream[IO, Unit] =
    input.groupWithin(batchSize, 500.millis).evalMap: batch =>
      val records = batch.toVector
      val points = records.flatMap(_.payload.flatMap(_.toOption)).sortBy(point => (point.time, point.eventId))
      val anchors = records.map(record => record.sourceId -> record.anchor).toMap
      val decisions = records.flatMap(_.payload.flatMap(_.swap.toOption))
      processBrokerBatch(points, anchors, decisions) *> records.traverse_(_.acknowledge)

  private def processBrokerBatch(points: Vector[Observation], anchors: Map[String, ClassifierStreamAnchor],
      decisions: Vector[StreamDecision]): IO[Unit] = lock.permit.use { _ =>
    for
      ready <- journal.fold(IO.pure(points)): log =>
        store.load(task, ownership).flatMap(checkpoint =>
          log.stage(points, time => ClassifyStreams.needsRepair(checkpoint.state, time)))
      now <- ports.clock
      _ <- brokerWorker.run(task, version, (), ownership): cursor =>
        val position = cursor.fold(0L)(Math.incrementExact)
        Stream.emit(Delivery(position, Input.BrokerBatch(ready, now, announcedPending.toSet, anchors, decisions), IO.unit))
    yield ()
  }

  def flush: IO[Unit] =
    lock.permit.use(_ => brokerWorker.run(task, version, (), ownership)(_ => Stream.empty).void)

  private[runtime] def repairSealed(publish: (String, Json) => IO[Unit]): IO[Unit] =
    journal.traverse_(log => lock.permit.use(_ => log.repair(publish)))

  def cursors: IO[Vector[Cursor]] = store.load(task, ownership).map(_.state.pool.cursors.streams)
  def accept(point: Observation): IO[Unit] = lock.permit.use: _ =>
    for
      checkpoint <- store.load(task, ownership)
      now <- ports.clock
      retry = checkpoint.pendingOutputs.exists(_.value.point.contains(point))
      position = checkpoint.position.fold(0L)(previous => if retry then previous else previous + 1L)
      pending = checkpoint.pendingOutputs.find(output => output.value.publication.isEmpty &&
        output.value.routed.exists(_.changed)).flatMap(_.value.routed)
      saved <- pending.traverse: routed =>
        capture(checkpoint.state, routed).map(timeline => prepare(checkpoint.state, routed.cursor, timeline))
      _ <- replacePendingPlan(checkpoint, saved, when = command => command.publication.isEmpty && command.decision.isEmpty)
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

  private def project(snapshot: StreamState, id: Long): ClassifyTape.Projection =
    ClassifyTape.project(classifier, snapshot.tapes.getOrElse(id, History.empty), snapshot.prefixes.flatMap(_.get(id)),
      Option.when(machine.closeTransitionAtNextObservation)(machine.window))

  private def prepare(snapshot: StreamState, cursor: Cursor, timeline: Option[TimelineSnapshot],
      liveEdge: Option[Long] = watermark, projected: Option[ClassifyTape.Projection] = None,
      continuation: Option[(HistorySegment, Boolean, Long)] = None): Publication =
    val history = snapshot.tapes.getOrElse(cursor.id, History.empty)
    val prefix = snapshot.prefixes.flatMap(_.get(cursor.id))
    val until = continuation.map(_._1.end).getOrElse(history.rows.lastOption.fold(0L)(_._1))
    val from = prefix.flatMap(_.segment).map(_.start).orElse(history.rows.headOption.map(_._1)).getOrElse(0L)
    val slack = machine.window.toLong * 2000
    val historical = liveEdge.exists(end => cursor.position + slack < end)
    val existing = timeline.fold(snapshot.stored)(_.rows).filter(row => ClassifyStreams.overlaps(row, from, until))
    val local = projected.getOrElse(project(snapshot, cursor.id)).phases
    // The earlier start remains the phase identity. Overlapping coverage lets the sink absorb the temporary live start.
    val result = continuation.fold(local)((phase, _, _) => local.dropRight(1) :+ phase)
    val rightClosed = continuation.fold(historical)(_._2)
    val context = Json.obj("segments" -> Json.arr(existing*), "page" -> Json.obj("until" -> Json.fromLong(until)),
      "rightClosed" -> Json.fromBoolean(rightClosed))
    val computed = ClassifyHistory.published(machine, existing, result, context)
    val rows = continuation.fold(computed): (phase, _, rightStart) =>
      val leftEnd = local.last.end
      computed.map: row =>
        val cursor = row.hcursor
        if cursor.get[String]("start_time").contains(Instant.ofEpochMilli(phase.start).toString) &&
            cursor.get[String]("end_time").contains(Instant.ofEpochMilli(phase.end).toString) then
          row.mapObject(_.add("recoveredJoin", Json.obj("leftEnd" -> Json.fromLong(leftEnd),
            "rightStart" -> Json.fromLong(rightStart))))
        else row
    val output = if historical && projected.nonEmpty then rows.map: row =>
      val cursor = row.hcursor
      if cursor.get[Double]("duration").exists(_ > 0) && !cursor.downField("recoveredJoin").succeeded then
        row.mapObject(_.add("recoveredTail", Json.True))
      else row
    else rows
    Publication(timeline.map(_.revision), output, historical, ports.admit(output, historical))

final case class TimelineSnapshot(revision: String, rows: Vector[Json])

final case class ClassifyPorts(
    persist: HistoryPool => IO[Unit], announce: (Vector[Json], Boolean) => IO[Unit],
    clock: IO[Long] = IO.realTime.map(_.toMillis),
    timeline: (Long, Long) => IO[Option[TimelineSnapshot]] = (_, _) => IO.pure(None),
    atRevision: (Option[String], IO[Unit]) => IO[Unit] = (_, action) => action,
    admit: (Vector[Json], Boolean) => Boolean = (_, _) => true,
    outputScope: Option[OutputScope] = None,
    defer: Vector[Observation] => IO[Unit] = _ => IO.raiseError(IllegalStateException("A late observation store is required")),
    coalescePending: Boolean = false,
    decide: (String, Json, Long, Boolean) => IO[Unit] =
      (_, _, _, _) => IO.raiseError(IllegalStateException("A durable decision output is required"))
)
final case class StreamState(
    pool: HistoryPool, tapes: Map[Long, History], stored: Vector[Json],
    lastClosed: Option[Map[Long, Set[Json]]] = None,
    prefixes: Option[Map[Long, HistoryState]] = None,
    tapeStarts: Option[Map[Long, Long]] = None,
    retired: Option[Vector[ClassifyTape.Range]] = None,
    recentEvents: Option[Vector[String]] = None,
    rules: Option[String] = None,
    heads: Option[Map[Long, ClassifyTape.Head]] = None,
    lastPending: Option[Map[Long, Json]] = None,
    streamAnchors: Option[Map[String, ClassifierStreamAnchor]] = None
)
final case class RoutedPoint(cursor: Cursor, changed: Boolean)

object ClassifyStreams:
  private def samePending(previous: Json, current: Json): Boolean =
    current.hcursor.get[Double]("duration").contains(0.0) &&
      previous.mapObject(_.remove("end_time")) == current.mapObject(_.remove("end_time"))

  private[runtime] val brokerPrefetch = 1024
  private val activeTapes = 64
  private val replayRows = 1024
  private[runtime] def prefetch(machines: Int): Int = (2 * brokerPrefetch / machines.max(1)).max(1).min(brokerPrefetch)
  private enum Input:
    case Single(point: Observation, now: Long, timeline: Option[TimelineSnapshot])
    case BrokerBatch(points: Vector[Observation], now: Long, announced: Set[Long],
        anchors: Map[String, ClassifierStreamAnchor], decisions: Vector[StreamDecision])
  private final case class Publication(revision: Option[String], rows: Vector[Json], historical: Boolean, admitted: Boolean)
  private final case class Command(point: Option[Observation], routed: Option[RoutedPoint], publication: Option[Publication],
      deferred: Option[Vector[Observation]] = None, decision: Option[StreamDecision] = None)
  private object Command:
    def observation(point: Observation, routed: RoutedPoint, publication: Option[Publication],
        deferred: Option[Vector[Observation]] = None): Command =
      Command(Some(point), Some(routed), publication, deferred)
    def operatorDecision(decision: StreamDecision): Command = Command(None, None, None, decision = Some(decision))
  private given Codec.AsObject[Cursor] = deriveCodec
  private given Codec.AsObject[Work] = deriveCodec
  private given Codec.AsObject[LocalStreams] = deriveCodec
  private given Codec.AsObject[Observation] = deriveCodec
  private given Codec.AsObject[HistorySegment] = deriveCodec
  private given Codec.AsObject[ClassifyTape.Head] = deriveCodec
  private given Codec.AsObject[HistoryState] = deriveCodec
  private given Codec.AsObject[ClassifyTape.Range] = deriveCodec
  private given Codec.AsObject[HistoryPool] = deriveCodec
  private given Encoder.AsObject[History] = Encoder.forProduct2("rows", "seen")(value => (value.rows.toMap, value.seen))
  private given Decoder[History] = Decoder.forProduct2("rows", "seen")(
    (rows: Map[Long, Map[String, Observation]], seen: Set[String]) => History(TreeMap.from(rows), seen))
  private given Codec.AsObject[ClassifierStreamAnchor] = deriveCodec
  private given Codec.AsObject[StreamDecision] = deriveCodec
  private given Codec.AsObject[StreamState] = deriveCodec
  private lazy val edgeStateCodec: Codec.AsObject[StreamState] =
    given Codec[History] = EdgeCheckpointHistory.codec
    deriveCodec[StreamState]
  private given Codec.AsObject[RoutedPoint] = deriveCodec
  private given Codec.AsObject[Publication] = deriveCodec
  private given Codec.AsObject[Command] = deriveCodec
  private val version = ProcessorVersion("amqp-classify/1", "session", "history-cursors/1")

  def start(machine: MachineConfig, seed: Vector[Json], announce: (Vector[Json], Boolean) => IO[Unit]): IO[ClassifyStreams] =
    open(machine, seed, ClassifyPorts(_ => IO.unit, announce))

  private def rulesOf(machine: MachineConfig): String =
    HistoryClient.fingerprint(Json.arr(Json.fromInt(machine.window), Json.fromString(machine.segments.toString)))

  private def initial(machine: MachineConfig, task: TaskIdentity, seed: Vector[Json], rules: Option[String]): Checkpoint[StreamState, Command] =
    val pool = HistoryPool(LocalStreams.empty(machine.window.toLong * 2000, 10000), Map.empty)
    Checkpoint(task, version, 0L, None, StreamState(pool, Map.empty, seed, rules = rules), Vector.empty)

  def openEdge(machine: MachineConfig, ports: ClassifyPorts, edge: EdgeCheckpointConfig): Resource[IO, (ClassifyStreams, Stream[IO, Unit])] =
    val rules = rulesOf(machine)
    val task = TaskIdentity(machine.id.raw, "amqp-classify", "live")
    given Codec.AsObject[StreamState] = edgeStateCodec
    val durable = new EdgeCheckpointStore[StreamState, Command](edge)
    val owner = edge.generation
    val checkpoint = initial(machine, task, Vector.empty, Some(rules))
    for
      restored <- Resource.make(durable.claim(owner, checkpoint))(_ => durable.release(task, owner).handleErrorWith(_ => IO.unit))
      _ <- Resource.eval(IO.raiseUnless(restored.state.rules.contains(rules))(
        IllegalStateException("Assigned classifier rules differ from the edge checkpoint")))
      lock <- Resource.eval(Semaphore[IO](1))
    yield (new ClassifyStreams(machine, durable, task, ports, None, lock, owner, None),
      Stream.awakeEvery[IO](5.seconds).evalMap(_ => durable.renew(task, owner)))

  def open(machine: MachineConfig, seed: Vector[Json], ports: ClassifyPorts,
      watermark: Option[Long] = None, database: Option[WorkerDatabase] = None,
      upgradeBrokerCheckpoint: Boolean = false, repairSealedHistory: Boolean = false): IO[ClassifyStreams] =
    val owner = database.fold(1L)(_.generation)
    val run = database.fold(IO.randomUUID.map(_.toString))(_ => IO.pure("live"))
    val rules = rulesOf(machine)
    for
      id <- run
      task = TaskIdentity(machine.id.raw, "amqp-classify", id)
      snapshot = initial(machine, task, seed, Option.when(upgradeBrokerCheckpoint)(rules))
      store <- database match
        case Some(db) =>
          val durable = PgCheckpointStore[StreamState, Command](db.transactor)
          val upgrade = IO.whenA(upgradeBrokerCheckpoint)(ClassifyCheckpointUpgrade.run(db, task, version,
            ObservedSegmentation(machine.segments, machine.window, Vector.empty), replayRows, rules) *>
            ClassifyCheckpointUpgrade.drainOversized(db, task, ports))
          (durable.claim(owner, snapshot) *> upgrade).as(durable)
        case None => CheckpointStore.session(snapshot, owner)
      lock <- Semaphore[IO](1)
    yield new ClassifyStreams(machine, store, task, ports, watermark, lock, owner,
      database.filter(_ => repairSealedHistory).map(ClassifySealedJournal(_, machine, rules)))
  private[runtime] def route(current: StreamState, point: Observation, now: Long, maxGap: Long,
      retain: Int = activeTapes): (StreamState, RoutedPoint) =
    val cursors = current.pool.cursors
    val gap = if cursors.maxGap > 0 then cursors.maxGap else maxGap
    // Only event time determines whether a restored tape can continue after downtime.
    val covering = ClassifyStreams.covering(current, point.time)
    val eligible = covering.fold(cursors.streams)(cursor => Vector(cursor.copy(position = point.time)))
    // StreamWorker's checkpoint owns in-flight work. LocalStreams' pending list is unused here.
    val routed = cursors.copy(maxGap = gap, streams = eligible, pending = Vector.empty).route(point, now)
    val cursor = covering.fold(routed.stream)(_.copy(touchedAt = now))
    val streams = cursors.streams.filterNot(_.id == cursor.id) :+ cursor
    val kept = routed.state.copy(streams = streams, pending = Vector.empty)
    val history = current.tapes.getOrElse(cursor.id, History.empty)
    val accepted = history.accept(point, Conflict.first)
    val changed = accepted.rows != history.rows
    val next = if retain == Int.MaxValue && !changed then history else accepted
    val tapes = current.tapes.updated(cursor.id, next)
    val starts = current.tapeStarts.getOrElse(Map.empty)
    val start = starts.get(cursor.id).orElse(history.rows.headOption.map(_._1)).fold(point.time)(_.min(point.time))
    val updated = current.copy(pool = current.pool.copy(cursors = kept), tapes = tapes,
      tapeStarts = Some(starts.updated(cursor.id, start)))
    (if streams.size <= retain then updated else ClassifyStreams.retain(updated, streams.takeRight(retain))) ->
      RoutedPoint(cursor, changed)

  private def retain(state: StreamState, active: Vector[Cursor]): StreamState =
    val ids = active.iterator.map(_.id).toSet
    val evicted = state.pool.cursors.streams.filterNot(cursor => ids(cursor.id)).map: cursor =>
      ClassifyTape.Range(tapeStart(state, cursor.id).getOrElse(cursor.position), cursor.position)
    val retired = (state.retired.getOrElse(Vector.empty) ++ evicted).takeRight(activeTapes)
    state.copy(lastPending = state.lastPending.map(_.filter((id, _) => ids(id))), pool = HistoryPool(state.pool.cursors.copy(streams = active), state.pool.states.filter((id, _) => ids(id))),
      tapes = state.tapes.filter((id, _) => ids(id)), lastClosed = state.lastClosed.map(_.filter((id, _) => ids(id))),
      prefixes = state.prefixes.map(_.filter((id, _) => ids(id))), heads = state.heads.map(_.filter((id, _) => ids(id))),
      tapeStarts = state.tapeStarts.map(_.filter((id, _) => ids(id))), retired = Option.when(retired.nonEmpty)(retired))

  private def tapeStart(state: StreamState, id: Long): Option[Long] =
    state.tapeStarts.flatMap(_.get(id)).orElse(state.tapes.get(id).flatMap(_.rows.headOption.map(_._1)))

  private def covering(state: StreamState, time: Long): Option[Cursor] =
    state.pool.cursors.streams.filter(cursor =>
      cursor.position > time && tapeStart(state, cursor.id).exists(_ <= time)
    ).minByOption(cursor => (cursor.position, cursor.id))

  private def needsRepair(state: StreamState, time: Long): Boolean =
    val first = state.pool.cursors.streams.flatMap(cursor => tapeStart(state, cursor.id).map(_ -> cursor.id)).minOption
    sealedAt(state, time) || first.exists((start, id) =>
      time < start && state.prefixes.exists(_.contains(id)))

  // The head and prefix can prove a seam within one continuous phase. If the
  // prefix erased intervening phases, the saved head alone cannot prove it.
  private def compactedNeighbour(state: StreamState, time: Long): Boolean =
    val cursors = state.pool.cursors
    val maxGap = cursors.maxGap
    val next = cursors.streams.flatMap(cursor => tapeStart(state, cursor.id).map(_ -> cursor.id))
      .filter(_._1 > time).minOption
    next.exists: (start, id) =>
      val head = state.heads.flatMap(_.get(id))
      val missing = state.prefixes.flatMap(_.get(id)).exists: prefix =>
        !head.exists(first => first.time == start && prefix.segment.exists(phase =>
          phase.start == first.phase.start && phase.name == first.phase.name))
      missing && (start - time <= maxGap || cursors.streams.exists(left =>
        left.position < time && start - left.position <= 2 * maxGap))

  private[runtime] def sealedAt(state: StreamState, time: Long): Boolean =
    covering(state, time).fold(
      compactedNeighbour(state, time) || (state.retired.exists(_.exists(range =>
        range.start <= time && (time <= range.end || time - range.end <= state.pool.cursors.maxGap))) &&
        !state.pool.cursors.streams.exists(cursor =>
          time >= cursor.position && time - cursor.position <= state.pool.cursors.maxGap))
    )(cursor => state.prefixes.flatMap(_.get(cursor.id)).exists(_.position >= time))
  private[runtime] def overlaps(row: Json, from: Long, until: Long): Boolean =
    val start = row.hcursor.get[String]("start_time").toOption.map(Instant.parse(_).toEpochMilli).getOrElse(0L)
    val end = row.hcursor.get[String]("end_time").toOption.map(Instant.parse(_).toEpochMilli).getOrElse(0L)
    start <= until && end >= from
