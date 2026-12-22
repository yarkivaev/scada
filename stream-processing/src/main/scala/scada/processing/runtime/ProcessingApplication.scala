package scada.processing.runtime

import io.yarkivaev.segmentation.{Reading, Segmentation, TagDef, TaggedSegment, Timestamp}
import cats.effect.{ExitCode, IO, Ref, Resource}
import cats.syntax.all.*
import fs2.Stream
import io.circe.Json
import io.yarkivaev.streamworker.{OutputId, OutputScope}
import org.typelevel.log4cats.Logger
import org.typelevel.log4cats.slf4j.Slf4jLogger
import scada.processing.core.{Decision, MachineConfig, MachineId, Segments as CoreSegments, ReadingWorker}
import scada.processing.infra.rabbitmq.AmqpClassifierInput
import scada.processing.infra.checkpoint.{Checkpoint, ClickhouseReadingsCheckpoint, EdgeCheckpointConfig, EdgeCheckpointStore, SupervisorSinkCheckpoint}
import scada.processing.infra.config.{AliasMapping, AppConfig, ClassifierInput, ConfigLoad, RabbitMqConfig}
import scada.processing.infra.mqtt.Mqtt
import scada.processing.infra.state.{CheckpointSegments, Segments as StateSegments}
import scada.processing.infra.stomp.{ClassifyQueue, DurableStomp, StompConnection, StompDecisions, StompFrame, StompSegments, StompSender}
import scala.collection.immutable.SortedMap
import scala.concurrent.duration.*

