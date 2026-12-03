package scada.processing.infra.stomp

import cats.effect.{IO, Ref, Resource}
import cats.effect.std.Semaphore
import scala.concurrent.duration.*

/** Holds one publisher connection and releases failed sessions before retrying. */
final class DurableStomp private (
    ensure: IO[StompSender], reset: IO[Unit], attempts: Int
) extends StompSender:
  def this(open: IO[StompSender], attempts: Int, slot: Ref[IO, Option[StompSender]]) =
    this(slot.get.flatMap(_.fold(open.flatTap(sender => slot.set(Some(sender))))(IO.pure)),
      slot.getAndSet(None).flatMap:
        case Some(connection: StompConnection) => connection.close.attempt.void
        case _ => IO.unit,
      attempts)

  def send(frame: StompFrame): IO[Unit] = sendAll(Vector(frame))

  override def sendAll(frames: Vector[StompFrame]): IO[Unit] =
    def retry(left: Int): IO[Unit] =
      ensure.flatMap(_.sendAll(frames)).onCancel(reset).handleErrorWith: failure =>
        reset *> (if left <= 1 then IO.raiseError(failure) else IO.sleep(100.millis) *> retry(left - 1))
    retry(attempts)

object DurableStomp:
  def open(connection: Resource[IO, StompSender], attempts: Int): Resource[IO, StompSender] =
    for
      lock <- Resource.eval(Semaphore[IO](1))
      slot <- Resource.make(Ref.of[IO, Option[(StompSender, IO[Unit])]](None))(
        _.get.flatMap(_.fold(IO.unit)(_._2)))
    yield
      val reset = slot.getAndSet(None).flatMap(_.fold(IO.unit)(_._2.attempt.void))
      val ensure = IO.uncancelable: poll =>
        slot.get.flatMap:
          case Some((sender, _)) => IO.pure(sender)
          case None => poll(connection.allocated).flatMap(session => slot.set(Some(session)).as(session._1))
      val durable = new DurableStomp(ensure, reset, attempts)
      new StompSender:
        def send(frame: StompFrame): IO[Unit] = sendAll(Vector(frame))
        override def sendAll(frames: Vector[StompFrame]): IO[Unit] = lock.permit.use(_ => durable.sendAll(frames))
