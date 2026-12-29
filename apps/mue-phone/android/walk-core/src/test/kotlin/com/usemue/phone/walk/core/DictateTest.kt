package com.usemue.phone.walk.core

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// A spoken reply stays open across long pauses and recognizer hiccups: only play/pause (send), next (cancel) or the
// five-minute ceiling (send) end it. `Hearing` and `Retries` are what the app's `Ears` runs each recognizer session with.

class DictateTest {
    private val transient = listOf(8, 5, 3, 11, 2, 1, 4, 10, 14, 99) // busy, client, audio, disconnected, network, …, unknown

    /** What happens in these tests: a recognizer session ends, or a key is pressed while `stretch` waits to restart. */
    private sealed interface Step {
        data class Ends(val end: SessionEnd) : Step
        data class Press(val key: Key) : Step
    }
    private fun heard(text: String, ms: Long = 4_000) = Step.Ends(SessionEnd(text, ms))
    private fun error(code: Int, heard: String = "", ms: Long = 50) = Step.Ends(SessionEnd(heard, ms, code))
    private fun key(key: Key, heard: String = "") = Step.Ends(SessionEnd(heard, 0, key = key))

    /** `dictate` over `stretch` (what the app's `Ears.segment` runs) with scripted steps, on a fake clock; the waits it asks for are kept in `waits`. */
    private class Script(steps: List<Step>, onDevice: Boolean = true, regular: Boolean = true) {
        val left = ArrayDeque(steps)
        val retries = Retries(onDevice, regular)
        val waits = mutableListOf<Long>()
        val used = mutableListOf<String>()
        var clock = 0L

        suspend fun run(): Recording = dictate(now = { clock }) { _ ->
            stretch(retries, { onDevice ->
                used += if (onDevice) "on-device" else "regular"
                val end = (left.removeFirst() as Step.Ends).end
                clock += end.ms
                end
            }) { ms ->
                waits += ms
                val press = left.firstOrNull() as? Step.Press
                if (press != null) left.removeFirst() else clock += ms
                press?.key
            }
        }
    }

    @Test fun `long pauses and empty stretches keep the recording open until play-pause`() = runBlocking<Unit> {
        // Four minutes of thinking (silence: no match and speech timeouts) in the middle of a sentence.
        val silence = List(60) { error(if (it % 2 == 0) RecognizerError.NO_MATCH else RecognizerError.SPEECH_TIMEOUT, ms = 4_000) }
        val s = Script(listOf(heard("the ID that")) + silence + heard("") + heard("we keep") + key(Key.TAP, "for the pairing"))
        assertEquals(Recording.Said("the ID that we keep for the pairing"), s.run())
        assertTrue(s.left.isEmpty())
        assertTrue("never restarted at once", s.waits.all { it >= RESTART_MS })
    }

    @Test fun `transient recognizer errors back off and recover without sending`() = runBlocking<Unit> {
        val errors = transient.map { error(it) }
        val s = Script(listOf(heard("is the ID that")) + errors + heard("the phone sends") + key(Key.TAP), onDevice = false)
        assertEquals(Recording.Said("is the ID that the phone sends"), s.run())
        // 300, 600, then 1 s again and again: never given up on.
        assertEquals(listOf(RESTART_MS, 300L, 600L) + List(transient.size - 2) { 1_000L } + RESTART_MS, s.waits)
    }

    @Test fun `words heard before an error in the same session are kept`() = runBlocking<Unit> {
        val s = Script(listOf(error(8, heard = "first half"), key(Key.TAP, "second half")), onDevice = false)
        assertEquals(Recording.Said("first half second half"), s.run())
    }

    @Test fun `the on-device recognizer failing again and again gives way to the regular one`() = runBlocking<Unit> {
        val s = Script(listOf(error(5), error(8), error(11), heard("still here"), key(Key.TAP)))
        assertEquals(Recording.Said("still here"), s.run())
        assertEquals(listOf("on-device", "on-device", "on-device", "regular", "regular"), s.used)
        // Without a regular recognizer, it keeps trying the on-device one.
        val alone = Script(List(5) { error(5) } + key(Key.TAP, "made it"), regular = false)
        assertEquals(Recording.Said("made it"), alone.run())
        assertEquals(List(6) { "on-device" }, alone.used)
    }

    @Test fun `a silence or a good session resets the backoff`() {
        val r = Retries(onDevice = false, regularAvailable = true)
        assertEquals(Recovery.Restart(300), r.failed(5, 50))
        assertEquals(Recovery.Restart(600), r.failed(5, 50))
        assertEquals(Recovery.Restart(RESTART_MS), r.failed(RecognizerError.NO_MATCH, 3_000))
        assertEquals(Recovery.Restart(300), r.failed(3, 50))
        assertEquals(Recovery.Restart(RESTART_MS), r.ended(heard = true, ms = 100))
        assertEquals(Recovery.Restart(300), r.failed(3, 50))
        // A session that ends at once with nothing heard waits longer, so it doesn't spin.
        assertEquals(Recovery.Restart(QUICK_RESTART_MS), r.ended(heard = false, ms = 200))
        assertEquals(Recovery.Restart(QUICK_RESTART_MS), r.failed(RecognizerError.SPEECH_TIMEOUT, 200))
    }

