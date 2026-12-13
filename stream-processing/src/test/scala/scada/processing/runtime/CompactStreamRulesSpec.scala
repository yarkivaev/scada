package scada.processing.runtime

import io.yarkivaev.segmentation.{Condition, SegmentDef}
import scada.processing.core.{MachineConfig, MachineId}
import scada.processing.infra.config.AliasMapping

final class CompactStreamRulesSpec extends munit.FunSuite:
  test("a recovery seed is tied to transition rules and the decoded input channels"):
    val machine = MachineConfig(MachineId("test-kiln"), List(SegmentDef("hot", Condition.Above("power", 10))), Nil, 15)
    val aliases = List(AliasMapping("test/power", "power"))
    val original = CompactClassifyStreams.rulesOf(machine, aliases)
    assertEquals(CompactClassifyStreams.rulesOf(machine.copy(), aliases), original)
    assertNotEquals(CompactClassifyStreams.rulesOf(machine.copy(closeTransitionAtNextObservation = true), aliases), original)
    assertNotEquals(CompactClassifyStreams.rulesOf(machine, List(AliasMapping("test/current", "current"))), original)
