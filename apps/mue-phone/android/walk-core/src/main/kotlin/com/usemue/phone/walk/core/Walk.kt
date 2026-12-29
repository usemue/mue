package com.usemue.phone.walk.core

// The walk's small pieces, kept out of the Android service so they are tested here: the earbud keys, a recording made
// of several stretches of speech, which server's leads the screen lists, and what to say after a flush of the outbox.

/** The earbud keys: play/pause (tap), next and previous. */
enum class Key { TAP, NEXT, PREV }

/** How a spoken line ended: read to its end, failed (a text-to-speech error), or stopped by an earbud key. */
enum class Spoken { DONE, FAILED, TAP, NEXT, PREV }

/** What a recording came to. */
sealed interface Recording {
    /** Words to send; `interrupted`: the recognizer broke first (why), so they are what was heard until then. */
    data class Said(val text: String, val interrupted: String? = null) : Recording
    /** Play/pause ended it, but nothing was heard. */
    data object Empty : Recording
    /** Next ended it: nothing is sent. */
    data object Cancelled : Recording
    /** The phone could not record (`why` says so), and nothing was heard: nothing is sent. */
    data class Failed(val why: String) : Recording
}

/** One stretch of the speech recognizer, from its start to a pause or a key. */
sealed interface Segment {
    /** The recognizer stopped at a pause in the speech: what it heard (empty when it heard nothing). */
    data class Pause(val text: String) : Segment
    /** A key stopped it: what it had heard by then. */
    data class Stopped(val key: Key, val text: String) : Segment
    /**
     * The recognizer can't go on (no permission, no recognizer for the language): never a pause or a transient error.
     * `text`: what its last session heard before it broke, kept like a pause's.
     */
    data class Broken(val why: String, val text: String = "") : Segment
}

/** The longest a recording runs: then it is sent as if play/pause was pressed. */
const val DICTATE_MAX_MS = 5 * 60_000L

/**
 * What one recognizer session heard, from its callbacks: the segments of a segmented session (Android 13+), the
 * final result of a plain one, and the partial result of the words not final yet (it counts when no final result
 * comes, as when a key stops the recognizer). Each word counts once: a partial is dropped when its segment comes,
 * and a final result that repeats the segments (all of them, or the last) is not added to them.
 */
class Hearing {
    private val segments = mutableListOf<String>()
    private var partial = ""
    private var final = ""

    fun partial(text: String) { text.trim().takeIf { it.isNotEmpty() }?.let { partial = it } }

    fun segment(text: String) {
        text.trim().takeIf { it.isNotEmpty() }?.let(segments::add)
        partial = ""
    }

    fun final(text: String) { final = text.trim() }

    /** All it heard, in order (empty when nothing). */
    fun text(): String {
        val said = segments.joinToString(" ")
        val tail = when {
            final.isEmpty() -> partial
            said.isNotEmpty() && final.startsWith(said) -> return final // a final result of the whole session
            said.endsWith(final) -> "" // the last segment again
            else -> final
        }
        return listOf(said, tail).filter { it.isNotEmpty() }.joinToString(" ")
    }
}

/** Android's recognizer errors (SpeechRecognizer.ERROR_*) that the walk tells apart; any other is transient. */
object RecognizerError {
    const val SPEECH_TIMEOUT = 6
    const val NO_MATCH = 7
    const val INSUFFICIENT_PERMISSIONS = 9
    const val LANGUAGE_NOT_SUPPORTED = 12
    const val LANGUAGE_UNAVAILABLE = 13
}

/** What to do after a recognizer session ended. */
sealed interface Recovery {
    /** Start the recognizer again after `afterMs`: the one `Retries.onDevice` says. */
    data class Restart(val afterMs: Long) : Recovery
    /** It can't go on: the recording ends (see `Segment.Broken`). */
    data class Broken(val why: String) : Recovery
}

/** The pause before the recognizer starts again after a session ended at a pause, so the mic isn't torn down and made again at once. */
const val RESTART_MS = 200L
/** After a session that ended within `QUICK_END_MS` of its start with nothing heard, a longer pause, so it doesn't spin. */
const val QUICK_END_MS = 1_000L
const val QUICK_RESTART_MS = 500L
/** The backoff after transient errors in a row: then the last one, again and again, until the recording ends. */
val BACKOFF_MS = listOf(300L, 600L, 1_000L)
/** Transient errors in a row on the on-device recognizer before the regular one is used instead (when there is one). */
const val ON_DEVICE_TRIES = 3

/**
 * When the recognizer starts again. A pause, silence and a transient error (busy, client, audio, network, server, too
 * many requests, any unknown code) never end a recording: the recognizer starts again, after a growing pause while
 * errors come in a row; on-device, after `ON_DEVICE_TRIES` of them, the regular recognizer takes over if the phone
 * has one. Only what can't change while recording ends it: no microphone permission, or a language no recognizer has.
 */
class Retries(onDevice: Boolean, private val regularAvailable: Boolean) {
    /** Whether the on-device recognizer is the one to use. */
    var onDevice = onDevice
        private set
    private var errors = 0

    /** The session ended at a pause or a key (`heard` anything or not), after `ms`. */
    fun ended(heard: Boolean, ms: Long): Recovery.Restart {
        errors = 0
        return Recovery.Restart(if (!heard && ms < QUICK_END_MS) QUICK_RESTART_MS else RESTART_MS)
    }

