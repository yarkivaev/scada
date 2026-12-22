package scada.processing.infra.rabbitmq

import cats.effect.{Deferred, IO, Resource}
import cats.effect.std.{Dispatcher, Queue}
import com.rabbitmq.client.{CancelCallback, Channel, Connection, ConnectionFactory, DeliverCallback, Delivery}
import fs2.Stream
import io.yarkivaev.temporal.Observation
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.HexFormat
import io.circe.Json
import io.circe.parser.parse
import javax.net.ssl.SSLContext
import scala.concurrent.duration.*
import scada.processing.infra.{ClassifierObservation, ClassifierStreamAnchor, ClassifierStreamRecord, StreamDecision}
import scada.processing.infra.checkpoint.StreamRecoverySource
import scada.processing.infra.config.{AliasMapping, ClassifierInput, ClassifierStream}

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

  private def observation(delivery: Delivery, aliases: List[AliasMapping], body: String, eventId: Option[String]): Option[Observation] =
    val headers = Option(delivery.getProperties.getHeaders)
    val route = headers.flatMap(values => Option(values.get("scada-route"))).fold(delivery.getEnvelope.getRoutingKey)(_.toString)
    ClassifierObservation.decode(route, body, aliases, eventId)

  private def ack(channel: Channel, delivery: Delivery): IO[Unit] =
    IO.blocking(channel.basicAck(delivery.getEnvelope.getDeliveryTag, false))

  private def text(delivery: Delivery): String = new String(delivery.getBody, StandardCharsets.UTF_8)

  private def header(delivery: Delivery, name: String): Option[String] =
    Option(delivery.getProperties.getHeaders).flatMap(values => Option(values.get(name))).map(_.toString)

  /** Deliver only observations and an ACK bound to the broker channel that delivered each one. */
  def stream(input: ClassifierInput, aliases: List[AliasMapping], prefetch: Int): Stream[IO, (Observation, IO[Unit])] =
    deliveries(input, prefetch, None).flatMap { (channel, delivery) =>
      observation(delivery, aliases, text(delivery), Option(delivery.getProperties.getMessageId)) match
        case Some(point) => Stream.emit(point -> ack(channel, delivery))
        case None => Stream.exec(IO.blocking(channel.basicReject(delivery.getEnvelope.getDeliveryTag, false)))
    }.handleErrorWith(_ => Stream.sleep_[IO](1.second)).repeat

  private def deliveries(input: ClassifierInput, prefetch: Int, offset: Option[Object]): Stream[IO, (Channel, Delivery)] =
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
        offset match
          case Some(value) => channel.basicConsume(input.queue, false, java.util.Map.of("x-stream-offset", value), deliver, cancelled)
          case None => channel.basicConsume(input.queue, false, deliver, cancelled)
      })
    yield (channel, pending, failed)

    Stream.resource(session).flatMap { state =>
      val (channel, pending, failed) = state
      val receive = IO.race(failed.get, pending.take).flatMap:
        case Left(error) => IO.raiseError[Delivery](error)
        case Right(delivery) => IO.pure(delivery)
      Stream.repeatEval(receive).map(channel -> _)
    }

  private def originalRoute(delivery: Delivery): String =
    header(delivery, "x-routing-key").getOrElse(delivery.getEnvelope.getRoutingKey)

  private def directEventId(delivery: Delivery, descriptor: ClassifierStream): String =
    val body = parse(text(delivery)).toOption.map(_.hcursor)
    val property = Option(delivery.getProperties.getMessageId).map(Json.fromString)
    val existing = body.flatMap(cursor => cursor.downField("event_id").focus.filterNot(_.isNull)
      .orElse(cursor.downField("eventId").focus.filterNot(_.isNull)))
      .orElse(property).flatMap(_.asString).filter(id => id.nonEmpty && id.length <= 256)
    val kind = if descriptor.decisionDestination.nonEmpty then "kiosk" else "telemetry"
    val fields = existing.fold(Vector(kind, descriptor.sourceId, originalRoute(delivery)))(id => Vector(kind, id))
    val digest = MessageDigest.getInstance("SHA-256")
    digest.update(Json.arr(fields.map(Json.fromString)*).noSpaces.getBytes(StandardCharsets.UTF_8))
    if existing.isEmpty then digest.update(delivery.getBody)
    "v1:" + HexFormat.of().formatHex(digest.digest())

  private def position(delivery: Delivery, descriptor: ClassifierStream): (Long, ClassifierStreamAnchor) =
    val offset = Option(delivery.getProperties.getHeaders).flatMap(headers => Option(headers.get("x-stream-offset"))) match
      case Some(value: java.lang.Long) if value >= 0L => value.longValue()
      case _ => throw IllegalStateException("Expected broker offset on an unfiltered RabbitMQ Stream")
    val eventId = if descriptor.bindingInput && header(delivery, "x-journal-event-id").isEmpty then
      directEventId(delivery, descriptor)
    else Option(delivery.getProperties.getMessageId).filter(_.nonEmpty)
      .getOrElse(throw IllegalStateException("Missing AMQP message ID on a RabbitMQ Stream"))
    offset -> ClassifierStreamAnchor(descriptor.incarnation, offset.toString, eventId)

  private def record(input: ClassifierInput, descriptor: ClassifierStream, aliases: List[AliasMapping],
      delivery: Delivery, eventId: String): Option[Either[StreamDecision, Observation]] =
    val body = text(delivery)
    val journal = header(delivery, "x-journal-event-id")
    val direct = descriptor.bindingInput && journal.isEmpty
    require(journal.forall(_ == eventId), "Journal event ID differs from the AMQP message ID")
    descriptor.decisionDestination match
      case Some(destination) =>
        val parsed = parse(body)
        val matching = parsed.toOption.filter(_.hcursor.get[String]("machine").contains(input.machine.raw))
        if direct && matching.isEmpty then None
        else
          val decision = parsed.fold(error => throw error, identity)
          val cursor = decision.hcursor
          val legacy = (journal.nonEmpty || direct) && cursor.get[String]("event_id").exists(_.matches("[A-Za-z0-9_-]{1,120}"))
          val modern = cursor.get[String]("eventId").exists(value => if direct then value.nonEmpty else value == eventId)
          require((legacy || modern) && matching.nonEmpty, "Invalid operator decision stream delivery")
          Some(Left(StreamDecision(destination, decision, Option.when(legacy)(true))))
      case None =>
        val point = journal match
          case Some(_) =>
            header(delivery, "x-journal-routing-key")
              .flatMap(ClassifierObservation.decode(_, body, aliases, Some(eventId))).map(_.copy(eventId = eventId))
          case None if direct =>
            val route = header(delivery, "scada-route").getOrElse(originalRoute(delivery))
            ClassifierObservation.decode(route, body, aliases, Some(eventId)).map(_.copy(eventId = eventId))
          case None => observation(delivery, aliases, body, Some(eventId)).filter(_.eventId == eventId)
        val decoded = point.getOrElse(throw IllegalStateException("Invalid observation stream delivery"))
        Some(Right(decoded))

  /** A Stream is replayed from its last applied event, inclusive, so retention/recreation cannot silently skip data. */
  def replay(input: ClassifierInput, descriptor: ClassifierStream, aliases: List[AliasMapping],
      prefetch: Int, after: Option[ClassifierStreamAnchor]): Stream[IO, ClassifierStreamRecord] =
    Stream.eval(IO {
      require(after.forall(_.incarnation == descriptor.incarnation), "RabbitMQ Stream incarnation changed")
      val start: Object = after.fold[Object]("first")(anchor => java.lang.Long.valueOf(anchor.offset))
      start
    }).flatMap { start =>
      // Allocate the order guard for each subscription, including restarts.
      Stream.eval(cats.effect.Ref.of[IO, Option[Long]](None)).flatMap { previous =>
        deliveries(input, prefetch, Some(start)).evalMapFilter { (channel, delivery) =>
          IO(position(delivery, descriptor)).flatMap { (offset, anchor) =>
            previous.getAndSet(Some(offset)).flatMap {
              case None if after.exists(_ != anchor) || after.isEmpty && offset != 0L =>
                IO.raiseError(IllegalStateException("The saved RabbitMQ Stream anchor is unavailable"))
              case None if after.nonEmpty => ack(channel, delivery).as(Option.empty[ClassifierStreamRecord])
              case Some(last) if offset <= last => IO.raiseError(IllegalStateException("RabbitMQ Stream offsets are not ordered"))
              case _ => IO(Some(ClassifierStreamRecord(descriptor.sourceId, anchor,
                record(input, descriptor, aliases, delivery, anchor.eventId), ack(channel, delivery))))
            }
          }
        }
      }
    }

  /** Rebuild classifier input from the inclusive, already committed recovery range. */
  def warmup(input: ClassifierInput, descriptor: ClassifierStream, aliases: List[AliasMapping], prefetch: Int,
      saved: StreamRecoverySource, maxRows: Int): IO[Vector[Observation]] =
    IO.defer {
      require(descriptor.sourceId == saved.sourceId && descriptor.incarnation == saved.incarnation,
        "Stream warmup belongs to a different source assignment")
      require(maxRows > 0 && maxRows < Int.MaxValue, "Invalid Stream warmup capacity")
      if saved.start == saved.next then IO.pure(Vector.empty)
      else
        val first = saved.start.bigInteger.longValueExact()
        val end = saved.resume.getOrElse(throw IllegalStateException("Missing terminal Stream replay anchor"))
        val last = end.offset.toLong
        val seek: Object = if first == 0 then "first" else java.lang.Long.valueOf(first)
        cats.effect.Ref.of[IO, Option[Long]](None).flatMap: previous =>
          deliveries(input, prefetch, Some(seek))
            .evalMap { (channel, delivery) =>
              IO(position(delivery, descriptor)).flatMap { (offset, anchor) =>
                previous.getAndSet(Some(offset)).flatMap: seen =>
                  val validOrder = seen.fold(offset == first && saved.replayAnchor.forall(_ == anchor))(_ < offset)
                  IO.raiseUnless(validOrder && offset <= last && (offset != last || anchor == end))(
                    IllegalStateException("The saved RabbitMQ Stream warmup is unavailable")
                  ) *> IO(record(input, descriptor, aliases, delivery, anchor.eventId))
                    .flatTap(_ => ack(channel, delivery)).map(payload => offset -> payload.flatMap(_.toOption))
              }
            }
            .takeThrough(_._1 < last)
            .take(maxRows.toLong + 1)
            .compile.toVector.timeout(60.seconds).flatMap: rows =>
              IO.raiseUnless(rows.size <= maxRows && rows.lastOption.exists(_._1 == last))(
                IllegalStateException("The saved RabbitMQ Stream warmup exceeds its budget or is incomplete")
              ).as(rows.flatMap(_._2))
    }
