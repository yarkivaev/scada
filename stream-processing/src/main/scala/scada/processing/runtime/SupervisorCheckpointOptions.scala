package scada.processing.runtime

import java.util.UUID
import scada.processing.core.casting
import scada.processing.infra.checkpoint.EdgeCheckpointConfig
import scada.processing.infra.config.AppConfig

private[runtime] object SupervisorCheckpointOptions:
  private val prefix = "SCADA_BROKER_CHECKPOINT_"
  private val keys = Vector("URL", "TOKEN", "TARGET", "GENERATION")

  def forBroker(config: AppConfig, env: collection.Map[String, String]): Option[EdgeCheckpointConfig] =
    Option.when(keys.exists(key => env.contains(prefix + key))):
      def required(key: String): String =
        env.get(prefix + key).filter(_.nonEmpty).getOrElse(throw IllegalArgumentException(s"Missing $prefix$key"))
      require(config.brokerSegmentDestination.isDefined && config.machines.size == 1 && config.machines.forall(_.casting.isEmpty),
        "The edge checkpoint requires one assigned furnace in broker mode")
      require(config.leaseUrl.isEmpty, "The edge checkpoint cannot use a PostgreSQL classifier lease")
      val generation = required("GENERATION").toLongOption.filter(_ > 0)
        .getOrElse(throw IllegalArgumentException("The assigned checkpoint generation must be positive"))
      EdgeCheckpointConfig(required("URL"), required("TOKEN"), required("TARGET"), generation, UUID.randomUUID().toString)
