package scada.processing.runtime

import cats.effect.{FiberIO, IO, Ref, Resource}
import cats.syntax.all.*
import fs2.Stream
import scala.concurrent.duration.*

final case class ProcessorAssignment(taskId: String, machine: String, generation: Long, configPath: String,
    environment: Map[String, String])

/** A single worker owns cancellable fibers for the assignments selected by the control plane. */
object AssignedProcessor:
  private final case class Running(assignment: ProcessorAssignment, fiber: FiberIO[Unit])

  private def wanted(assignments: Vector[ProcessorAssignment]): IO[Map[String, ProcessorAssignment]] =
    val valid = assignments.forall(a => a.taskId.nonEmpty && a.machine.nonEmpty && a.generation > 0) &&
      assignments.map(_.taskId).distinct.size == assignments.size &&
      assignments.map(_.machine).distinct.size == assignments.size && assignments.size <= 64
    IO.raiseUnless(valid)(IllegalArgumentException("Ambiguous processing assignments")) *>
      IO.pure(assignments.map(a => a.taskId -> a).toMap)

  def run(snapshots: Stream[IO, Vector[ProcessorAssignment]], launch: ProcessorAssignment => IO[Unit],
      report: (String, Throwable) => IO[Unit], retryDelay: FiniteDuration = 2.seconds): IO[Unit] =
    Resource.make(Ref.of[IO, Map[String, Running]](Map.empty)) { active =>
      active.get.flatMap(_.values.toVector.traverse_(_.fiber.cancel))
    }.use { active =>
      def keepRunning(input: ProcessorAssignment): IO[Unit] =
        (IO.defer(launch(input)) *> IO.raiseError[Unit](IllegalStateException("Assigned processor exited")))
          .handleErrorWith(error => report(input.taskId, error) *> IO.sleep(retryDelay) *> IO.defer(keepRunning(input)))

      def reconcile(desired: Map[String, ProcessorAssignment]): IO[Unit] =
        active.get.flatMap { running =>
          val removed = running.valuesIterator.filterNot(job => desired.get(job.assignment.taskId).contains(job.assignment)).toVector
          // Stop a removed owner before starting a replacement for the same machine.
          removed.traverse_(job => job.fiber.cancel *> active.update(_ - job.assignment.taskId)) *>
            active.get.flatMap { retained =>
              desired.valuesIterator.filterNot(input => retained.contains(input.taskId)).toVector.traverse_ { input =>
                IO.uncancelable(_ => keepRunning(input).start.flatMap(fiber =>
                  active.update(_.updated(input.taskId, Running(input, fiber)))))
              }
            }
        }

      snapshots.evalMap(input => wanted(input).flatMap(reconcile)).compile.drain
    }
