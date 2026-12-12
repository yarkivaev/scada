package scada.processing.infra

import io.circe.parser.parse
import io.yarkivaev.temporal.Observation
import scada.processing.infra.config.AliasMapping

private[processing] object ClassifierObservation:
  def decode(route: String, body: String, aliases: List[AliasMapping], transportId: Option[String] = None): Option[Observation] =
    for
      alias <- aliases.find(item => dotted(item.topic) == dotted(route))
      json <- parse(body).toOption
      ts <- json.hcursor.get[Double]("ts").toOption.filter(n => n.isFinite && n >= 0)
      value <- json.hcursor.get[Double]("value").toOption.filter(_.isFinite)
    yield
      val time = if ts > 1e10 then ts.toLong else (ts * 1000).toLong
      val event = json.hcursor.get[String]("eventId").toOption.filter(_.nonEmpty)
        .orElse(transportId.filter(_.nonEmpty)).getOrElse(s"${alias.metric}:$time:$value")
      Observation(event, alias.metric, time, value)

  private def dotted(route: String): String = route.replace('/', '.')
