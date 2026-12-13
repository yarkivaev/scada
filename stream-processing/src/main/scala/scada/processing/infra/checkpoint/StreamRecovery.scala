package scada.processing.infra.checkpoint

import io.circe.{Decoder, DecodingFailure, Encoder}
import io.circe.generic.semiauto.{deriveDecoder, deriveEncoder}
import io.yarkivaev.segmentation.HistorySegment
import scada.processing.infra.ClassifierStreamAnchor

/** The only Stream positions persisted in the canonical timeline head. */
private[processing] final case class StreamRecoverySource(
    sourceId: String,
    incarnation: String,
    replayOffset: String,
    nextOffset: String,
    lastAppliedEventId: Option[String],
    replayEventId: Option[String] = None
):
  private[processing] def start: BigInt = BigInt(replayOffset)
  private[processing] def next: BigInt = BigInt(nextOffset)

  def resume: Option[ClassifierStreamAnchor] =
    lastAppliedEventId.map(ClassifierStreamAnchor(incarnation, (next - 1).toString, _))

  def replayAnchor: Option[ClassifierStreamAnchor] =
    replayEventId.map(ClassifierStreamAnchor(incarnation, replayOffset, _))

private[processing] final case class StreamRecovery(
    kind: String,
    generation: Long,
    rulesVersion: String,
    warmupStart: Long,
    watermark: Long,
    sources: Vector[StreamRecoverySource],
    seed: Option[StreamRecoverySeed] = None
):
  /** Compare the full assignment before opening any broker subscriptions. */
  def verifyAssignment(assigned: Map[String, String], rules: String, owner: Long): Unit =
    require(rulesVersion == rules, "The saved Stream recovery uses a different rule version")
    require(owner >= generation, "The assigned writer predates the saved Stream recovery")
    require(sources.map(source => source.sourceId -> source.incarnation).toMap == assigned,
      "The saved Stream recovery belongs to different input journals")

private[processing] final case class StreamRecoverySeed(position: Long, parameters: Map[String, (Long, Double)],
    phase: Option[HistorySegment])

private[processing] object StreamRecovery:
  val format = "rabbitmq-stream-recovery-v1"
  private val maxSafe = 9007199254740991L
  private val maxOffset = (BigInt(1) << 64) - 1

  private def id(value: String): Boolean = value.trim.nonEmpty && value.length <= 240
  private def offset(value: String): Boolean =
    value.matches("0|[1-9][0-9]{0,19}") && BigInt(value) <= maxOffset
  private def timestamp(value: Long): Boolean = value >= -maxSafe && value <= maxSafe

  private def valid(source: StreamRecoverySource): Boolean =
    id(source.sourceId) && id(source.incarnation) && offset(source.replayOffset) && offset(source.nextOffset) &&
      source.start <= source.next && source.lastAppliedEventId.forall(id) && source.replayEventId.forall(id) &&
      (source.next == 0) == source.lastAppliedEventId.isEmpty &&
      (source.start == 0 || source.start == source.next || source.replayEventId.nonEmpty) &&
      (source.replayEventId.isEmpty || source.start < source.next) &&
      (source.start != source.next - 1 || source.replayEventId.forall(source.lastAppliedEventId.contains))

  private given Encoder[StreamRecoverySource] = deriveEncoder[StreamRecoverySource].mapJson(_.dropNullValues)
  private given Decoder[StreamRecoverySource] = deriveDecoder[StreamRecoverySource].ensure(valid,
    "Invalid or unverifiable Stream replay range")
  private given Encoder.AsObject[HistorySegment] = deriveEncoder
  private given Decoder[HistorySegment] = deriveDecoder
  private given Encoder[StreamRecoverySeed] = deriveEncoder[StreamRecoverySeed].mapJson(_.dropNullValues)
  private given Decoder[StreamRecoverySeed] = deriveDecoder[StreamRecoverySeed].ensure(
    seed => timestamp(seed.position) && seed.parameters.size <= 64 && seed.parameters.forall { case (key, (time, value)) =>
      id(key) && timestamp(time) && time <= seed.position && value.isFinite
    } && seed.phase.forall(row =>
      id(row.name) && timestamp(row.start) && row.start <= row.end && row.end <= seed.position),
    "Invalid classifier seed for Stream warmup")

  given Encoder[StreamRecovery] = deriveEncoder[StreamRecovery].mapJson(_.dropNullValues)
  private val decodeRecovery = deriveDecoder[StreamRecovery].ensure(
    recovery => recovery.kind == format && recovery.generation > 0 && recovery.generation <= maxSafe &&
      id(recovery.rulesVersion) && timestamp(recovery.warmupStart) && timestamp(recovery.watermark) &&
      recovery.warmupStart <= recovery.watermark && recovery.sources.nonEmpty && recovery.sources.size <= 16 &&
      recovery.seed.forall(_.position <= recovery.warmupStart) &&
      recovery.sources.map(_.sourceId).distinct.size == recovery.sources.size,
    "Invalid compact Stream recovery")
  given Decoder[StreamRecovery] = Decoder.instance: cursor =>
    if cursor.downField("rollback").succeeded then
      Left(DecodingFailure("Compact recovery was handed to a legacy worker and requires an explicit migration", cursor.history))
    else decodeRecovery(cursor)
