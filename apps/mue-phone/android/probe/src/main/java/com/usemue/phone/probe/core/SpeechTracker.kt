package com.usemue.phone.probe.core

/** A speech segment as the VAD hands it back: its first sample and its length, in samples. */
data class Segment(val startSample: Long, val length: Int)

sealed interface SpeechEvent {
    /** The VAD started reporting speech. [audioMs] is where the run's audio was then; [atMs] is the clock. */
    data class Start(val audioMs: Long, val atMs: Long) : SpeechEvent

    /** A finished segment. [latencyMs] is how long after the speech ended (in the audio) the VAD said so. */
    data class End(val audioStartMs: Long, val audioEndMs: Long, val atMs: Long) : SpeechEvent {
        val latencyMs: Long get() = atMs - audioEndMs
        val durationMs: Long get() = audioEndMs - audioStartMs
    }
}

/**
 * Puts recorder samples on the run clock (ms since the run's t0). A recorder hands back audio it has already
 * buffered: if [backlogSamples] samples were captured and waiting when t0 was taken, sample n (counted from
 * the first one read after t0) was captured (n - backlog) / rate after t0, not n / rate.
 */
data class AudioClock(val sampleRate: Int, val backlogSamples: Long = 0) {
    fun toMs(samples: Long): Long = Math.floorDiv((samples - backlogSamples) * 1000, sampleRate.toLong())

    val backlogMs: Long get() = backlogSamples * 1000 / sampleRate
}

/**
 * Turns the VAD's per-window output into start/end events with timings. All times are ms since the run
 * started, so the audio clock and the wall clock can be compared: the difference is the detection delay.
 */
class SpeechTracker(private val clock: AudioClock) {
    constructor(sampleRate: Int) : this(AudioClock(sampleRate))

    private var detected = false
    var segments = 0
        private set
    var speechMs = 0L
        private set

    fun onWindow(atMs: Long, samplesSoFar: Long, speechDetected: Boolean, popped: List<Segment>): List<SpeechEvent> {
        val events = mutableListOf<SpeechEvent>()
        if (speechDetected && !detected) events += SpeechEvent.Start(toMs(samplesSoFar), atMs)
        detected = speechDetected
        for (s in popped) {
            val end = SpeechEvent.End(toMs(s.startSample), toMs(s.startSample + s.length), atMs)
            segments++
            speechMs += end.durationMs
            events += end
        }
        return events
    }

    private fun toMs(samples: Long): Long = clock.toMs(samples)
}
