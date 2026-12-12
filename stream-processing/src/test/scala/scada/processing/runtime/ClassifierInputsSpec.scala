package scada.processing.runtime

import cats.effect.{IO, Resource}
import java.nio.file.Files
import munit.CatsEffectSuite
import scada.processing.infra.config.ConfigLoad

final class ClassifierInputsSpec extends CatsEffectSuite:
  private val base = """
    mqtt { host = "fixture"; port = 1883; client-id = "test" }
    rabbitmq {
      address { host = "local-output"; port = 61613 }
      vhost = "/"
      credentials { login = "fixture"; passcode = "fixture" }
      destinations { user-decisions = "fixture" }
    }
    routing { aliases = {} }
    machines = [{ id = "fixture", segments = [], window = 15 }]
  """.replace(';', '\n')

  private def line(host: String, queue: String) = s"""
    { machine = "fixture", address { host = "$host", port = 61614 },
      vhost = "/", queue = "$queue", credentials { login = "fixture", passcode = "fixture" } }
  """

  private def load(suffix: String) =
    Resource.make(IO.blocking(Files.createTempFile("classifier-inputs", ".conf")))(
      file => IO.blocking(Files.deleteIfExists(file)).void
    ).use: file =>
      IO.blocking(Files.writeString(file, base + suffix)) *>
        ConfigLoad(env = Map("CLASSIFY_GROUP" -> "fixture")).load(file.toString)

  test("loads queues from two brokers independently of the timeline publisher"):
    load(s"classifier-inputs = [${line("collector-a", "work.a")}, ${line("collector-b", "work.b")}]").map: config =>
      assertEquals(config.classifierInputs.map(_.address.host), List("collector-a", "collector-b"))
      assertEquals(config.classifierInputs.map(_.queue), List("work.a", "work.b"))
      assert(config.classifierInputs.forall(_.tls))
      assertEquals(config.connectivity.rabbitmq.address.host, "local-output")

  test("rejects duplicated durable queue assignments"):
    val same = line("collector-a", "work.a")
    load(s"classifier-inputs = [$same, $same]").attempt.map: result =>
      assert(result.isLeft)

  test("preserves existing configuration without direct input assignments"):
    load("").map(config => assertEquals(config.classifierInputs, Nil))
