package scada.processing.runtime

import cats.effect.{IO, Ref}
import io.circe.parser.parse
import io.yarkivaev.streamworker.{OutputId, OutputScope, TaskIdentity}
import munit.CatsEffectSuite
import scada.processing.infra.stomp.{StompFrame, StompSender}

final class BrokerTimelinePublisherSpec extends CatsEffectSuite:
  private val destination = "/exchange/timeline-commands"
  private val payload = """{"machine":"line-1","type":"segment","duration":0}"""

  test("publishes persistent commands with receipts and stable processor output identities"):
    val task = TaskIdentity("line-1", "observations", "live")
    val first = OutputId(task, 5L, 0)
    val next = OutputId(task, 6L, 0)
    val reordered = """{"duration":0,"type":"segment","machine":"line-1"}"""
    for
      scope <- OutputScope.create
      frames <- Ref.of[IO, Vector[StompFrame]](Vector.empty)
      sender = new StompSender:
        def send(frame: StompFrame): IO[Unit] = frames.update(_ :+ frame)
      publisher = BrokerTimelinePublisher(sender, destination,
        machine => if machine == "line-1" then IO.pure(Some(8L)) else IO.raiseError(IllegalArgumentException(machine)),
        scope)
      _ <- scope.within(first)(publisher.send(StompFrame.send("/exchange/replica", "", payload)))
      _ <- scope.within(first)(publisher.applyMessage("line-1", parse(reordered).toOption.get))
      _ <- scope.within(next)(publisher.applyMessage("line-1", parse(payload).toOption.get))
      sent <- frames.get
    yield
      assertEquals(sent.size, 3)
      assert(sent.forall(frame => frame.command == "SEND" && frame.headers.get("destination").contains(destination)))
      assert(sent.forall(_.headers.get("persistent").contains("true")))
      assertEquals(sent.flatMap(_.headers.get("receipt")).distinct.size, 3)
      val commands = sent.map(frame => parse(frame.body).toOption.get)
      assertEquals(commands.map(_.mapObject(_.remove("processorOutput"))), Vector.fill(3)(parse(payload).toOption.get))
      val metadata = commands.map(_.hcursor.downField("processorOutput"))
      val ids = metadata.map(_.get[String]("outputId").toOption.get)
      assertEquals(metadata.map(_.get[Long]("generation")), Vector.fill(3)(Right(8L)))
      assertEquals(ids(0), ids(1))
      assertNotEquals(ids(0), ids(2))

  test("keeps unleased command metadata separate from the payload and propagates send failures"):
    val failure = IllegalStateException("broker did not confirm")
    val body = parse("""{"machine":"line-1","type":"segment","processorOutput":{"generation":9}}""").toOption.get
    for
      scope <- OutputScope.create
      sent <- Ref.of[IO, Option[StompFrame]](None)
      sender = new StompSender:
        def send(frame: StompFrame): IO[Unit] = sent.set(Some(frame)) *> IO.raiseError(failure)
      publisher = BrokerTimelinePublisher(sender, destination, _ => IO.pure(None), scope)
      result <- publisher.applyMessage("line-1", body).attempt
      frame <- sent.get
    yield
      assertEquals(result, Left(failure))
      val metadata = parse(frame.get.body).toOption.get.hcursor.downField("processorOutput")
      assert(metadata.get[String]("outputId").exists(_.nonEmpty))
      assert(!metadata.downField("generation").succeeded)

  test("rejects a command whose machine differs from the ownership lookup"):
    for
      scope <- OutputScope.create
      sent <- Ref.of[IO, Boolean](false)
      sender = new StompSender:
        def send(frame: StompFrame): IO[Unit] = sent.set(true)
      publisher = BrokerTimelinePublisher(sender, destination, _ => IO.pure(Some(1L)), scope)
      result <- publisher.applyMessage("line-2", parse(payload).toOption.get).attempt
      published <- sent.get
    yield
      assert(result.left.exists(_.isInstanceOf[IllegalArgumentException]))
      assertEquals(published, false)
