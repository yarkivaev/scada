package scada.processing.runtime

import cats.effect.IO
import fs2.Stream
import io.yarkivaev.segmentation.Reading
import scada.processing.core.{Decision, MachineConfig}
import scada.processing.infra.config.{AliasMapping, AppConfig}
import scada.processing.infra.stomp.{StompMachineDecisions, StompReadings}

/** The shared transport for a profile using a durable per-machine queue. */
final class DurableMachineInput(config: AppConfig, machine: MachineConfig, queue: String):
  def decisions: Stream[IO, Decision] =
    StompMachineDecisions(config.connectivity.rabbitmq, queue + ".decisions", machine.id).subscribe

  def readings(aliases: List[AliasMapping], seeding: Option[Seeding])(ready: IO[Unit]): Stream[IO, (Reading, IO[Unit])] =
    val live = StompReadings(config.connectivity.rabbitmq, queue, aliases).subscribeDurable
    seeding.fold(live)(_.seedDurable(machine, aliases, live, ready))


  def run(aliases: List[AliasMapping], seeding: Option[Seeding])(
      process: (IO[Unit] => Stream[IO, (Reading, IO[Unit])], Stream[IO, Decision], Boolean) => IO[Unit]
  ): Stream[IO, Unit] =
    Stream.eval(process(readings(aliases, seeding), decisions, seeding.isDefined))
