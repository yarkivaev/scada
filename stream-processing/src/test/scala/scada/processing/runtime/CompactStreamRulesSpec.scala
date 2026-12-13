package scada.processing.runtime

import io.circe.Json
import io.circe.syntax.*
import io.yarkivaev.segmentation.{Condition, SegmentDef}
import scada.processing.core.{MachineConfig, MachineId}
import scada.processing.infra.checkpoint.{StreamRecovery, StreamRecoverySource}
import scada.processing.infra.config.AliasMapping

final class CompactStreamRulesSpec extends munit.FunSuite:
  test("a recovery seed is tied to transition rules and the decoded input channels"):
    val machine = MachineConfig(MachineId("test-kiln"), List(SegmentDef("hot", Condition.Above("power", 10))), Nil, 15)
    val aliases = List(AliasMapping("test/power", "power"))
    val original = CompactClassifyStreams.rulesOf(machine, aliases)
    assertEquals(CompactClassifyStreams.rulesOf(machine.copy(), aliases), original)
    assertNotEquals(CompactClassifyStreams.rulesOf(machine.copy(closeTransitionAtNextObservation = true), aliases), original)
    assertNotEquals(CompactClassifyStreams.rulesOf(machine, List(AliasMapping("test/current", "current"))), original)

  test("a compact worker cannot reuse a checkpoint handed to a legacy worker"):
    val source = StreamRecoverySource("north", "north-1", "0", "1", Some("point-0"))
    val saved = StreamRecovery(StreamRecovery.format, 1, "rules", 1000, 1000, Vector(source)).asJson
    assert(saved.as[StreamRecovery].isRight)
    assert(saved.mapObject(_.add("rollback", Json.obj())).as[StreamRecovery].isLeft)
