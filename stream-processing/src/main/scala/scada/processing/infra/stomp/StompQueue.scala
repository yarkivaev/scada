package scada.processing.infra.stomp

import cats.effect.{IO, Ref, Resource}
import fs2.Stream
import java.util.concurrent.TimeoutException
import scala.concurrent.duration.*
/** Pre-bound queue with individual acknowledgements and a bounded broker prefetch. */
final class StompQueue[A](open: Resource[IO,StompLink], queue: String, decode: StompFrame => Option[A], idle: FiniteDuration = 30.seconds):
  def subscribe: Stream[IO,A] = receive((value, ack) => Stream.exec(ack) ++ Stream.emit(value))

  def subscribeDurable: Stream[IO,(A,IO[Unit])] = receive((value, ack) => Stream.emit((value, ack)))

  def subscribeDurable(prefetch: Int): Stream[IO,(A,IO[Unit])] =
    receive((value, ack) => Stream.emit((value, ack)), prefetch)

  private def receive[B](message: (A,IO[Unit]) => Stream[IO,B], prefetch: Int = 1): Stream[IO,B] =
    Stream.resource(open).flatMap: connection =>
      Stream.eval(Ref.of[IO, Int](0)).flatMap: pending =>
        val subscription = StompFrame("SUBSCRIBE",Map("destination"->s"/amq/queue/$queue","id"->"supervisor-input","ack"->"client-individual","prefetch-count"->prefetch.toString),"")
        def idleWhenDrained: IO[Nothing] =
          IO.sleep(idle) *> pending.get.flatMap: outstanding =>
            if outstanding == 0 then IO.raiseError(TimeoutException("stomp idle"))
            else idleWhenDrained
        def nextMessage: IO[Option[StompFrame]] =
          connection.receive.flatMap:
            case Some(frame) if frame.command != "MESSAGE" && frame.command != "ERROR" => nextMessage
            case frame => IO.pure(frame)
        val receive = IO.race(nextMessage, idleWhenDrained).map(_.merge)
        Stream.eval(connection.send(subscription)) >>
          Stream.repeatEval(receive).unNoneTerminate.flatMap: frame =>
            if frame.command == "ERROR" then Stream.raiseError[IO](IllegalStateException(frame.body))
            else
              val id = frame.headers.getOrElse("ack",throw IllegalArgumentException("Missing STOMP ack id"))
              decode(frame) match
                case Some(value) =>
                  val ack = connection.send(StompFrame("ACK",Map("id"->id),"")) *> pending.update(_ - 1)
                  Stream.exec(pending.update(_ + 1)) ++ message(value, ack)
                case None => Stream.exec(connection.send(StompFrame("NACK",Map("id"->id,"requeue"->"false"),"")))
    .handleErrorWith:
      case _: TimeoutException => Stream.sleep_[IO](10.millis)
      case _ => Stream.sleep_[IO](1.second)
    .repeat