    @Test fun `only a missing permission or language ends a recording`() = runBlocking<Unit> {
        val r = Retries(onDevice = true, regularAvailable = true)
        assertEquals(Recovery.Restart(RESTART_MS), r.failed(RecognizerError.LANGUAGE_UNAVAILABLE, 50))
        assertFalse(r.onDevice)
        assertEquals(Recovery.Broken("Speech recognition isn't available for this language. Nothing was sent."), r.failed(RecognizerError.LANGUAGE_NOT_SUPPORTED, 50))
        assertEquals(Recovery.Broken("The app needs the microphone permission. Open it to allow it."), r.failed(RecognizerError.INSUFFICIENT_PERMISSIONS, 50))
        val nothing = Script(listOf(error(RecognizerError.INSUFFICIENT_PERMISSIONS)))
        assertEquals(Recording.Failed("The app needs the microphone permission. Open it to allow it."), nothing.run())
    }

    @Test fun `next cancels a long recording and drops everything heard`() = runBlocking<Unit> {
        val s = Script(listOf(heard("one"), error(RecognizerError.NO_MATCH), error(8, heard = "two"), key(Key.PREV, "three"), key(Key.NEXT, "four")))
        assertEquals(Recording.Cancelled, s.run())
    }

    @Test fun `the five-minute ceiling sends what was heard`() = runBlocking<Unit> {
        val s = Script(listOf(heard("a thought")) + List(200) { error(RecognizerError.NO_MATCH, ms = 4_000) })
        assertEquals(Recording.Said("a thought"), s.run())
        assertTrue(s.clock >= DICTATE_MAX_MS)
        assertTrue(s.left.isNotEmpty())
    }

    @Test fun `a key while it waits to restart ends the stretch as if it came during the session`() = runBlocking<Unit> {
        val tap = Script(listOf(heard("one"), heard("two"), Step.Press(Key.TAP), heard("never")))
        assertEquals(Recording.Said("one two"), tap.run())
        assertEquals(listOf(heard("never")), tap.left.toList())
        val next = Script(listOf(error(8, heard = "half"), Step.Press(Key.NEXT)), onDevice = false)
        assertEquals(Recording.Cancelled, next.run())
        assertEquals(listOf(300L), next.waits)
        // Previous keeps listening.
        val prev = Script(listOf(heard("one"), Step.Press(Key.PREV), heard("two"), key(Key.TAP)))
        assertEquals(Recording.Said("one two"), prev.run())
        assertTrue(prev.left.isEmpty())
    }

    @Test fun `a broken recognizer after words were heard sends them`() = runBlocking<Unit> {
        val why = "The app needs the microphone permission. Open it to allow it."
        // One segmented session heard it all, then broke: its words still go.
        val one = Script(listOf(error(RecognizerError.INSUFFICIENT_PERMISSIONS, heard = "the whole reply")))
        assertEquals(Recording.Said("the whole reply", interrupted = why), one.run())
        val later = Script(listOf(heard("first"), error(RecognizerError.LANGUAGE_NOT_SUPPORTED, heard = "second")), onDevice = false)
        assertEquals(Recording.Said("first second", interrupted = "Speech recognition isn't available for this language. Nothing was sent."), later.run())
        assertTrue(later.left.isEmpty())
    }

    @Test fun `segments, partials and a final result each count once`() {
        fun heard(f: Hearing.() -> Unit) = Hearing().apply(f).text()
        // A segmented session: segments in order, each one's partials dropped when it comes.
        assertEquals("is the ID that we keep", heard { partial("is the"); partial("is the ID that"); segment("is the ID that"); partial("we"); segment(" we keep ") })
        // A key stops it mid-segment: the partial counts.
        assertEquals("is the ID that we", heard { segment("is the ID that"); partial("we") })
        // Empty segments add nothing.
        assertEquals("one two", heard { segment("one"); segment(" "); segment("two") })
        // A plain session: the final result, or its last partial when none comes.
        assertEquals("ship it", heard { partial("ship"); final("ship it") })
        assertEquals("ship", heard { partial("ship"); final("") })
        // A final result after segments: the whole session again, the last segment again, or new words.
        assertEquals("one two", heard { segment("one"); segment("two"); final("one two") })
        assertEquals("one two", heard { segment("one"); segment("two"); final("two") })
        assertEquals("one two three", heard { segment("one"); segment("two"); final("three") })
        // A repeated word in a new segment is kept.
        assertEquals("no no", heard { segment("no"); partial("no") })
        assertEquals("", heard { })
    }
}
