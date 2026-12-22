package scada.processing.runtime

import cats.effect.{IO, Ref, Resource}
import cats.effect.std.Semaphore
import io.circe.{Decoder, Encoder}
import io.yarkivaev.streamworker.{Checkpoint, CheckpointStore, Output, OutputId, ProcessorVersion, StaleOwnership, TaskIdentity}
import io.yarkivaev.streamworker.postgres.PgCheckpointStore
import scada.processing.infra.state.StateJournal

object WorkerStores:
  final case class Binding[S, O](store: CheckpointStore[S, O], task: TaskIdentity, ownership: Long)

  /** Claim the database checkpoint before draining pending outputs. Reconcile run mode without changing the outbox. */
  def database[S: Encoder: Decoder, O: Encoder: Decoder](
      db: WorkerDatabase,
      initial: Checkpoint[S, O]
  )(reconcile: S => Option[S]): IO[Binding[S, O]] =
    val store = PgCheckpointStore[S, O](db.transactor)
    val owner = db.generation
    for
      _ <- store.claim(owner, initial)
      saved <- store.loadCompatible(initial.task, initial.version, owner)
      _ <- reconcile(saved.state).fold(IO.unit): next =>
        store.commit(owner, saved.revision, saved.copy(revision = saved.revision + 1L, state = next))
    yield Binding(store, initial.task, owner)

  /** Update the application journal before advancing the in-memory cursor. Caller owns the file lock. */
  def local[S, O](initial: Checkpoint[S, O])(persist: Checkpoint[S, O] => IO[Unit]): IO[Binding[S, O]] =
    val owner = 0L
    for
      state <- Ref.of[IO, Checkpoint[S, O]](initial)
      lock <- Semaphore[IO](1)
    yield
      val store = new CheckpointStore[S, O]:
        def load(task: TaskIdentity, ownership: Long): IO[Checkpoint[S, O]] =
          IO.raiseUnless(task == initial.task && ownership == owner)(StaleOwnership(task, ownership)) *> state.get

        def commit(ownership: Long, expectedRevision: Long, next: Checkpoint[S, O]): IO[Unit] =
          lock.permit.use: _ =>
            IO.uncancelable: _ =>
              load(next.task, ownership).flatMap: current =>
                IO.raiseUnless(current.revision == expectedRevision)(IllegalStateException("Worker checkpoint revision changed")) *>
                  persist(next) *> state.set(next)
      Binding(store, initial.task, owner)


  /** Stable receipt metadata for application-owned journal formats. */
  final case class JournalCursor(runId: String, position: Option[Long], revision: Long, closedThrough: Long)
      derives Encoder.AsObject, Decoder

  final case class JournalSnapshot[S, O](state: S, pending: Option[O], cursor: Option[JournalCursor], observedThrough: Long)

  /** Restore a local outbox without changing its wire format or replay identity. */
  def journal[A, S, O](open: Resource[IO, StateJournal[A]], machine: String, source: String,
      version: ProcessorVersion, publishedThrough: Long)(
      read: A => JournalSnapshot[S, O], restore: (S, Long) => S, attachCursor: (A, JournalCursor) => A,
      write: (Checkpoint[S, O], JournalCursor) => Option[A], closedThrough: S => Long
  ): Resource[IO, Binding[S, O]] =
    open.evalMap: journal =>
      for
        record <- journal.load
        saved <- IO(read(record))
        edge = math.max(publishedThrough, math.max(saved.observedThrough, saved.cursor.fold(0L)(_.closedThrough)))
        cursor <- saved.cursor.fold(IO.randomUUID.map(id => JournalCursor(id.toString, None, 0L, edge)))(IO.pure)
        task = TaskIdentity(machine, source, cursor.runId)
        pending = saved.pending.map(value => Output(OutputId(task, cursor.position.getOrElse(0L), 0), value))
        start = Checkpoint(task, version, cursor.revision, cursor.position, restore(saved.state, edge), pending.toVector)
        _ <- IO.whenA(saved.cursor.isEmpty && saved.pending.nonEmpty)(journal.save(attachCursor(record, cursor)))
        binding <- local(start): next =>
          val receipt = JournalCursor(next.task.runId, next.position, next.revision, closedThrough(next.state))
          write(next, receipt).fold(IO.unit)(journal.save)
      yield binding
