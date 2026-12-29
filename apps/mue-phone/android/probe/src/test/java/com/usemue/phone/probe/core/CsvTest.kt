package com.usemue.phone.probe.core

import org.junit.Assert.assertEquals
import org.junit.Test

class CsvTest {
    @Test fun headerListsEveryColumnOnce() {
        assertEquals(13, Csv.COLUMNS.toSet().size)
        assertEquals(Csv.COLUMNS.joinToString(","), Csv.header())
    }

    @Test fun lineHasOneFieldPerColumnAndEmptyNulls() {
        val line = Csv.line(LogRow("2026-11-22T10:00:00.000Z", 1234, "keys", "key", keycode = 127, keyName = "KEYCODE_MEDIA_PAUSE"))
        assertEquals("2026-11-22T10:00:00.000Z,1234,keys,,,key,127,KEYCODE_MEDIA_PAUSE,,,,,", line)
        assertEquals(Csv.COLUMNS.size, line.split(",").size)
    }

    @Test fun escapesCommasQuotesAndNewlines() {
        assertEquals("plain", Csv.escape("plain"))
        assertEquals("\"a,b\"", Csv.escape("a,b"))
        assertEquals("\"say \"\"hi\"\"\"", Csv.escape("say \"hi\""))
        assertEquals("\"two\nlines\"", Csv.escape("two\nlines"))
    }

    @Test fun numbersArePlainDecimals() {
        assertEquals("0.5", Csv.number(0.5))
        assertEquals("0.00001", Csv.number(0.00001))
        assertEquals("12", Csv.number(12.0))
        assertEquals("0", Csv.number(-0.0000001))
        assertEquals("", Csv.number(Double.NaN))
    }
}
