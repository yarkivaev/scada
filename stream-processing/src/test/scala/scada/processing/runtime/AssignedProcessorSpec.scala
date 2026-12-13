package scada.processing.runtime

import cats.effect.{IO, Resource}
import cats.effect.std.Queue
import cats.syntax.all.*
import fs2.Stream
import munit.CatsEffectSuite
import scala.concurrent.duration.*

class AssignedProcessorSpec extends CatsEffectSuite:
  private def assignment(machine: String, generation: Long): ProcessorAssignment =
    ProcessorAssignment(s"shadow/$machine", machine, generation, s"/profiles/$machine.conf", Map.empty)

  test("updates one assignment after stopping its previous execution and keeps its sibling") {
    val first = assignment("unit-a", 1)
    val second = assignment("unit-b", 1)
    val replacement = first.copy(generation = 2)
    for
      desired <- Queue.unbounded[IO, Vector[ProcessorAssignment]]
      events <- Queue.unbounded[IO, (String, ProcessorAssignment)]
      launch = (input: ProcessorAssignment) =>
        (events.offer(("started", input)) *> IO.never[Unit]).onCancel(events.offer(("stopped", input)))
      run = AssignedProcessor.run(Stream.fromQueueUnterminated(desired), launch, (_, error) => IO.raiseError(error))
      _ <- Resource.make(run.start)(_.cancel).use { _ =>
        for
          _ <- desired.offer(Vector(first, second))
          started <- List.fill(2)(events.take).sequence
          _ = assertEquals(started.toSet, Set(("started", first), ("started", second)))
          _ <- desired.offer(Vector(replacement, second))
          stopped <- events.take
          restarted <- events.take
          _ = assertEquals(stopped, ("stopped", first))
          _ = assertEquals(restarted, ("started", replacement))
          _ <- desired.offer(Vector.empty)
          finalEvents <- List.fill(2)(events.take).sequence
          _ = assertEquals(finalEvents.toSet, Set(("stopped", replacement), ("stopped", second)))
        yield ()
      }.timeout(10.seconds)
    yield ()
  }

  test("rejects two assignments for the same machine before starting either") {
    val first = assignment("unit-a", 1)
    val duplicate = first.copy(taskId = "other-task")
    val desired = Stream.emit(Vector(first, duplicate)).covary[IO]
    val run = AssignedProcessor.run(desired, _ => IO.raiseError(new AssertionError("Unexpected launch")), (_, _) => IO.unit)
    interceptIO[IllegalArgumentException](run).void
  }