/** Wires broker inputs, task ownership, processing jobs and timeline output adapters. */
final class ProcessingApplication(profile: RuntimeProfile):
  private val defaultPath: String = "config/application.conf"

  private given Logger[IO] = Slf4jLogger.getLogger[IO]

  def run(args: List[String]): IO[ExitCode] =
    args match
      case "--capabilities" :: Nil => IO.println(io.circe.Json.obj("role" -> io.circe.Json.fromString("supervisor"),
        "historyProtocols" -> io.circe.Json.arr(profile.historyProtocols.map(io.circe.Json.fromString)*)).noSpaces).as(ExitCode.Success)
      case "--check" :: path :: Nil => configure(path, sys.env).as(ExitCode.Success)
      case "--check" :: _ => IO.raiseError(IllegalArgumentException("Usage: supervisor --check CONFIG"))
      case "--compact-rules" :: path :: Nil =>
        configure(path, sys.env).flatMap { (config, _) =>
          config.machines.sortBy(_.id.raw).traverse_ { machine =>
            val aliases = config.routing.aliases.getOrElse(machine.id, Nil)
            IO.println(s"${machine.id.raw} ${CompactClassifyStreams.rulesOf(machine, aliases)}")
          }
        }.as(ExitCode.Success)
      case "--compact-rules" :: _ => IO.raiseError(IllegalArgumentException("Usage: supervisor --compact-rules CONFIG"))
      case _ => configure(args.headOption.getOrElse(defaultPath), sys.env).flatMap { case (config, checkpoint) =>
        config.streamProcessorCommandDestination.fold(legacyLive(config))(brokerLive(config, _, checkpoint))
      }.as(ExitCode.Success)

  /** Run a broker assignment inside a shared worker, using the worker's health endpoint. */
  def runAssigned(path: String, environment: Map[String, String], machine: String): IO[Unit] =
    configure(path, environment, assigned = true).flatMap { case (config, checkpoint) =>
      IO.raiseUnless(config.machines.map(_.id.raw) == List(machine))(
        IllegalArgumentException("The assignment requires exactly its configured machine")
      ) *> IO.fromOption(config.streamProcessorCommandDestination)(
        IllegalArgumentException("Assigned processing requires a fenced broker destination")
      ).flatMap(destination => brokerLive(config, destination, checkpoint, environment, serveHealth = false))
    }

  private[runtime] def configure(path: String, env: collection.Map[String, String],
      assigned: Boolean = false): IO[(AppConfig, Option[EdgeCheckpointConfig])] =
    val loader = ConfigLoad(runtimeToken = env.get("STATE_HTTP_TOKEN"), env = env, profile = profile.configuration)
    (if assigned then loader.loadAssigned(path) else loader.load(path)).flatMap: config =>
      val outputEnabled = config.connectivity.rabbitmq.destinations.segments.isDefined
      IO.raiseWhen(outputEnabled && config.streamProcessorCommandDestination.isEmpty && config.connectivity.checkpointApi.isEmpty)(
        IllegalArgumentException("A timeline sink checkpoint API is required when segment output is enabled")
      ) *> IO(StreamProcessorCheckpointOptions.forBroker(config, env)).flatMap: checkpoint =>
        IO.raiseWhen(config.classifierInputs.nonEmpty && checkpoint.isEmpty)(
          IllegalArgumentException("Assigned classifier inputs require a fenced broker checkpoint")
        ) *> IO(compactSnapshotOptions(config, checkpoint, env)).as(config -> checkpoint)

  private def compactSnapshotOptions(config: AppConfig, checkpoint: Option[EdgeCheckpointConfig],
      env: collection.Map[String, String]): Option[(String, FiniteDuration)] =
    env.get("SCADA_STREAM_PROCESSOR_COMPACT_TARGET").map: target =>
      require(target.trim.nonEmpty && target.length <= 240 && checkpoint.exists(_.targetId != target) &&
        config.classifierInputs.nonEmpty && config.classifierInputs.forall(_.stream.nonEmpty),
        "Compact snapshots require an independent canonical target and assigned RabbitMQ Streams")
      val interval = env.get("SCADA_STREAM_PROCESSOR_SNAPSHOT_INTERVAL_MS").fold(300000L)(_.toLong)
      require(interval >= 500 && interval <= 300000, "Invalid compact snapshot interval")
      target -> interval.millis

  private def certifyPublication(checkpoint: Option[EdgeCheckpointConfig]): (Option[OutputId], String, Json) => IO[Unit] =
    checkpoint match
      case None => (_, _, _) => IO.unit
      case Some(edge) =>
        val certificate = new EdgeCheckpointStore[Json, Json](edge)
        (output, id, body) => IO.fromOption(output)(IllegalStateException("Checkpoint output identity required"))
          .flatMap(position => certificate.certify(position, id, body))

  private def brokerLive(config: AppConfig, destination: String, checkpoint: Option[EdgeCheckpointConfig],
      environment: collection.Map[String, String] = sys.env, serveHealth: Boolean = true): IO[Unit] =
    val compact = compactSnapshotOptions(config, checkpoint, environment)
    (for
      state <- Resource.eval(Ref.of[IO, Map[MachineId, SortedMap[Timestamp, TaggedSegment]]](Map.empty))
      owners <- Resource.eval(Ref.of[IO, Map[String, Long]](Map.empty))
      scope <- Resource.eval(OutputScope.create)
      _ <- if serveHealth then HealthServer().serve(config.health.port) else Resource.pure[IO, Unit](())
      publish <- stompConnection(config.connectivity.rabbitmq.copy(
        destinations = config.connectivity.rabbitmq.destinations.copy(segments = Some(destination))))
    yield (state, owners, scope, publish.get)).use: (state, owners, scope, sender) =>
      val base = StateSegments[IO](state, profile.statePolicy)
      val publisher = BrokerTimelinePublisher(sender, destination, generation(config, owners), scope,
        certifyPublication(checkpoint), if checkpoint.isDefined then TimelineWriter.checkpointIdentity else TimelineWriter.identity)
      val output = StompSegments(base, publisher, destination, policy = profile.wirePolicy)
      profile.decorate(config, output).flatMap: segments =>
        val prefetch = ClassifyStreams.prefetch(config.machines.size)
        val tasks = config.machines.map: machine =>
          def report(error: Throwable) = Logger[IO].error(error)(s"Retrying processing for ${machine.id.raw}")
          val work: Option[WorkerDatabase] => Stream[IO, Unit] = database =>
            val aliases = config.routing.aliases.getOrElse(machine.id, Nil)
            profile.live(config, machine, aliases, segments, None, None, Some(scope), database).getOrElse:
              val queue = s"scada.classify.${machine.id.raw}"
              val assignedInputs = config.classifierInputs.filter(_.machine == machine.id)
              val input = if assignedInputs.isEmpty then ClassifyQueue(config.connectivity.rabbitmq, queue, aliases).subscribeDurable(prefetch)
                else
                  val perInput = math.max(1, prefetch / assignedInputs.size)
                  val streams = assignedInputs.map(source => AmqpClassifierInput.stream(source, aliases, perInput))
                  Stream.emits(streams).covary[IO].parJoin(streams.size)
              val ports = ClassifyPorts(_ => IO.unit, (rows, _) => {
                val messages = rows.map: row =>
                  val envelope = row.hcursor.get[String]("type").toOption
                  if envelope.exists(Set("split-family", "phase-correction")) then row else HistoryBus.message(machine.id, row)
                publisher.applyMessages(machine.id.raw, messages)
              }, outputScope = Some(scope), coalescePending = checkpoint.isDefined, defer = observations =>
                database.fold(ClassifyLateInput.forward(sender, machine.id.raw, observations, predeclared = checkpoint.isDefined))(
                  ClassifyLateInput.save(_, machine.id.raw, observations)) *>
                  Logger[IO].warn(s"Deferred ${observations.size} observations beyond the replay window for ${machine.id.raw}"),
                decide = (destination, body, owner, legacyWire) => IO.randomUUID.flatMap { receipt =>
                  val identified = if legacyWire then body else body.mapObject(_.add("streamGeneration", Json.fromLong(owner)))
                  val frame = StompFrame.send(destination, "", identified.noSpaces)
                  val headers = frame.headers.updated("receipt", receipt.toString).updated("x-scada-stream-generation", owner.toString)
                  sender.send(frame.copy(headers = headers))
                })
              checkpoint match
                case Some(edge) if compact.nonEmpty =>
                  val (target, interval) = compact.get
                  val task = io.yarkivaev.streamworker.TaskIdentity(machine.id.raw, "amqp-classify", "live")
                  val catalog = new CompactStreamCatalog(edge, target, task)
                  new CompactClassifyStreams(machine, catalog, assignedInputs, aliases, edge.generation, interval,
                    ports.defer, decision => ports.decide(decision.destination, decision.body, edge.generation,
                      decision.legacyWire.contains(true))).run
                case Some(edge) => Stream.resource(ClassifyStreams.openEdge(machine, ports, edge)).flatMap: (classifier, renewal) =>
                  val processing = if assignedInputs.exists(_.stream.nonEmpty) then
                    consumeAssignedStreams(classifier, assignedInputs, aliases, prefetch)
                  else classifier.consumeBroker(input, prefetch)
                  (Stream.exec(classifier.flush) ++ processing).concurrently(renewal)
                case None =>
                  val opened = ClassifyStreams.open(machine, Vector.empty, ports, database = database,
                    upgradeBrokerCheckpoint = true, repairSealedHistory = true)
                  Stream.eval(opened).flatMap: classifier =>
                    val subscription = Stream.exec(classifier.flush) ++ classifier.consumeBroker(input, prefetch)
                    if database.isEmpty then ProcessingApplication.keepRunning(subscription, report, 2.seconds)
                    else
                      val repairs = Stream.awakeEvery[IO](5.seconds).evalMap(_ =>
                        classifier.repairSealed(publisher.applyRepair(machine.id.raw, _, _)).handleErrorWith(report))
                      subscription.concurrently(repairs)
          val task = checkpoint match
            case Some(edge) => Stream.resource(track(owners)(machine.id.raw, Some(edge.generation))).flatMap(_ => work(None))
            case None => lease(config.leaseUrl, machine.id.raw, true, track(owners), work)
          ProcessingApplication.keepRunning(task, report, 2.seconds)
        if !config.leaseHeld || tasks.isEmpty then IO.never
        else
          val decisions = checkpoint.fold(decisionStream(config, segments, owners, resilient = true))(_ => Stream.empty.covary[IO])
          Stream.emits(tasks).covary[IO].parJoinUnbounded.concurrently(decisions).compile.drain

  private def consumeAssignedStreams(classifier: ClassifyStreams, inputs: List[ClassifierInput],
      aliases: List[AliasMapping], prefetch: Int): Stream[IO, Unit] =
    val assigned = inputs.flatMap(input => input.stream.map(input -> _))
    Stream.eval(classifier.streamAnchors).flatMap { anchors =>
      val incarnations = assigned.map((_, stream) => stream.sourceId -> stream.incarnation).toMap
      val checked = Stream.exec(IO.raiseUnless(anchors.forall((id, anchor) => incarnations.get(id).contains(anchor.incarnation)))(
        IllegalStateException("Assigned RabbitMQ Streams differ from the checkpointed sources")))
      val credit = math.max(1, prefetch / assigned.size)
      val logs = assigned.map { (input, stream) =>
        AmqpClassifierInput.replay(input, stream, aliases, credit, anchors.get(stream.sourceId))
      }
      checked ++ classifier.consumeStreams(Stream.emits(logs).covary[IO].parJoin(logs.size), prefetch)
    }

  private def legacyLive(config: AppConfig): IO[Unit] =
    Logger[IO].info(s"supervisor starting: machines=${config.machines.size} stomp=${config.connectivity.rabbitmq.destinations.segments.isDefined} checkpointApi=${config.connectivity.checkpointApi.isDefined}") *>
      Ref.of[IO, Map[MachineId, SortedMap[Timestamp, TaggedSegment]]](Map.empty).flatMap: segmentsRef =>
        (for
          owners <- Resource.eval(Ref.of[IO, Map[String, Long]](Map.empty))
          outputs <- Resource.eval(OutputScope.create)
          publish <- resources(config)
          writer <- Resource.eval(timelineWriter(config, owners, outputs, publish))
        yield (owners, outputs, publish, writer)).use: (owners, outputs, publishConn, writer) =>
          val checkpoint = checkpointWithDecorators(config)
          val base       = StateSegments[IO](segmentsRef, profile.statePolicy)
          val withFallback = checkpoint.fold(base)(cp => CheckpointSegments(base, cp))
          val decorated  = decorate(config, writer, withFallback)
          profile.decorate(config, decorated).flatMap(runStreams(config, _, checkpoint, base, publishConn, writer, owners, outputs))

  private def runStreams(config: AppConfig, segments: CoreSegments[IO], checkpoint: Option[Checkpoint], base: StateSegments[IO], publish: Option[StompSender], writer: Option[TimelineWriter],
      owners: Ref[IO, Map[String, Long]], outputs: OutputScope): IO[Unit] =

    val worker = ReadingWorker(Segmentation(profile.classifyReading), profile.tagging, segments, config.cyclePhases, outputs = Some(outputs))
    val decisionSegments = checkpoint.filter(_ => config.localHistory).fold(segments)(cp =>
      CheckpointSegments(segments,cp,preferCheckpoint=true,refreshCache=Some(base.refresh)))
    val stall = config.connectivity.checkpointApi.map(api => api.timeoutSeconds.seconds).getOrElse(60.seconds)
    val seeding = checkpoint.map(Seeding(_, config.seeding.capacity, stall))
    val protectedMachines = Orphans.protectedMachines(config) ++ config.machines.filter(_.mode.isDefined).map(_.id)
    val canCloseOrphans = config.leaseUrl.isEmpty && config.leaseHeld && config.machines.exists(machine => !protectedMachines(machine.id))
    Logger[IO].info("supervisor ready, closing orphaned pending segments") *>
      closeWhenHeld(canCloseOrphans, checkpoint, segments, protectedMachines) *>
      Logger[IO].info("supervisor ready, entering stream loop") *>
      (if config.machines.isEmpty then IO.never
       else streams(config, worker, decisionSegments, seeding, checkpoint, publish, segments, writer, owners, outputs).compile.drain) *>
      Logger[IO].info("supervisor stream loop exited")
  /**
   * Closes orphan pending rows only while this process holds the writer lease.
   *
   * {{{
   * ProcessingApplication.closeWhenHeld(false, checkpoint, segments, Set.empty)
   * }}}
   */
  private[runtime] def closeWhenHeld(held: Boolean, checkpoint: Option[Checkpoint], segments: CoreSegments[IO], historical: Set[MachineId]): IO[Unit] =
    if held then closeOrphanPending(checkpoint, segments, historical) else IO.unit

  private def closeOrphanPending(checkpoint: Option[Checkpoint], segments: CoreSegments[IO], historical: Set[MachineId]): IO[Unit] =
    checkpoint match
      case None => IO.unit
      case Some(cp) =>
        cp.fetchPendingSegments.flatMap: rows =>
          val xs = Orphans.list(rows,historical)
          (if xs.nonEmpty then
             Logger[IO].info(s"closing ${xs.length} orphaned pending segment rows at startup")
           else IO.unit) *>
            xs.traverse_(row => Close.run(segments, row))

  private def checkpointWithDecorators(config: AppConfig): Option[Checkpoint] =
    val base = config.connectivity.checkpointApi.map(SupervisorSinkCheckpoint(_))
    (config.seeding.useClickhouseReadings, base, config.connectivity.clickhouseReadings) match
      case (true, Some(cp), Some(ch)) => Some(ClickhouseReadingsCheckpoint(cp, ch))
      case _                          => base

  private def resources(
      config: AppConfig
  ): Resource[IO, Option[StompSender]] =
    for
      publish <- stompConnection(config.connectivity.rabbitmq)
      _       <- HealthServer().serve(config.health.port)
    yield publish

  private def stompConnection(rabbit: RabbitMqConfig): Resource[IO, Option[StompSender]] =
    rabbit.destinations.segments.fold(Resource.pure[IO, Option[StompSender]](None)): _ =>
      DurableStomp.open(StompConnection.open(rabbit.address.host, rabbit.address.port, rabbit.vhost,
        rabbit.credentials.login, rabbit.credentials.passcode), attempts = 3).map(Some(_))

  private def timelineWriter(config: AppConfig, owners: Ref[IO, Map[String, Long]], outputs: OutputScope,
      publish: Option[StompSender]): IO[Option[TimelineWriter]] =
    config.connectivity.checkpointApi.traverse: api =>
      TimelineWriter.create(HistoryClient(api), generation(config, owners), outputs, publish, config.localHistory, config.writerEpoch)

  private def generation(config: AppConfig, owners: Ref[IO, Map[String, Long]])(machine: String): IO[Option[Long]] =
    owners.get.flatMap: current =>
      val grant = current.get(machine)
      IO.raiseWhen(config.leaseUrl.isDefined && grant.isEmpty)(
        IllegalStateException(s"No active timeline writer for $machine")).as(grant)

  private def track(owners: Ref[IO, Map[String, Long]])(machine: String, generation: Option[Long]): Resource[IO, Unit] =
    generation.fold(Resource.unit[IO])(value => Resource.make(owners.update(_.updated(machine, value)))(_ =>
      owners.update(current => if current.get(machine).contains(value) then current.removed(machine) else current)))

  private def decorate(
      config: AppConfig,
      writer: Option[TimelineWriter],
      base: CoreSegments[IO]
  ): CoreSegments[IO] =
    (writer, config.connectivity.rabbitmq.destinations.segments) match
      case (Some(sink), Some(dest)) => StompSegments(base, sink, dest, policy = profile.wirePolicy)
      case _                        => base

  private def streams(
      config: AppConfig,
      worker: ReadingWorker,
      segments: CoreSegments[IO],
      seeding: Option[Seeding],
      checkpoint: Option[Checkpoint],
      publish: Option[StompSender],
      profileSegments: CoreSegments[IO],
      writer: Option[TimelineWriter],
      owners: Ref[IO, Map[String, Long]],
      outputs: OutputScope
  ): Stream[IO, Unit] =
    Stream(machineStreams(config, worker, seeding, checkpoint, publish, profileSegments = Some(profileSegments), writer = writer, observe = track(owners), outputs = Some(outputs),
      decisionSegments = Some(segments))*).parJoinUnbounded
      .concurrently(decisionStream(config, segments, owners))

  /**
   * Sources can replay checkpoint readings
   * after the cursor, then continue with the live subscription.
   *
   * {{{
   * ProcessingApplication.sourced(machine, aliases, live, seeding)
   * }}}
   */
  private[runtime] def sourced(
      machine: MachineConfig,
      aliases: List[AliasMapping],
      live: Stream[IO, Reading],
      seeding: Option[Seeding]
  ): Stream[IO, Reading] =
    seeding.fold(live)(_.seed(machine, aliases, live))

  /** Holds one classifier per machine. The loser waits and tries the same lock again. */
  private def lease(url: Option[String], machine: String, leader: Boolean,
      observe: (String, Option[Long]) => Resource[IO, Unit], body: Option[WorkerDatabase] => Stream[IO, Unit]): Stream[IO, Unit] =
    url match
      case None => body(None)
      case Some(value) =>
        val attempt = Stream.resource(WriterLease.open(value, machine)).flatMap: hold =>
          Stream.eval(if hold.held && !leader then hold.ready(machine, false).map(_.isDefined) else IO.pure(false)).flatMap: caught =>
            if WriterGate.admit(hold.held, leader, caught) then
              val database = hold.generation.map(token =>
                WorkerDatabase(doobie.Transactor.fromConnection[IO](hold.connection, None), token))
              Stream.resource(observe(machine, hold.generation)) >> body(database)
            else
              val reason = if hold.held then s"classifier waiting for telemetry on $machine" else s"classifier lease denied for $machine"
              Stream.exec(Logger[IO].info(reason)) ++ Stream.sleep_[IO](5.seconds)
        attempt.repeat

  private[runtime] def machineStreams(
      config: AppConfig,
      worker: ReadingWorker,
      seeding: Option[Seeding],
      checkpoint: Option[Checkpoint],
      sender: Option[StompSender] = None,
      observationMs: Long = 0L,
      segmentEndMs: Option[Long] = None,
      profileSegments: Option[CoreSegments[IO]] = None,
      writer: Option[TimelineWriter] = None,
      observe: (String, Option[Long]) => Resource[IO, Unit] = (_, _) => Resource.unit[IO],
      outputs: Option[OutputScope] = None,
      decisionSegments: Option[CoreSegments[IO]] = None
  ): List[Stream[IO, Unit]] =
    config.machines.map: machine =>
      val aliases  = config.routing.aliases.getOrElse(machine.id, Nil)
      val mqttCfg  = config.connectivity.mqtt.copy(clientId = s"${config.connectivity.mqtt.clientId}-${machine.id.raw}")
      val leader = ObservationLead.leading(config.writerRole, config.leaseUrl)
      config.connectivity.checkpointApi match
        case _ if !config.leaseHeld =>
          Stream.exec(Logger[IO].info(s"classifier lease unheld for ${machine.id.raw}")) ++ Stream.never[IO]
        case Some(_) if config.localHistory && config.leaseUrl.isEmpty && !ObservationLead.ready(observationMs, segmentEndMs, leader) =>
          Stream.never[IO]
        case Some(api) if config.localHistory =>
          HistoryRun(profile, writer, observe,
            (settings, source) => decisionSegments.fold(Stream.empty.covaryAll[IO, Unit])(
              profile.decisions(settings, source, _))
          ).gated(config, machine, aliases, api, observationMs, segmentEndMs)
        case _ =>
          val body = (database: Option[WorkerDatabase]) =>
            profileSegments.flatMap(profile.live(config, machine, aliases, _, checkpoint, seeding, outputs, database)).getOrElse:
              val live = Mqtt(mqttCfg, aliases).subscribe
              val readings = sourced(machine, aliases, live, seeding)
              Stream.eval(if machine.mode.isDefined then IO.pure(None) else PendingIsland.resolve(checkpoint, machine)).flatMap: initial =>
                Stream.eval(worker.run(machine, readings, initial))
          val prepare = profileSegments.filter(_ => config.leaseUrl.nonEmpty && machine.mode.isEmpty).fold(IO.unit): segments =>
            checkpoint.fold(IO.unit)(_.fetchPendingSegments.flatMap(rows =>
              Orphans.list(rows.filter(_.machine == machine.id)).traverse_(Close.run(segments, _))))
          lease(config.leaseUrl, machine.id.raw, leader, observe, database => Stream.exec(prepare) ++ body(database))

  private[runtime] def heed(decision: Decision, segments: CoreSegments[IO], tagDefs: List[TagDef]): IO[Unit] =
    val write = decision.applyTo(segments, tagDefs, profile.tagging)
    val scoped = decision.machineId.fold(write)(machine => segments.atRevision(machine)(write))
    scoped.handleErrorWith:
      case _: IllegalArgumentException => IO.unit
      case error => IO.raiseError(error)

  private def decisionStream(config: AppConfig, segments: CoreSegments[IO], owners: Ref[IO, Map[String, Long]],
      resilient: Boolean = false)
      : Stream[IO, Unit] =
    if !config.leaseHeld then Stream.empty
    else
      val byMachine = config.machines.map(m => m.id -> m).toMap
      val source = StompDecisions(config.connectivity.rabbitmq)
      val apply = source.consume: decision =>
        val target = decision.machineId.flatMap(byMachine.get)
        target.filter(_.mode.isEmpty).fold(IO.unit): machine =>
          owners.get.flatMap: current =>
            ProcessingApplication.applyOwnedDecision(
              config.leaseUrl.isEmpty || current.contains(machine.id.raw), source.predeclared, machine.id.raw
            )(heed(decision, segments, machine.tags))
      if resilient || source.predeclared then
        ProcessingApplication.keepRunning(apply, error =>
          Logger[IO].error(error)("Retrying operator decisions subscription"), 2.seconds)
      else apply

private[runtime] object ProcessingApplication:
  def applyOwnedDecision(owned: Boolean, predeclared: Boolean, machine: String)(write: => IO[Unit]): IO[Unit] =
    if owned then write
    else IO.raiseWhen(predeclared)(IllegalStateException(s"No active decision writer for $machine"))

  def keepRunning[A](task: Stream[IO, A], report: Throwable => IO[Unit], delay: FiniteDuration): Stream[IO, A] =
    task.handleErrorWith(error =>
      Stream.exec(report(error) *> IO.sleep(delay)) ++ keepRunning(task, report, delay))
