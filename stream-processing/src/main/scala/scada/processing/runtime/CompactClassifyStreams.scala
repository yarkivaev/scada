package scada.processing.runtime

import cats.effect.{IO, Ref}
import cats.syntax.all.*
import fs2.Stream
import io.circe.Json
import io.circe.syntax.*
import io.yarkivaev.segmentation.{HistorySegment, ObservedSegmentation, Segment, Tagging, Timeline, Timestamp}
import io.yarkivaev.segmentation.ObservedSegmentation.{Sample, State, segment}
import io.yarkivaev.temporal.Observation
import scada.processing.core.MachineConfig
import scada.processing.infra.{ClassifierStreamRecord, StreamDecision}
import scada.processing.infra.checkpoint.{StreamRecovery, StreamRecoverySeed, StreamRecoverySource}
import scada.processing.infra.config.{AliasMapping, ClassifierInput}
import scada.processing.infra.rabbitmq.AmqpClassifierInput
import scala.concurrent.duration.*

private[runtime] final class CompactClassifyStreams(machine: MachineConfig, catalog: CompactStreamCatalog,
    inputs: List[ClassifierInput], aliases: List[AliasMapping], generation: Long, snapshotInterval: FiniteDuration,
    publishLate: Vector[Observation] => IO[Unit], publishDecision: StreamDecision => IO[Unit]):
  private val assigned = inputs.map(input => input -> input.stream.getOrElse(
    throw IllegalArgumentException("Compact recovery requires RabbitMQ Streams for all inputs")))
  private val journalIds = assigned.map((_, stream) => stream.sourceId -> stream.incarnation).toMap
  private val telemetry = assigned.collect { case (_, stream) if stream.decisionDestination.isEmpty => stream.sourceId }
  private val classifier = ObservedSegmentation(machine.segments, machine.window, Vector.empty)
  private val rules = CompactClassifyStreams.rulesOf(machine, aliases)
  private val maxBuffered = 24000
  private val batchCredit = math.max(2, maxBuffered / inputs.size.max(1))
  private final case class Running(checkpoint: Option[StreamRecovery], classifier: State,
      pending: Vector[ClassifierStreamRecord])

  require(journalIds.size == assigned.size && assigned.size <= 16 && telemetry.nonEmpty,
    "Compact recovery requires distinct input journals and telemetry")

  def run: Stream[IO, Unit] =
    Stream.resource(catalog.owned).flatMap { _ =>
      Stream.eval(restore).flatMap { restored =>
        val sources = restored.checkpoint.toVector.flatMap(_.sources).map(source => source.sourceId -> source).toMap
        val inputs = assigned.map { (input, stream) =>
          AmqpClassifierInput.replay(input, stream, aliases, batchCredit, sources.get(stream.sourceId).flatMap(_.resume))
        }
        val records = Stream.emits(inputs).covary[IO].parJoin(inputs.size)
        Stream.eval(Ref.of[IO, Running](restored)).flatMap: running =>
          records.groupWithin(maxBuffered, snapshotInterval).evalMap: batch =>
            running.get.flatMap(state => drain(state, state.pending ++ batch.toVector)).flatMap(running.set)
      }.concurrently(Stream.awakeEvery[IO](5.seconds).evalMap(_ => catalog.renew))
    }

  private def initial(seed: Option[StreamRecoverySeed]): State =
    seed.fold(classifier.initial(None)) { value =>
      State(Some(value.position), value.parameters, value.phase.map(row => Timeline.Interval(row.name, row.start, row.end)))
    }

  private def restore: IO[Running] =
    catalog.load.flatMap: saved =>
      saved.checkpoint match
        case None =>
          IO.raiseWhen(saved.latest.nonEmpty || saved.revision != 0)(
            IllegalStateException("An existing canonical timeline requires a certified compact recovery seed")
          ).as(Running(None, initial(None), Vector.empty))
        case Some(recovery) =>
          val upgraded = CompactClassifyStreams.adjacentRulesUpgrade(machine, aliases, recovery, generation)
          val resume = upgraded.getOrElse(recovery)
          IO(resume.verifyAssignment(journalIds, rules, generation)) *>
            verifyReplay(saved, resume).flatMap: state =>
              upgraded.traverse_(candidate => catalog.commit(saved.revision, candidate, Vector.empty, Some(recovery.rulesVersion))) *>
                IO.pure(Running(Some(resume), state, Vector.empty))

  private def verifyReplay(saved: CompactCatalogSnapshot, recovery: StreamRecovery): IO[State] =
    val sources = recovery.sources.map(source => source.sourceId -> source).toMap
    assigned.parTraverse { (input, stream) =>
      AmqpClassifierInput.warmup(input, stream, aliases, 64, sources(stream.sourceId), maxBuffered)
    }.flatMap { points =>
      val observations = points.flatten.toVector.filter(point =>
        point.time >= recovery.warmupStart && point.time <= recovery.watermark && recovery.seed.forall(_.position < point.time))
      val (state, _) = classify(initial(recovery.seed), observations)
      val tail = saved.latest.filter(_.end.isEmpty)
      IO.raiseUnless(state.time.contains(recovery.watermark) && state.segment.map(row => (row.name, row.start)) ==
        tail.map(row => (row.state, row.start)))(
        IllegalStateException("Replay did not reconstruct the canonical open phase and watermark")).as(state)
    }

  private def classify(start: State, readings: Vector[Observation]): (State, Vector[HistorySegment]) =
    val points = readings.sortBy(row => (row.time, row.eventId)).distinctBy(_.eventId)
    val completed = Vector.newBuilder[HistorySegment]
    val state = points.groupBy(_.time).toVector.sortBy(_._1).foldLeft(start) { case (before, (time, sameTime)) =>
      val values = sameTime.distinctBy(_.channel).map(row => row.channel -> row.value).toMap
      val step = ObservedPhaseStep(classifier, before, Sample(time, values),
        Option.when(machine.closeTransitionAtNextObservation)(machine.window), pointWindow = Some(machine.window))
      completed ++= step.outputs
      step.state
    }
    state -> completed.result()

  private def drain(running: Running, pending: Vector[ClassifierStreamRecord]): IO[Running] =
    snapshot(running, pending).flatMap { next =>
      if next.pending.nonEmpty && next.pending.size < pending.size then IO.defer(drain(next, next.pending))
      else IO.pure(next)
    }

  private def snapshot(running: Running, pending: Vector[ClassifierStreamRecord]): IO[Running] =
    // Advance only through the per-broker prefix covered by the common measured frontier.
    val bySource = pending.groupBy(_.sourceId)
    val times = telemetry.map(id => bySource.getOrElse(id, Vector.empty).flatMap(_.payload.flatMap(_.toOption).map(_.time)).maxOption)
    val cutoff = Option.when(times.forall(_.nonEmpty))(times.flatten.min - 1L)
    val decisions = pending.filter(row => !telemetry.contains(row.sourceId))
    def eligible(through: Option[Long]): Vector[ClassifierStreamRecord] = decisions ++ telemetry.flatMap { id =>
      bySource.getOrElse(id, Vector.empty).takeWhile(row => row.payload.flatMap(_.toOption).forall(point => through.exists(_ >= point.time)))
    }
    val ready = eligible(cutoff)
    if ready.isEmpty then IO.pure(running.copy(pending = pending))
    else
      IO.raiseWhen(pending.size > maxBuffered * 2)(IllegalStateException("Compact snapshot input exceeds its budget")) *>
        catalog.load.flatMap { snapshot =>
          IO.raiseUnless(snapshot.checkpoint == running.checkpoint)(
            IllegalStateException("The compact Stream frontier changed during classification")
          ) *> IO.defer {
            val state = running.classifier
            val candidates = ready.flatMap(_.payload.flatMap(_.toOption).map(_.time)).distinct.sorted
            def plan(rows: Vector[ClassifierStreamRecord]): (State, Vector[Json], Vector[Observation]) =
              val (fresh, late) = rows.flatMap(_.payload.flatMap(_.toOption)).partition(point => state.time.forall(_ < point.time))
              val (next, completed) = classify(state, fresh)
              (next, phaseChanges(snapshot.latest, completed, next.segment.map(segment)), late)
            val (selected, (next, changes, late)) =
              CompactClassifyStreams.fitChanges(candidates, ready, eligible, plan)
            if next.time.isEmpty then IO.pure(running.copy(pending = pending))
            else
              val checkpoint = advance(snapshot.checkpoint, selected, state, next)
              val ids = selected.map(row => (row.sourceId, row.anchor.offset)).toSet
              IO.raiseWhen(changes.size > 32)(IllegalStateException("Too many phase changes for one canonical snapshot")) *>
                IO.whenA(late.nonEmpty)(publishLate(late.toVector.distinctBy(_.eventId))) *>
                selected.flatMap(_.payload.flatMap(_.swap.toOption)).traverse_(publishDecision) *>
                catalog.commit(snapshot.revision, checkpoint, changes) *>
                selected.traverse_(_.acknowledge) *>
                IO.pure(Running(Some(checkpoint), next, pending.filterNot(row => ids((row.sourceId, row.anchor.offset)))))
          }
        }

  private def advance(prior: Option[StreamRecovery], ready: Vector[ClassifierStreamRecord], state: State,
      next: State): StreamRecovery =
    val previous = prior.toVector.flatMap(_.sources).map(source => source.sourceId -> source).toMap
    val advanced = ready.groupBy(_.sourceId)
    val seed = state.time.map(time => StreamRecoverySeed(time, state.parameters, state.segment.map(segment)))
    val watermark = next.time.getOrElse(throw IllegalStateException("Missing Stream classification watermark"))
    val start = seed.fold(ready.flatMap(_.payload.flatMap(_.toOption).map(_.time)).min)(_.position)
    val sources = assigned.map { (_, stream) =>
      val rows = advanced.getOrElse(stream.sourceId, Vector.empty)
      val last = rows.lastOption.map(_.anchor).orElse(previous.get(stream.sourceId).flatMap(_.resume))
      val offset = last.fold("0")(anchor => (BigInt(anchor.offset) + 1).toString)
      val replay = rows.headOption.map(_.anchor).filter(_ => stream.decisionDestination.isEmpty)
      StreamRecoverySource(stream.sourceId, stream.incarnation, replay.fold(offset)(_.offset), offset,
        last.map(_.eventId), replay.map(_.eventId))
    }
    StreamRecovery(StreamRecovery.format, generation, rules, start, watermark, sources.toVector, seed)

  private def phaseChanges(latest: Option[CompactCatalogSegment], closed: Vector[HistorySegment],
      open: Option[HistorySegment]): Vector[Json] =
    val prior = latest.filter(_.end.isEmpty)
    val computed = closed.map(row => (row, Some(row.end))) ++ open.toVector.map(row => (row, None))
    val updated = computed.filterNot { (row, end) =>
      end.isEmpty && prior.exists(existing => existing.start == row.start && existing.state == row.name)
    }
    require(prior.isEmpty || computed.headOption.exists { (row, _) =>
      prior.exists(existing => existing.start == row.start && existing.state == row.name)
    }, "Compact calculation does not continue the canonical open UUID")
    updated.map { (row, end) =>
      val point = end.contains(row.start)
      val geometry = Json.obj("start" -> row.start.asJson, "end" -> end.filterNot(_ == row.start).asJson,
        "state" -> row.name.asJson)
      val existing = prior.filter(existing => existing.start == row.start && existing.state == row.name)
      if point then
        val marker = geometry.mapObject(_.add("data", Json.obj("phaseObservation" -> true.asJson)))
        existing.fold(marker)(current => marker.deepMerge(Json.obj(
          "segmentId" -> current.segmentId.asJson, "expectedRevision" -> current.revision.asJson)))
      else existing match
        case Some(existing) =>
          geometry.deepMerge(Json.obj("segmentId" -> existing.segmentId.asJson, "expectedRevision" -> existing.revision.asJson))
        case None =>
          val duration = end.fold(0.0)(time => (time - row.start) / 1000.0)
          val phase = Segment(row.name, Timestamp(row.start / 1000.0), Timestamp(row.end / 1000.0), duration)
          val computed = Tagging().resolve(machine.tags, phase)
          val data = Json.obj("tags" -> computed.tags.asJson, "options" -> computed.options.asJson,
            "properties" -> computed.properties.asJson)
          geometry.mapObject(_.add("data", data))
    }

