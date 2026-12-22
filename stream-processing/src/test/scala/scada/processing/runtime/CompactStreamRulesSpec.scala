package scada.processing.runtime

import io.circe.Json
import io.circe.syntax.*
import io.yarkivaev.segmentation.{Condition, ObservedSegmentation, SegmentDef}
import io.yarkivaev.segmentation.ObservedSegmentation.Sample
import scada.processing.core.{MachineConfig, MachineId}
import scada.processing.infra.checkpoint.{StreamRecovery, StreamRecoverySource}
import scada.processing.infra.config.AliasMapping

final class CompactStreamRulesSpec extends munit.FunSuite:
  test("one sample closes as a short phase within observed continuity and stays a point across a gap"):
    val definitions = List(SegmentDef("on", Condition.Above("power", 10)), SegmentDef("off", Condition.Below("power", 10)))
    val classifier = ObservedSegmentation(definitions, 15, Vector.empty)
    val observed = classifier.step(classifier.initial(None), Sample(1000L, Map("power" -> 20.0))).state
    val short = ObservedPhaseStep(classifier, observed, Sample(1100L, Map("power" -> 0.0)), None, Some(15))
    val gap = ObservedPhaseStep(classifier, observed, Sample(100000L, Map("power" -> 0.0)), None, Some(15))
    assertEquals(short.outputs.map(row => (row.name, row.start, row.end)).toVector, Vector(("on", 1000L, 1100L)))
    assertEquals(gap.outputs.map(row => (row.name, row.start, row.end)).toVector, Vector(("on", 1000L, 1000L)))
    assertEquals(gap.state.segment.map(_.name), Some("off"))

  test("large catch-up batches commit bounded prefixes without skipping any later transition"):
    val times = (1L to 113L).toVector
    def eligible(until: Option[Long]): Vector[Long] = times.takeWhile(t => until.exists(_ >= t))
    val (prefix, (_, changes, _)) = CompactClassifyStreams.fitChanges(times, times, eligible,
      (rows: Vector[Long]) => ((), rows.map(_.asJson), Vector.empty))
    assert(prefix.nonEmpty && prefix.size <= 32)
    assertEquals(changes, prefix.map(_.asJson))
    assertEquals(prefix ++ times.drop(prefix.size), times)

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

  test("a newer owner only upgrades the adjacent closure flag without moving the saved frontier"):
    val machine = MachineConfig(MachineId("test-kiln"), List(SegmentDef("hot", Condition.Above("power", 10))), Nil, 15)
    val aliases = List(AliasMapping("test/power", "power"))
    val target = machine.copy(closeTransitionAtNextObservation = true)
    val source = StreamRecoverySource("north", "north-1", "0", "1", Some("point-0"))
    val original = StreamRecovery(StreamRecovery.format, 1, CompactClassifyStreams.rulesOf(machine, aliases), 500, 1000, Vector(source))
    val upgrade = CompactClassifyStreams.adjacentRulesUpgrade(target, aliases, original, 2).get
    assertEquals(upgrade, original.copy(generation = 2, rulesVersion = CompactClassifyStreams.rulesOf(target, aliases)))
    assertEquals(CompactClassifyStreams.adjacentRulesUpgrade(target, aliases, original, 1), None)
    assertEquals(CompactClassifyStreams.adjacentRulesUpgrade(target.copy(window = 20), aliases, original, 2), None)
