package com.usemue.phone.probe.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeechTrackerTest {
    private val rate = 16000

    @Test fun startIsReportedOnceWhenSpeechBegins() {
        val t = SpeechTracker(rate)
        assertTrue(t.onWindow(32, 512, false, emptyList()).isEmpty())
        assertEquals(listOf(SpeechEvent.Start(audioMs = 64, atMs = 70)), t.onWindow(70, 1024, true, emptyList()))
        assertTrue(t.onWindow(100, 1536, true, emptyList()).isEmpty())
    }

    @Test fun endCarriesAudioTimesAndDetectionLatency() {
        val t = SpeechTracker(rate)
        t.onWindow(500, 8000, true, emptyList())
        // Speech from 0.5 s to 2.0 s of audio, reported at 2.4 s on the clock.
        val events = t.onWindow(2400, 36000, false, listOf(Segment(startSample = 8000, length = 24000)))
        val end = events.single() as SpeechEvent.End
        assertEquals(500, end.audioStartMs)
        assertEquals(2000, end.audioEndMs)
        assertEquals(1500, end.durationMs)
        assertEquals(400, end.latencyMs)
        assertEquals(1, t.segments)
        assertEquals(1500, t.speechMs)
    }

    @Test fun everySegmentCountsAsATriggerInASilenceRun() {
        val t = SpeechTracker(rate)
        t.onWindow(1000, 16000, true, emptyList())
        t.onWindow(1500, 24000, false, listOf(Segment(12000, 4800)))
        t.onWindow(9000, 144000, true, emptyList())
        val events = t.onWindow(9600, 153600, true, listOf(Segment(140000, 8000)))
        assertEquals(1, events.size)
        assertEquals(2, t.segments)
        assertEquals(300 + 500, t.speechMs)
    }

    @Test fun recorderBacklogIsTakenOffTheAudioClock() {
        // 200 ms (3200 samples) were already buffered when t0 was taken. True speech: 0.5 s to 1.5 s after t0,
        // reported at 1.9 s on the clock, so the true detection delay is 400 ms.
        val backlog = 3200L
        val t = SpeechTracker(AudioClock(rate, backlogSamples = backlog))
        val end = t.onWindow(1900, backlog + 30400, false, listOf(Segment(startSample = backlog + 8000, length = 16000)))
            .single() as SpeechEvent.End
        assertEquals(500, end.audioStartMs)
        assertEquals(1500, end.audioEndMs)
        assertEquals(400, end.latencyMs)
        // Counting the backlog as if it started at t0 would read 200 ms too low.
        assertEquals(200, SpeechTracker(rate).onWindow(1900, 0, false, listOf(Segment(backlog + 8000, 16000)))
            .filterIsInstance<SpeechEvent.End>().single().latencyMs)
    }

    @Test fun samplesCapturedBeforeT0AreNegative() {
        val c = AudioClock(rate, backlogSamples = 3200)
        assertEquals(200, c.backlogMs)
        assertEquals(-200, c.toMs(0))
        assertEquals(-1, c.toMs(3199))
        assertEquals(0, c.toMs(3200))
        assertEquals(0, AudioClock(rate).backlogMs)
    }

    @Test fun speechStartingAgainAfterAnEndIsANewStart() {
        val t = SpeechTracker(rate)
        t.onWindow(100, 1600, true, emptyList())
        t.onWindow(900, 14400, false, listOf(Segment(0, 9600)))
        val again = t.onWindow(1200, 19200, true, emptyList())
        assertEquals(listOf(SpeechEvent.Start(1200, 1200)), again)
    }
}