private[runtime] object CompactClassifyStreams:
  private[runtime] def fitChanges[A, B](times: Vector[Long], complete: Vector[A],
      eligible: Option[Long] => Vector[A], plan: Vector[A] => (B, Vector[Json], Vector[Observation])
  ): (Vector[A], (B, Vector[Json], Vector[Observation])) =
    val result = plan(complete)
    if result._2.size <= 32 || times.size < 2 then (complete, result)
    else
      val prefix = times.take((times.size + 1) / 2)
      fitChanges(prefix, eligible(prefix.lastOption), eligible, plan)

  def adjacentRulesUpgrade(machine: MachineConfig, aliases: List[AliasMapping], recovery: StreamRecovery,
      generation: Long): Option[StreamRecovery] =
    Option.when(machine.closeTransitionAtNextObservation && generation > recovery.generation &&
      recovery.rulesVersion == rulesOf(machine.copy(closeTransitionAtNextObservation = false), aliases)) {
      recovery.copy(generation = generation, rulesVersion = rulesOf(machine, aliases))
    }

  def rulesOf(machine: MachineConfig, aliases: List[AliasMapping]): String =
    HistoryClient.fingerprint(Json.obj(
      "implementation" -> "compact-phase/1".asJson,
      "window" -> machine.window.asJson,
      "closeTransitionAtNextObservation" -> machine.closeTransitionAtNextObservation.asJson,
      "segments" -> machine.segments.map(_.toString).asJson,
      "tags" -> machine.tags.map(_.toString).asJson,
      "aliases" -> aliases.map(row => Json.arr(row.topic.asJson, row.metric.asJson)).asJson
    ))