    /** The session ended with Android's error `code`, after `ms`. */
    fun failed(code: Int, ms: Long): Recovery = when (code) {
        RecognizerError.NO_MATCH, RecognizerError.SPEECH_TIMEOUT -> ended(heard = false, ms = ms)
        RecognizerError.INSUFFICIENT_PERMISSIONS -> Recovery.Broken("The app needs the microphone permission. Open it to allow it.")
        RecognizerError.LANGUAGE_NOT_SUPPORTED, RecognizerError.LANGUAGE_UNAVAILABLE ->
            if (onDevice && regularAvailable) regular(RESTART_MS)
            else Recovery.Broken("Speech recognition isn't available for this language. Nothing was sent.")
        else -> {
            val wait = BACKOFF_MS[minOf(errors, BACKOFF_MS.size - 1)]
            if (++errors >= ON_DEVICE_TRIES && onDevice && regularAvailable) regular(wait) else Recovery.Restart(wait)
        }
    }

    private fun regular(afterMs: Long): Recovery.Restart {
        onDevice = false
        errors = 0
        return Recovery.Restart(afterMs)
    }
}

/**
 * How one recognizer session ended: by itself (`code` null: at a pause, its results or the end of a segmented
 * session), with Android's error `code`, or stopped by `key`; `heard`: what it heard, `ms`: how long it ran.
 */
data class SessionEnd(val heard: String, val ms: Long, val code: Int? = null, val key: Key? = null)

/**
 * One stretch of speech: `session` runs one recognizer session (on-device or not, as `retries` says), then `retries`
 * says what comes next. A key stops the stretch with what was heard; a broken recognizer ends it with what was heard;
 * else it waits as asked before the next session (`wait` returns a key pressed meanwhile, which ends the stretch as
 * if it came during the session) and returns a pause. The app's `Ears` runs it over Android's recognizer.
 */
suspend fun stretch(retries: Retries, session: suspend (onDevice: Boolean) -> SessionEnd, wait: suspend (ms: Long) -> Key?): Segment {
    val s = session(retries.onDevice)
    if (s.key != null) {
        retries.ended(heard = true, ms = s.ms)
        return Segment.Stopped(s.key, s.heard)
    }
    return when (val r = if (s.code == null) retries.ended(s.heard.isNotEmpty(), s.ms) else retries.failed(s.code, s.ms)) {
        is Recovery.Broken -> Segment.Broken(r.why, s.heard)
        is Recovery.Restart -> wait(r.afterMs)?.let { Segment.Stopped(it, s.heard) } ?: Segment.Pause(s.heard)
    }
}

/**
 * A reply in as many stretches as it takes: Android's recognizer may stop at each pause, so on a pause it is started
 * again and what it heard is kept, until play/pause (send what was heard, or nothing if nothing was) or next (cancel).
 * Previous keeps listening. `segment` runs one stretch, given the time left before `maxMs`; past it, what was heard
 * is sent. Only a broken recognizer (`Segment.Broken`: no permission, no recognizer for the language, see `Retries`)
 * ends it otherwise: what was heard before, and by its last session, is kept and sent (it fails only with nothing heard).
 */
suspend fun dictate(now: () -> Long = System::currentTimeMillis, maxMs: Long = DICTATE_MAX_MS, segment: suspend (leftMs: Long) -> Segment): Recording {
    val parts = mutableListOf<String>()
    val end = now() + maxMs
    fun keep(text: String) { text.trim().takeIf { it.isNotEmpty() }?.let(parts::add) }
    fun done() = if (parts.isEmpty()) Recording.Empty else Recording.Said(parts.joinToString(" "))
    while (true) {
        val left = end - now()
        if (left <= 0) return done()
        when (val s = segment(left)) {
            is Segment.Pause -> keep(s.text)
            is Segment.Stopped -> {
                if (s.key == Key.NEXT) return Recording.Cancelled
                keep(s.text)
                if (s.key == Key.TAP) return done()
            }
            is Segment.Broken -> {
                keep(s.text)
                return if (parts.isEmpty()) Recording.Failed(s.why) else Recording.Said(parts.joinToString(" "), interrupted = s.why)
            }
        }
    }
}

/** What is said when a recording broke off and what was heard so far went. */
const val MIC_STOPPED = "The mic stopped early, so I sent what I heard so far."

/**
 * A refused reply, as said or shown: `mine` when it is the one the member just made (not one queued earlier), `words`
 * to show what it said (a typed reply, so it isn't lost).
 */
fun refusal(r: Flushed.Refused, mine: Boolean, words: Boolean = false): String =
    "${r.pending.server} refused ${if (mine) "that" else "a queued"} reply${if (words) " (\"${r.pending.text}\")" else ""}: ${r.why}"

/**
 * What to say after a flush of the outbox; `live` is a reply the member just made (the others were queued earlier),
 * `early` when its recording broke off. Typed replies are left out by the caller: they are never said.
 */
fun flushSay(results: List<Flushed>, live: String?, early: Boolean = false): List<String> {
    val say = mutableListOf<String>()
    val sentEarlier = results.count { it is Flushed.Sent && it.pending.id != live }
    for (r in results) {
        val mine = r.pending.id == live
        when (r) {
            is Flushed.Sent -> if (mine) say += if (early) MIC_STOPPED else "Sent."
            is Flushed.Held -> if (mine) say += (if (early) "The mic stopped early. " else "") + if (r.unpaired) "${r.pending.server} signed this phone out. I'll keep the reply until you pair it again."
                else "I can't reach ${r.pending.server} right now. I'll send it when it's back."
            is Flushed.Refused -> say += refusal(r, mine)
        }
    }
    if (sentEarlier > 0) say += if (sentEarlier == 1) "One queued reply was sent." else "$sentEarlier queued replies were sent."
    return say
}
