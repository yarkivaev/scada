package scada.processing.infra.rabbitmq

import cats.effect.{Deferred, IO, Resource}
import cats.effect.std.{Dispatcher, Queue}
import cats.syntax.all.*
import com.rabbitmq.client.{CancelCallback, Channel, Connection, ConnectionFactory, DeliverCallback, Delivery}
import fs2.Stream
import io.yarkivaev.temporal.Observation
import java.nio.charset.StandardCharsets
import javax.net.ssl.SSLContext
import scala.concurrent.duration.*
import scada.processing.infra.ClassifierObservation
import scada.processing.infra.config.{AliasMapping, ClassifierInput}

private[processing] object AmqpClassifierInput:
  private def open(input: ClassifierInput): Resource[IO, Connection] =
    Resource.make(IO.blocking {
      val factory = new ConnectionFactory()
      factory.setHost(input.host)
      factory.setPort(input.port)
      factory.setVirtualHost(input.vhost)
      factory.setUsername(input.login)
      factory.setPassword(input.passcode)
      factory.setAutomaticRecoveryEnabled(false)
      if input.tls then
        factory.useSslProtocol(SSLContext.getDefault)
        factory.enableHostnameVerification()
      factory.newConnection()
    })(connection => IO.blocking(connection.abort()).attempt.void)

  private def next(channel: Channel, delivery: Delivery, aliases: List[AliasMapping]): Stream[IO, (Observation, IO[Unit])] =
    val headers = Option(delivery.getProperties.getHeaders)
    val route = headers.flatMap(values => Option(values.get("scada-route"))).fold(delivery.getEnvelope.getRoutingKey)(_.toString)
    val tag = delivery.getEnvelope.getDeliveryTag
    val body = new String(delivery.getBody, StandardCharsets.UTF_8)
    ClassifierObservation.decode(route, body, aliases, Option(delivery.getProperties.getMessageId)) match
      case Some(point) => Stream.emit(point -> IO.blocking(channel.basicAck(tag, false)))
      case None => Stream.exec(IO.blocking(channel.basicReject(tag, false)))

  /** Deliver only observations and an ACK bound to the broker channel that delivered each one. */
  def stream(input: ClassifierInput, aliases: List[AliasMapping], prefetch: Int): Stream[IO, (Observation, IO[Unit])] =
    val session = for
      dispatcher <- Dispatcher.sequential[IO]
      pending <- Resource.eval(Queue.bounded[IO, Delivery](prefetch))
      failed <- Resource.eval(Deferred[IO, Throwable])
      connection <- open(input)
      channel <- Resource.make(IO.blocking(connection.createChannel()))(value => IO.blocking(value.abort()).attempt.void)
      _ <- Resource.eval(IO.blocking {
        val deliver: DeliverCallback = (_, message) => dispatcher.unsafeRunAndForget(pending.offer(message))
        val cancelled: CancelCallback = _ =>
          dispatcher.unsafeRunAndForget(failed.complete(IllegalStateException("AMQP classifier input was cancelled")).void)
        channel.addShutdownListener(error => dispatcher.unsafeRunAndForget(failed.complete(error).void))
        channel.basicQos(prefetch)
        channel.basicConsume(input.queue, false, deliver, cancelled)
      })
    yield (channel, pending, failed)

    Stream.resource(session).flatMap { state =>
      val (channel, pending, failed) = state
      val receive = IO.race(failed.get, pending.take).flatMap:
        case Left(error) => IO.raiseError[Delivery](error)
        case Right(delivery) => IO.pure(delivery)
      Stream.repeatEval(receive).flatMap(delivery => next(channel, delivery, aliases))
    }.handleErrorWith(_ => Stream.sleep_[IO](1.second)).repeat
