package scada.processing.infra.stomp

import cats.effect.{IO, Resource}
import cats.effect.std.Semaphore
import cats.syntax.all.*
import scala.concurrent.duration.*
import java.io.{BufferedReader, InputStreamReader, OutputStream}
import java.net.{InetSocketAddress, Socket, SocketTimeoutException}
import javax.net.ssl.{SSLSocket, SSLSocketFactory}

/**
 * Raw TCP STOMP connection. Sends and receives [[StompFrame]]s over a
 * plain socket. Ownership is scoped by the [[Resource]] returned from
 * [[StompConnection.open]]; the connection is closed with a DISCONNECT
 * frame followed by socket close.
 *
 * The socket uses a short `SO_TIMEOUT` so blocking reads surface
 * periodically and [[receive]] can observe cancellation from the
 * surrounding fiber (plain blocking socket reads ignore
 * `Thread.interrupt`).
 *
 * {{{
 * StompConnection.open(host, port, vhost, login, passcode).use(_.send(frame))
 * }}}
 */
/**
 * Minimal send surface used by [[StompSegments]] so unit tests can
 * supply a recording stub without opening a TCP socket.
 */
trait StompSender:
  def send(frame: StompFrame): IO[Unit]
  def sendAll(frames: Vector[StompFrame]): IO[Unit] = frames.traverse_(send)

/**
 * Send plus receive surface used by [[StompDecisions]] so tests can
 * supply an in-memory session without a TCP socket.
 */
trait StompLink extends StompSender:
  def receive: IO[Option[StompFrame]]

final class StompConnection(
    socket: Socket, output: OutputStream, reader: BufferedReader, confirmation: Semaphore[IO],
    writeTimeout: FiniteDuration = 10.seconds
) extends StompLink:

  def send(frame: StompFrame): IO[Unit] = sendAll(Vector(frame))

  override def sendAll(frames: Vector[StompFrame]): IO[Unit] =
    val ids = frames.flatMap(_.headers.get("receipt"))
    if ids.isEmpty then write(frames).timeout(writeTimeout)
    else
      val receipts = ids.toSet
      IO.raiseUnless(receipts.size == ids.size)(IllegalArgumentException("Duplicate STOMP receipt IDs")) *>
        // Use one reader for the whole batch, including confirmations returned out of order.
        confirmation.permit.use(_ => (write(frames) *> awaitReceipts(receipts)).timeout(writeTimeout))

  private def awaitReceipts(ids: Set[String]): IO[Unit] =
    if ids.isEmpty then IO.unit
    else receive.flatMap:
      case Some(frame) if frame.command == "RECEIPT" =>
        awaitReceipts(frame.headers.get("receipt-id").fold(ids)(ids - _))
      case Some(frame) if frame.command == "ERROR" => IO.raiseError(IllegalStateException(frame.body))
      case Some(_) => awaitReceipts(ids)
      case None => IO.raiseError(IllegalStateException("STOMP closed before receipt"))

  private def write(frames: Vector[StompFrame]): IO[Unit] = IO.async: done =>
    val transfer = IO.blocking:
      output.synchronized:
        frames.foreach(frame => output.write(frame.encode))
        output.flush()
    transfer.attempt.flatMap(result => IO(done(result))).start.map: writer =>
      Some(IO.blocking(socket.close()).attempt.void *> writer.join.void)

  def receive: IO[Option[StompFrame]] =
    def loop(acc: String): IO[Option[StompFrame]] =
      readChunk(acc).flatMap:
        case ReadOutcome.Timeout(partial) => IO.cede *> loop(partial)
        case ReadOutcome.EndOfStream(final0) =>
          IO.pure(if final0.isEmpty then None else StompFrame.decode(final0.dropWhile(c => c == '\n' || c == '\r')))
        case ReadOutcome.FrameEnd(data) =>
          val trimmed = data.dropWhile(c => c == '\n' || c == '\r')
          if trimmed.isEmpty then IO.cede *> loop("") else IO.pure(StompFrame.decode(trimmed))
    loop("")

  private def readChunk(acc: String): IO[ReadOutcome] = IO.blocking:
    val sb = StringBuilder(acc)
    try
      var ch = reader.read()
      if acc.isEmpty && (ch == '\n' || ch == '\r') then ReadOutcome.FrameEnd("")
      else
        while ch != -1 && ch != 0 do
          sb.append(ch.toChar)
          ch = reader.read()
        if ch == -1 then ReadOutcome.EndOfStream(sb.toString) else ReadOutcome.FrameEnd(sb.toString)
    catch case _: SocketTimeoutException => ReadOutcome.Timeout(sb.toString)

  def close: IO[Unit] =
    send(StompFrame.disconnect).attempt.timeoutTo(1.second, IO.pure(Right(()))) *>
      IO.blocking(socket.close())

private enum ReadOutcome:
  case Timeout(partial: String)
  case EndOfStream(partial: String)
  case FrameEnd(data: String)

object StompConnection:
  private val readTimeoutMillis: Int = 250

  def open(host: String, port: Int, vhost: String, login: String, passcode: String,
      tls: Boolean = false): Resource[IO, StompConnection] =
    Resource.make(connect(host, port, vhost, login, passcode, tls))(_.close)

  def connect(host: String, port: Int, vhost: String, login: String, passcode: String,
      tls: Boolean = false): IO[StompConnection] =
    Semaphore[IO](1).flatMap: confirmation =>
      IO.blocking:
        val socket = if tls then SSLSocketFactory.getDefault.createSocket() else Socket()
        try
          socket.connect(InetSocketAddress(host, port), 10000)
          socket.setSoTimeout(10000)
          socket match
            case secured: SSLSocket =>
              val parameters = secured.getSSLParameters
              parameters.setEndpointIdentificationAlgorithm("HTTPS")
              secured.setSSLParameters(parameters)
              secured.startHandshake()
            case _ => ()

          socket.setKeepAlive(true)
          val output = socket.getOutputStream
          val reader = BufferedReader(InputStreamReader(socket.getInputStream, "UTF-8"))
          output.write(StompFrame.connect(vhost, login, passcode).encode)
          output.flush()
          val sb = StringBuilder()
          var ch = reader.read()
          while ch != -1 && ch != 0 do
            sb.append(ch.toChar)
            ch = reader.read()
          if !StompFrame.decode(sb.toString).exists(_.command == "CONNECTED") then
            throw IllegalStateException("RabbitMQ did not accept the STOMP connection")
          socket.setSoTimeout(readTimeoutMillis)
          StompConnection(socket, output, reader, confirmation)
        catch
          case scala.util.control.NonFatal(error) =>
            try socket.close()
            catch case scala.util.control.NonFatal(closeError) => error.addSuppressed(closeError)
            throw error
