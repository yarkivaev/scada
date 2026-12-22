package scada.processing.infra.stomp

import cats.effect.{Deferred, IO, Resource}
import cats.effect.std.Semaphore
import cats.syntax.all.*
import munit.CatsEffectSuite

import java.io.{BufferedReader, IOException, InputStream, OutputStream, StringReader}
import java.net.{InetAddress, ServerSocket, Socket, SocketTimeoutException}
import java.util.concurrent.{CountDownLatch, TimeoutException}
import scala.concurrent.duration.*

final class StompConnectionSpec extends CatsEffectSuite:
  test("concurrent confirmed publishes do not share a pending receipt"):
    Resource.fromAutoCloseable(IO.blocking(ServerSocket(0, 1, InetAddress.getLoopbackAddress))).use: server =>
      Deferred[IO, Unit].flatMap: firstReceived =>
        val broker = Resource.fromAutoCloseable(IO.blocking(server.accept())).use: socket =>
          for
            _ <- read(socket.getInputStream)
            _ <- write(socket, "CONNECTED\nversion:1.2\n\n")
            first <- read(socket.getInputStream)
            _ <- firstReceived.complete(())
            early <- IO.blocking:
              socket.setSoTimeout(300)
              try socket.getInputStream.read() != -1
              catch case _: SocketTimeoutException => false
              finally socket.setSoTimeout(0)
            _ <- IO(assert(!early, "A second SEND raced the first confirmed SEND"))
            _ <- IO(assert(first.contains("receipt:first")))
            _ <- write(socket, "RECEIPT\nreceipt-id:first\n\n")
            second <- read(socket.getInputStream)
            _ <- IO(assert(second.contains("receipt:second")))
            _ <- write(socket, "RECEIPT\nreceipt-id:second\n\n")
            _ <- read(socket.getInputStream)
          yield ()
        val producer = StompConnection.open(
          server.getInetAddress.getHostAddress, server.getLocalPort, "/", "test", "test"
        ).use: connection =>
          def send(id: String) = connection.send(StompFrame("SEND", Map("receipt" -> id), "event"))
          (send("first"), firstReceived.get *> send("second")).parTupled.void
        (broker, producer).parTupled.timeout(8.seconds).void

  test("a publication batch sends all frames and accepts confirmations in either order"):
    Resource.fromAutoCloseable(IO.blocking(ServerSocket(0, 1, InetAddress.getLoopbackAddress))).use: server =>
      val broker = Resource.fromAutoCloseable(IO.blocking(server.accept())).use: socket =>
        IO.blocking(socket.setSoTimeout(1000)) *>
          (for
            _ <- read(socket.getInputStream)
            _ <- write(socket, "CONNECTED\nversion:1.2\n\n")
            first <- read(socket.getInputStream)
            second <- read(socket.getInputStream)
            _ <- IO(assert(first.contains("receipt:first") && second.contains("receipt:second")))
            _ <- write(socket, "RECEIPT\nreceipt-id:second\n\n")
            _ <- write(socket, "RECEIPT\nreceipt-id:first\n\n")
            _ <- read(socket.getInputStream)
          yield ())
      val producer = StompConnection.open(
        server.getInetAddress.getHostAddress, server.getLocalPort, "/", "test", "test"
      ).use: connection =>
        connection.sendAll(Vector("first", "second").map(id => StompFrame("SEND", Map("receipt" -> id), "event")))
      (broker, producer).parTupled.timeout(5.seconds).void

  test("a blocked output write times out and closes its socket"):
    val closed = CountDownLatch(1)
    val socket = new Socket:
      override def close(): Unit = closed.countDown()
    val output = new OutputStream:
      override def write(byte: Int): Unit =
        closed.await()
        throw IOException("socket closed")
    for
      permit <- Semaphore[IO](1)
      link = StompConnection(socket, output, BufferedReader(StringReader("")), permit, 100.millis)
      result <- link.send(StompFrame("SEND", Map("receipt" -> "stalled"), "event")).attempt.timeout(3.seconds)
    yield
      assert(result.left.toOption.exists(_.isInstanceOf[TimeoutException]))
      assertEquals(closed.getCount, 0L)

  private def read(input: InputStream): IO[String] = IO.blocking:
    val result = StringBuilder()
    var byte = input.read()
    while byte >= 0 && byte != 0 do
      result.append(byte.toChar)
      byte = input.read()
    result.toString

  private def write(socket: Socket, frame: String): IO[Unit] = IO.blocking:
    socket.getOutputStream.write((frame + "\u0000").getBytes(java.nio.charset.StandardCharsets.UTF_8))
    socket.getOutputStream.flush()
