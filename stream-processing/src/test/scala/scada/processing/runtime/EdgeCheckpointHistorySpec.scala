package scada.processing.runtime

import io.circe.parser.parse
import io.yarkivaev.temporal.{Conflict, History, Observation}
import java.nio.charset.StandardCharsets.UTF_8
import munit.FunSuite

final class EdgeCheckpointHistorySpec extends FunSuite:
  test("preserve the six-channel replay window and deduplication within the checkpoint budget"):
    val channels = Vector("voltage", "current", "power", "cosphi", "step", "source_alive")
    val start = 1796996445283L
    val observations = (0 until 1024).flatMap(index =>
      channels.map(channel =>
        val time = start + 5000L * index
        val value = 17 + index / 139.0
        Observation(s"$channel:$time:$value", channel, time, value)))
    val rejected = observations.head.copy(eventId = "conflicting-retry", value = 0)
    val explicit = observations.last.copy(eventId = "original-device-event")
    val history = (observations.dropRight(1) :+ explicit :+ rejected).foldLeft(History.empty)(_.accept(_, Conflict.first))
    val encoded = EdgeCheckpointHistory.codec(history)
    assert(encoded.noSpaces.getBytes(UTF_8).length < 260 * 1024)
    assertEquals(EdgeCheckpointHistory.codec.decodeJson(encoded), Right(history))

  test("read existing checkpoint histories written with full observations"):
    val legacy = parse("""{"rows":{"17":{"power":{"eventId":"first","channel":"power","time":17,"value":6.0}}},"seen":["first","conflict"]}""").toOption.get
    val history = History.empty.accept(Observation("first", "power", 17L, 6), Conflict.first)
      .accept(Observation("conflict", "power", 17L, 7), Conflict.first)
    assertEquals(EdgeCheckpointHistory.codec.decodeJson(legacy), Right(history))
