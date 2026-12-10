package scada.processing.runtime

import scada.processing.infra.checkpoint.EdgeCheckpointConfig
import scada.processing.infra.config.AppConfig

private[runtime] object SupervisorCheckpointOptions:
  def forBroker(config: AppConfig, env: collection.Map[String, String]): Option[EdgeCheckpointConfig] =
    StreamProcessorCheckpointOptions.forBroker(config, env)
