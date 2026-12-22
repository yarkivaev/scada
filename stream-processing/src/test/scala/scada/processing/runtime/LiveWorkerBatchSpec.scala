package scada.processing.runtime

import cats.effect.{IO, Ref}
import fs2.Stream
import io.yarkivaev.streamworker.{Checkpoint, ProcessingError, Processor, ProcessorVersion, StepResult, TaskIdentity}
import munit.CatsEffectSuite

final class LiveWorkerBatchSpec extends CatsEffectSuite:
  test("a burst is persisted together and acknowledged only after ordered publication"):
    val task = TaskIdentity("machine", "readings", "test")
    val version = ProcessorVersion("test", "test", "test")
    val start = Checkpoint[Int, Int](task, version, 0L, None, 0, Vector.empty)
    val processor = new Processor[Unit, Int, Int, Int]:
      def step(config: Unit, state: Int, event: Int): Either[ProcessingError, StepResult[Int, Int]] =
        val next = state + event
        Right(StepResult(next, Vector(next)))
    for
      trace <- Ref.of[IO, Vector[String]](Vector.empty)
      binding <- WorkerStores.local(start)(saved =>
        trace.update(_ :+ s"save:${saved.state}:${saved.pendingOutputs.size}"))
      worker = LiveWorker(processor, (), version, binding, value => trace.update(_ :+ s"publish:$value"))
      reading = (value: Int) => value -> trace.update(_ :+ s"ack:$value")
      _ <- worker.run(_ => Stream.emits(List(1, 2, 3).map(reading)), Stream.empty,
        LiveWorker.Replay(_ => false, _ => IO.never), LiveWorker.Watchdog(_ => None, _ != _, _.toInt),
        scheduleOnStart = false, batchSize = 32)
      history <- trace.get
      saved <- binding.store.load(task, binding.ownership)
    yield
      assertEquals(history.headOption, Some("save:6:3"))
      assertEquals(history.filter(_.startsWith("publish:")), Vector("publish:1", "publish:3", "publish:6"))
      assertEquals(history.takeRight(3), Vector("ack:1", "ack:2", "ack:3"))
      assertEquals(saved.state, 6)
      assertEquals(saved.position, Some(1L))
