package scada.processing.runtime

import cats.effect.{ExitCode, IO, IOApp}

/** Entry point for the configured runtime profile or the built-in rules-based worker. */
object ProcessingApp extends IOApp:
  def run(args: List[String]): IO[ExitCode] =
    IO.delay(RuntimeProfile.load(sys.env.get("SCADA_RUNTIME_PROFILE"), getClass.getClassLoader))
      .flatMap(profile => ProcessingApplication(profile).run(args))
