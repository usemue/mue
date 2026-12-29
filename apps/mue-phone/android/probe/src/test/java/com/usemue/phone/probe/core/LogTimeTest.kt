package com.usemue.phone.probe.core

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

class LogTimeTest {
    private val toronto = ZoneId.of("America/Toronto") // -05:00 in November
    private val kolkata = ZoneId.of("Asia/Kolkata") // +05:30

    private fun at(s: String) = Instant.parse(s)

    @Test fun fractionalSecondsAreCutToMilliseconds() {
        val t = at("2026-11-22T15:15:30.123456789Z")
        assertEquals("2026-11-22T10:15:30.123-05:00", LogTime.wall(t, toronto))
        assertEquals("10:15:30.123", LogTime.clock(t, toronto))
    }

    @Test fun wholeSecondKeepsItsMilliseconds() {
        val t = at("2026-11-22T15:15:30Z")
        assertEquals("2026-11-22T10:15:30.000-05:00", LogTime.wall(t, toronto))
        assertEquals("10:15:30.000", LogTime.clock(t, toronto))
    }

    @Test fun wholeMinuteKeepsItsSecondsAndMilliseconds() {
        val t = at("2026-11-22T15:15:00Z")
        assertEquals("2026-11-22T10:15:00.000-05:00", LogTime.wall(t, toronto))
        assertEquals("10:15:00.000", LogTime.clock(t, toronto))
    }

    @Test fun utcIsWrittenAsZ() {
        val t = at("2026-11-22T15:15:00Z")
        assertEquals("2026-11-22T15:15:00.000Z", LogTime.wall(t, ZoneOffset.UTC))
        assertEquals("2026-11-22T15:15:00.000Z", LogTime.wall(t, ZoneId.of("UTC")))
        assertEquals("15:15:00.000", LogTime.clock(t, ZoneOffset.UTC))
    }

    @Test fun positiveHalfHourOffset() {
        assertEquals("2026-11-22T20:45:00.000+05:30", LogTime.wall(at("2026-11-22T15:15:00Z"), kolkata))
    }

    @Test fun widthIsFixedForAZone() {
        val instants = listOf(
            "2026-11-22T15:15:30.123456789Z", "2026-11-22T15:15:30Z", "2026-11-22T15:15:00Z",
            "2026-11-22T15:00:00Z", "2026-01-01T00:00:00Z", "2026-11-22T15:15:30.100Z",
        ).map(::at)
        for ((zone, width) in listOf(toronto to 29, kolkata to 29, ZoneOffset.UTC to 24)) {
            for (t in instants) {
                assertEquals("$t in $zone", width, LogTime.wall(t, zone).length)
                assertEquals("$t in $zone", 12, LogTime.clock(t, zone).length)
            }
        }
    }

    @Test fun tailStartsWithTheClockAndTheRow() {
        val t = at("2026-11-22T15:15:00Z")
        val row = LogRow(LogTime.wall(t, toronto), 1234, "vad", "speech_end", state = "earbud/sentence", ms = 412, value = 0.5)
        assertEquals("10:15:00.000 vad/speech_end [earbud/sentence] 412ms v=0.5", Csv.tail(LogTime.clock(t, toronto), row))
    }
}
