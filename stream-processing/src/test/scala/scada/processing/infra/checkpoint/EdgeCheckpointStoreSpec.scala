package scada.processing.infra.checkpoint

import cats.effect.{IO, Resource}
import com.sun.net.httpserver.{HttpExchange, HttpServer}
import io.circe.Json
import io.circe.parser.parse
import io.yarkivaev.streamworker.*
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets.UTF_8
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger
import munit.CatsEffectSuite
import scala.jdk.CollectionConverters.*

final class EdgeCheckpointStoreSpec extends CatsEffectSuite:
  private val task = TaskIdentity("IChT-2", "amqp-classify", "live")
  private val version = ProcessorVersion("classifier/1", "rules", "schema/1")
  private val initial = Checkpoint[Int, String](task, version, 0L, None, 0, Vector.empty)
  private val pending = Output(OutputId(task, 42L, 0), "pending publication")

  private case class Request(path: String, token: String, body: Json)

  private def service(respond: Request => (Int, Json)): Resource[IO, (String, ConcurrentLinkedQueue[Request])] =
    Resource.make(IO.blocking {
      val requests = new ConcurrentLinkedQueue[Request]()
      val server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0)
      server.createContext("/", (exchange: HttpExchange) =>
        try
          val request = Request(exchange.getRequestURI.getPath, exchange.getRequestHeaders.getFirst("Authorization"),
            parse(new String(exchange.getRequestBody.readAllBytes(), UTF_8)).fold(error => throw error, identity))
          requests.add(request)
          val (status, response) = respond(request)
          val bytes = response.noSpaces.getBytes(UTF_8)
          exchange.sendResponseHeaders(status, bytes.length.toLong)
          exchange.getResponseBody.write(bytes)
        finally exchange.close()
      )
      server.start()
      (server, requests)
    })(pair => IO.blocking(pair._1.stop(0))).map: (server, requests) =>
      (s"http://127.0.0.1:${server.getAddress.getPort}", requests)

  private def store(url: String) =
    new EdgeCheckpointStore[Int, String](EdgeCheckpointConfig(url, "service-token", "phase-target", 7L, "boot-uuid"))

  private def status(code: String): (Int, Json) =
    (409, Json.obj("error" -> Json.obj("code" -> Json.fromString(code), "message" -> Json.fromString("rejected"))))

  test("passes authenticated generation and restores the exact pending output identity after a restart"):
    var saved = Json.Null
    service { request =>
      val command = request.path.split("/").last
      if command == "claim" && saved.isNull || command == "commit" then
        saved = request.body.hcursor.downField("checkpoint").focus.get
      val revision = saved.hcursor.downField("revision").focus.get
      command match
        case "commit" => (200, Json.obj("committed" -> Json.True, "revision" -> revision))
        case "renew" => (200, Json.obj("renewed" -> Json.True))
        case "release" => (200, Json.obj("released" -> Json.True))
        case _ => (200, Json.obj("checkpoint" -> saved, "revision" -> revision))
    }.use: (url, requests) =>
      val active = store(url)
      val updated = initial.copy(revision = 1L, position = Some(42L), state = 9, pendingOutputs = Vector(pending))
      for
        claimed <- active.claim(7L, initial)
        _ <- active.commit(7L, 0L, updated)
        _ <- active.renew(task, 7L)
        restored <- store(url).loadCompatible(task, version, 7L)
        _ <- active.release(task, 7L)
      yield
        assertEquals(claimed, initial)
        assertEquals(restored, updated)
        val sent = requests.iterator().asScala.toVector
        assertEquals(sent.map(_.path), Vector("claim", "commit", "renew", "load", "release").map("/v1/edge-checkpoint/" + _))
        assert(sent.forall(_.token == "Bearer service-token"))
        assert(sent.forall(_.body.hcursor.get[Long]("generation") == Right(7L)))
        assert(sent.forall(_.body.hcursor.get[String]("sessionId") == Right("boot-uuid")))
        assert(sent.forall(_.body.hcursor.downField("task").get[String]("machineId") == Right("IChT-2")))
        assertEquals(sent(1).body.hcursor.get[Long]("expectedRevision"), Right(0L))

  test("refuses stale generations and checks the server's commit acknowledgement"):
    service { request =>
      if request.path.endsWith("/load") then status("STALE_OWNERSHIP")
      else (200, Json.obj("committed" -> Json.True, "revision" -> Json.fromLong(0L)))
    }.use: (url, requests) =>
      val active = store(url)
      for
        configured <- active.load(task, 6L).attempt
        rejected <- active.load(task, 7L).attempt
        missingAck <- active.commit(7L, 0L, initial.copy(revision = 1L)).attempt
      yield
        assert(configured.left.toOption.exists(_.isInstanceOf[StaleOwnership]))
        assert(rejected.left.toOption.exists(_.isInstanceOf[StaleOwnership]))
        assert(missingAck.isLeft)
        assertEquals(requests.size(), 2)


  test("retries an uncertain commit with an identical request and surfaces a definitive CAS refusal"):
    val calls = new AtomicInteger(0)
    service { _ =>
      calls.incrementAndGet() match
        case 1 => (503, Json.obj())
        case 2 => (200, Json.obj("committed" -> Json.True, "revision" -> Json.fromLong(1L)))
        case _ => status("CHECKPOINT_CONFLICT")
    }.use: (url, requests) =>
      val active = store(url)
      val update = initial.copy(revision = 1L)
      for
        _ <- active.commit(7L, 0L, update)
        conflict <- active.commit(7L, 0L, update.copy(state = 1)).attempt
      yield
        val sent = requests.iterator().asScala.toVector
        assertEquals(sent.size, 3)
        assertEquals(sent(0).body, sent(1).body)
        assert(conflict.left.toOption.exists(_.isInstanceOf[EdgeCheckpointConflict]))
