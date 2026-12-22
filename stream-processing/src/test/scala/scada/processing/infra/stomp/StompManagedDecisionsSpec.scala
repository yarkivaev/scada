package scada.processing.infra.stomp

import cats.effect.{IO, Ref, Resource}
import munit.CatsEffectSuite

final class StompManagedDecisionsSpec extends CatsEffectSuite:
  private val decision = StompFrame("MESSAGE", Map("ack" -> "event-1"), """{"machine":"fixture","start":1700000000,"tags":[]}""")

  test("a managed decision is acknowledged only after the handler succeeds"):
    for
      sent <- Ref.of[IO, Vector[StompFrame]](Vector.empty)
      connection = new StompLink:
        def send(frame: StompFrame): IO[Unit] = sent.update(_ :+ frame)
        def receive: IO[Option[StompFrame]] = IO.pure(Some(decision))
      source = StompDecisions(Resource.pure[IO, StompLink](connection), "/amq/queue/fixture.decisions")
      _ <- source.consume(_ => sent.get.map(frames => assertEquals(frames.map(_.command), Vector("SUBSCRIBE"))))
        .take(1).compile.drain
      frames <- sent.get
    yield
      assertEquals(frames.map(_.command), Vector("SUBSCRIBE", "ACK"))
      assertEquals(frames.head.headers("destination"), "/amq/queue/fixture.decisions")
      assertEquals(frames.last.headers("id"), "event-1")

  test("a managed decision with a failed handler stays unacknowledged"):
    for
      sent <- Ref.of[IO, Vector[String]](Vector.empty)
      connection = new StompLink:
        def send(frame: StompFrame): IO[Unit] = sent.update(_ :+ frame.command)
        def receive: IO[Option[StompFrame]] = IO.pure(Some(decision))
      source = StompDecisions(Resource.pure[IO, StompLink](connection), "/amq/queue/fixture.decisions")
      result <- source.consume(_ => IO.raiseError(new IllegalStateException("write failed"))).take(1).compile.drain.attempt
      commands <- sent.get
    yield
      assert(result.isLeft)
      assertEquals(commands, Vector("SUBSCRIBE"))
