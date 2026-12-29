package com.usemue.phone.probe.core

import org.junit.Assert.assertEquals
import org.junit.Test

class RoundsTest {
    @Test fun oddCountUsesTheMiddleValue() {
        assertEquals(RoundSummary(3, 0, 100, 300, 900), Rounds.summarize(listOf(900, 100, 300)))
    }

    @Test fun evenCountAveragesTheTwoMiddleValues() {
        assertEquals(RoundSummary(4, 0, 100, 250, 400), Rounds.summarize(listOf(400, 100, 300, 200)))
    }

    @Test fun failedRoundsAreCountedNotTimed() {
        assertEquals(RoundSummary(2, 2, 700, 850, 1000), Rounds.summarize(listOf(null, 1000, null, 700)))
    }

    @Test fun allFailed() {
        val s = Rounds.summarize(listOf(null, null))
        assertEquals(RoundSummary(0, 2, null, null, null), s)
        assertEquals("ok=0 failed=2 min=- median=- max=-", s.toString())
    }
}
