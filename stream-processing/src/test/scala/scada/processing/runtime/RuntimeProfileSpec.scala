package scada.processing.runtime

import munit.FunSuite

final class WorkshopRuntimeProfile extends RuntimeProfile:
  override def historyProtocols: Vector[String] = Vector("workshop-history-v1")

final class RuntimeProfileSpec extends FunSuite:
  private val loader = getClass.getClassLoader

  test("uses the default rules-based profile when no profile is selected"):
    assert(RuntimeProfile.load(None, loader) eq RuntimeProfile.default)

  test("loads the selected profile class from the runtime classpath"):
    val profile = RuntimeProfile.load(Some(classOf[WorkshopRuntimeProfile].getName), loader)
    assertEquals(profile.historyProtocols, Vector("workshop-history-v1"))

  test("rejects missing classes and classes that do not implement the profile"):
    List("example.MissingProfile", classOf[String].getName).foreach: name =>
      val error = intercept[IllegalArgumentException](RuntimeProfile.load(Some(name), loader))
      assert(error.getMessage.contains(name))
      assert(error.getMessage.contains("SCADA_RUNTIME_PROFILE"))
