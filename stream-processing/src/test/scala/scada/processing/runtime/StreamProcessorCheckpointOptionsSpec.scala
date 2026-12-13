package scada.processing.runtime

import cats.effect.{IO, Resource}
import java.nio.file.Files
import munit.CatsEffectSuite

final class StreamProcessorCheckpointOptionsSpec extends CatsEffectSuite:
  private val machine = Map("CLASSIFY_GROUP" -> "icht2")
  private val destination = "/amq/queue/icht2-processor"
  private val legacyDestination = "SUPERVISOR_SEGMENT_COMMAND_DESTINATION"
  private val canonicalDestination = "SCADA_STREAM_PROCESSOR_COMMAND_DESTINATION"
  private val legacyPrefix = "SCADA_BROKER_CHECKPOINT_"
  private val canonicalPrefix = "SCADA_STREAM_PROCESSOR_CHECKPOINT_"
  private val settings = Map("URL" -> "http://checkpoint.example:3090", "TOKEN" -> "fixture-token",
    "TARGET" -> "icht2/worker", "GENERATION" -> "8")

  private def variables(prefix: String): Map[String, String] =
    settings.map { case (key, value) => (prefix + key) -> value }

  private val config = """
    |mqtt { host = "localhost", port = 1883, client-id = "processor-test" }
    |rabbitmq {
    |  address { host = "localhost", port = 61613 }
    |  vhost = "/"
    |  credentials { login = "fixture", passcode = "secret" }
    |  destinations { user-decisions = "/amq/queue/fixture-decisions" }
    |}
    |routing { aliases { icht2 = [] } }
    |machines = [ { id = "icht2", window = 10, segments = [] } ]
    |""".stripMargin

  private def configure(env: Map[String, String]) =
    Resource.make(IO.blocking(Files.createTempFile("processor-options", ".conf")))(
      path => IO.blocking(Files.deleteIfExists(path)).void
    ).use: path =>
      IO.blocking(Files.writeString(path, config)) *>
        new ProcessingApplication(RuntimeProfile.default).configure(path.toString, machine ++ env)

  test("canonical and legacy names start the same broker destination and checkpoint target"):
    val old = variables(legacyPrefix) + (legacyDestination -> destination)
    val next = variables(canonicalPrefix) + (canonicalDestination -> destination)
    for
      legacy <- configure(old)
      canonical <- configure(next)
      dual <- configure(old ++ next)
    yield
      assertEquals(canonical._1.brokerSegmentDestination, Some(destination))
      assertEquals(legacy._1.brokerSegmentDestination, canonical._1.brokerSegmentDestination)
      val expected = (settings("URL"), settings("TOKEN"), settings("TARGET"), 8L)
      List(legacy, canonical, dual).foreach { case (_, checkpoint) =>
        val value = checkpoint.get
        assertEquals((value.url, value.token, value.targetId, value.generation), expected)
      }

  test("nonconflicting names can be migrated one at a time"):
    val inputs = variables(legacyPrefix).removed(legacyPrefix + "TARGET") ++ Map(
      canonicalPrefix + "TARGET" -> settings("TARGET"), canonicalDestination -> destination)
    configure(inputs).map { case (_, checkpoint) => assertEquals(checkpoint.map(_.targetId), Some(settings("TARGET"))) }

  test("conflicting destination aliases stop startup"):
    configure(Map(canonicalDestination -> destination, legacyDestination -> "/amq/queue/other")).attempt.map: result =>
      val error = result.swap.toOption.get
      assert(error.getMessage.contains(canonicalDestination))
      assert(error.getMessage.contains(legacyDestination))

  test("conflicting checkpoint credentials stop startup without exposing values"):
    val inputs = variables(canonicalPrefix) ++ Map(legacyPrefix + "TOKEN" -> "conflicting-secret", canonicalDestination -> destination)
    configure(inputs).attempt.map: result =>
      val error = result.swap.toOption.get
      assert(error.getMessage.contains(canonicalPrefix + "TOKEN"))
      assert(error.getMessage.contains(legacyPrefix + "TOKEN"))
      assert(!error.getMessage.contains("conflicting-secret"))
      assert(!error.getMessage.contains(settings("TOKEN")))

  test("partial checkpoint setup and an explicitly empty canonical destination fail closed"):
    val incomplete = Map(canonicalPrefix + "URL" -> settings("URL"), canonicalDestination -> destination)
    for
      partial <- configure(incomplete).attempt
      empty <- configure(Map(canonicalDestination -> "")).attempt
      unspecified <- configure(Map(legacyDestination -> ""))
    yield
      assert(partial.isLeft)
      assert(empty.isLeft)
      assertEquals(unspecified._1.brokerSegmentDestination, None)
      assertEquals(unspecified._2, None)
