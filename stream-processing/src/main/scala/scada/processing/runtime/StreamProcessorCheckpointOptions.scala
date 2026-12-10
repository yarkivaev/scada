package scada.processing.runtime

import java.util.UUID
import scada.processing.infra.checkpoint.EdgeCheckpointConfig
import scada.processing.infra.config.{AppConfig, StreamProcessorEnvironment}

private[runtime] object StreamProcessorCheckpointOptions:
  private val prefix = "SCADA_STREAM_PROCESSOR_CHECKPOINT_"
  private val legacyPrefix = "SCADA_BROKER_CHECKPOINT_"
  private val keys = Vector("URL", "TOKEN", "TARGET", "GENERATION")

  def forBroker(config: AppConfig, env: collection.Map[String, String]): Option[EdgeCheckpointConfig] =
    val configured = keys.flatMap { key =>
      StreamProcessorEnvironment.setting(env, prefix + key, legacyPrefix + key).map(key -> _)
    }.toMap
    Option.when(configured.nonEmpty):
      def required(key: String): String =
        configured.get(key).filter(_.nonEmpty)
          .getOrElse(throw IllegalArgumentException(s"Missing $prefix$key (or $legacyPrefix$key)"))
      require(config.streamProcessorCommandDestination.isDefined && config.machines.size == 1 && config.machines.forall(_.mode.isEmpty),
        "The edge checkpoint requires one assigned furnace in broker mode")
      require(config.leaseUrl.isEmpty, "The edge checkpoint cannot use a PostgreSQL classifier lease")
      val generation = required("GENERATION").toLongOption.filter(_ > 0)
        .getOrElse(throw IllegalArgumentException("The assigned checkpoint generation must be positive"))
      EdgeCheckpointConfig(required("URL"), required("TOKEN"), required("TARGET"), generation, UUID.randomUUID().toString)
