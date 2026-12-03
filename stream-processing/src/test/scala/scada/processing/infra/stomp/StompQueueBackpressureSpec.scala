package scada.processing.infra.stomp

import cats.effect.{IO, Ref, Resource}
import fs2.Stream
import munit.CatsEffectSuite

import java.net.SocketException
import scala.concurrent.duration.*

final class StompQueueBackpressureSpec extends CatsEffectSuite:
  test("broker backpressure must not disconnect a durable batch before its ACKs"):
    for
      ended <- Ref.of[IO, Boolean](false)
      sent <- Ref.of[IO, Vector[String]](Vector.empty)
      frames <- Ref.of[IO, Int](0)
      current = new StompLink:
        def send(frame: StompFrame): IO[Unit] =
          ended.get.flatMap(closed => IO.raiseWhen(closed)(SocketException("Socket closed"))) *>
            IO.whenA(frame.command == "ACK")(sent.update(_ :+ frame.headers("id")))
        def receive: IO[Option[StompFrame]] =
          frames.getAndUpdate(_ + 1).flatMap:
            case n if n < 2 => IO.pure(Some(StompFrame("MESSAGE", Map("ack" -> n.toString), n.toString)))
            case _ => IO.never
      open = Resource.make(IO.pure(current))(_ => ended.set(true))
      queue = StompQueue(open, "batch-test", frame => Some(frame.body), idle = 40.millis)
      _ <- queue.subscribeDurable(2)
        .groupWithin(2, 10.seconds)
        .evalMap(batch => IO.sleep(250.millis) *> Stream.chunk(batch).evalMap(_._2).compile.drain)
        .take(1).compile.drain.timeout(3.seconds)
      acked <- sent.get
    yield assertEquals(acked, Vector("0", "1"))

  test("control frames do not keep a drained connection open"):
    for
      connections <- Ref.of[IO, Int](0)
      idle = new StompLink:
        def send(frame: StompFrame): IO[Unit] = IO.unit
        def receive: IO[Option[StompFrame]] =
          IO.sleep(5.millis).as(Some(StompFrame("HEARTBEAT", Map.empty, "")))
      open = Resource.eval(connections.update(_ + 1).as(idle))
      _ <- StompQueue(open, "idle-test", frame => Some(frame.body), idle = 40.millis)
        .subscribeDurable(2).interruptAfter(300.millis).compile.drain
      count <- connections.get
    yield assert(count > 1)
