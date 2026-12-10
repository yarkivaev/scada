package scada.processing.infra.config

/** Shared names for a broker processor, with compatibility for existing Supervisor deployments. */
private[processing] object StreamProcessorEnvironment:
  private val command = "SCADA_STREAM_PROCESSOR_COMMAND_DESTINATION"
  private val legacyCommand = "SUPERVISOR_SEGMENT_COMMAND_DESTINATION"

  def setting(env: collection.Map[String, String], name: String, legacy: String): Option[String] =
    val current = env.get(name)
    val previous = env.get(legacy)
    require(!current.exists(value => previous.exists(_ != value)), s"Conflicting settings $name and $legacy")
    current.orElse(previous)

  def commandDestination(env: collection.Map[String, String]): Option[String] =
    val configured = setting(env, command, legacyCommand)
    require(!env.contains(command) || configured.exists(_.trim.nonEmpty), s"$command must be nonempty")
    configured.filter(_.nonEmpty)
