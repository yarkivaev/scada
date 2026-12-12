package scada.processing.infra.stomp

import cats.effect.{IO, Resource}
import fs2.Stream
import io.yarkivaev.temporal.Observation
import scada.processing.infra.config.{AliasMapping, RabbitMqConfig}
import scada.processing.infra.ClassifierObservation

/**
 * Durable AMQP classify queue for one machine. MQTT slash aliases match
 * dotted routing keys. First-wins identity is the published eventId.
 *
 * {{{
 * ClassifyQueue(config, "scada.classify.machine-2", aliases).subscribeDurable
 * }}}
 */
final class ClassifyQueue(open: Resource[IO, StompLink], queue: String, aliases: List[AliasMapping]):
  def this(config: RabbitMqConfig, queue: String, aliases: List[AliasMapping]) =
    this(StompConnection.open(config.address.host, config.address.port, config.vhost, config.credentials.login, config.credentials.passcode).map(connection => connection: StompLink), queue, aliases)
  def subscribeDurable: Stream[IO, (Observation, IO[Unit])] = StompQueue(open, queue, decode).subscribeDurable
  def subscribeDurable(prefetch: Int): Stream[IO, (Observation, IO[Unit])] =
    StompQueue(open, queue, decode).subscribeDurable(prefetch)
  private[stomp] def decode(frame: StompFrame): Option[Observation] =
    routed(frame.headers).flatMap(route => ClassifierObservation.decode(route, frame.body, aliases))
  private def routed(headers: Map[String, String]): Option[String] =
    val prefix = "/exchange/"
    val dest = headers.get("destination").getOrElse("")
    val slash = dest.indexOf('/', prefix.length)
    headers.get("scada-route").orElse(headers.get("routing-key")).orElse(headers.get("x-routing-key")).orElse(Option.when(dest.startsWith(prefix) && slash >= 0)(dest.substring(slash + 1)).filter(_.nonEmpty))
