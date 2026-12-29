package com.usemue.phone.probe

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaMetadata
import android.media.MediaRecorder
import android.media.ToneGenerator
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.view.KeyEvent
import androidx.core.content.IntentCompat
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import com.usemue.phone.probe.core.AudioClock
import com.usemue.phone.probe.core.Rounds
import com.usemue.phone.probe.core.Segment
import com.usemue.phone.probe.core.Signal
import com.usemue.phone.probe.core.SpeechEvent
import com.usemue.phone.probe.core.SpeechTracker
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * The "Start test" foreground service (mediaPlayback|microphone), started from the screen.
 * It runs the key, route-switch and voice-detection tests. The ring test stops it first (see RingReceiver).
 */
class ProbeService : Service() {
    // A failure in any launch is logged, never allowed to take the process down.
    private val scope = CoroutineScope(
        SupervisorJob() + Dispatchers.Default +
            CoroutineExceptionHandler { _, e -> ProbeLog.log("app", "error", detail = "${e.javaClass.simpleName}: ${e.message}") },
    )
    private lateinit var thread: HandlerThread
    private lateinit var handler: Handler
    private lateinit var audio: AudioManager
    private lateinit var session: MediaSession
    private lateinit var tone: TonePlayer
    private lateinit var bt: BtWatch
    private lateinit var mic: MicRoute
    private var focus: AudioFocusRequest? = null
    private var keyState = "off"
    private var micHold: Job? = null
    private var test: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        thread = HandlerThread("probe").also { it.start() }
        handler = Handler(thread.looper)
        audio = getSystemService(AudioManager::class.java)
        mic = MicRoute(audio)
        tone = TonePlayer(handler)
        bt = BtWatch(this, audio) { handler.post(it) }
        bt.start()
        session = MediaSession(this, "mue-probe").apply {
            setCallback(callback, handler)
            setMetadata(MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, "Mue probe tone").build())
            isActive = true
        }
        publish(PlaybackState.STATE_STOPPED)
        running = true
        ProbeLog.log(
            "app", "service_start",
            detail = "audio devices: " + audio.getDevices(AudioManager.GET_DEVICES_ALL).joinToString(";") { describe(it) },
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground()
        when (intent?.action) {
            ACTION_KEYS -> {
                // A running test owns the route and the key state; changing them now would break its timings.
                if (test?.isActive == true) ProbeLog.log("keys", "busy", detail = "a test is still running")
                else setKeyState(intent.getStringExtra(EXTRA_STATE) ?: "off")
            }
            ACTION_ROUTE -> runTest("route") { routeTest() }
            ACTION_VAD -> {
                val source = intent.getStringExtra(EXTRA_MIC) ?: "earbud"
                val threshold = intent.getFloatExtra(EXTRA_THRESHOLD, 0.5f)
                val mode = intent.getStringExtra(EXTRA_MODE) ?: "sentence"
                runTest("vad") { vadTest(source, threshold, mode) }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        scope.cancel()
        mic.close()
        abandonFocus()
        tone.release()
        bt.stop()
        session.release()
        thread.quitSafely()
        ProbeLog.log("app", "service_stop")
        super.onDestroy()
    }

    private fun goForeground() {
        val canMic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
            (if (canMic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(this, ProbeApp.CH_PROBE)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Mue probe running")
            .setContentText("Keys: $keyState")
            .setContentIntent(open)
            .setOngoing(true)
            .setStyle(Notification.MediaStyle().setMediaSession(session.sessionToken))
            .build()
        startForeground(NOTIFICATION_ID, n, type)
        if (!canMic) ProbeLog.log("app", "no_mic_permission", detail = "service runs without the microphone type")
    }

    // ---- Keys -------------------------------------------------------------------------------------

    private val callback = object : MediaSession.Callback() {
        override fun onMediaButtonEvent(intent: Intent): Boolean {
            val ev = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
            if (ev != null) {
                ProbeLog.log(
                    "keys", "key", state = keyState, keycode = ev.keyCode, keyName = KeyEvent.keyCodeToString(ev.keyCode),
                    action = when (ev.action) { KeyEvent.ACTION_DOWN -> "down"; KeyEvent.ACTION_UP -> "up"; else -> "other${ev.action}" },
                    repeat = ev.repeatCount,
                    ms = if (ev.action == KeyEvent.ACTION_UP) ev.eventTime - ev.downTime else null,
                    detail = "event_time=${ev.eventTime} long_press=${ev.isLongPress} flags=0x${Integer.toHexString(ev.flags)} " +
                        "source=${ev.device?.name ?: "-"}",
                )
            } else {
                ProbeLog.log("keys", "media_button_without_key", state = keyState)
            }
            return super.onMediaButtonEvent(intent)
        }

        private fun cb(name: String) = ProbeLog.log("keys", "callback", state = keyState, action = name)
        override fun onPlay() = cb("onPlay")
        override fun onPause() = cb("onPause")
        override fun onStop() = cb("onStop")
        override fun onSkipToNext() = cb("onSkipToNext")
        override fun onSkipToPrevious() = cb("onSkipToPrevious")
        override fun onFastForward() = cb("onFastForward")
        override fun onRewind() = cb("onRewind")
        override fun onSeekTo(pos: Long) = cb("onSeekTo")
    }

    private fun publish(state: Int) {
        val actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
            PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS or PlaybackState.ACTION_STOP
        session.setPlaybackState(PlaybackState.Builder().setActions(actions).setState(state, 0, 1f).build())
    }

    private fun requestFocus() {
        if (focus != null) return
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
            .setOnAudioFocusChangeListener({ ProbeLog.log("keys", "audio_focus", value = it.toDouble()) }, handler)
            .build()
        audio.requestAudioFocus(req)
        focus = req
    }

    private fun abandonFocus() {
        focus?.let { audio.abandonAudioFocusRequest(it) }
        focus = null
    }

    /** playing = tone on A2DP; idle = paused, service still up; mic_open = tone + earbud mic held open. */
    private fun setKeyState(state: String) {
        micHold?.cancel()
        micHold = null
        mic.close()
        when (state) {
            "playing", "mic_open" -> {
                requestFocus()
                tone.play()
                publish(PlaybackState.STATE_PLAYING)
            }
            "idle" -> {
                tone.pause()
                publish(PlaybackState.STATE_PAUSED)
            }
            else -> {
                tone.pause()
                abandonFocus()
                publish(PlaybackState.STATE_STOPPED)
            }
        }
        keyState = state
        if (state == "mic_open") micHold = scope.launch(Dispatchers.IO) { holdMic() }
        ProbeLog.log("keys", "state", state = state)
        goForeground()
    }

    /** Holds the earbud mic open and reads it, logging when frames go live and if the link drops. */
    private suspend fun holdMic() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            ProbeLog.log("keys", "mic_open_failed", state = "mic_open", detail = "no microphone permission")
            return
        }
        val t0 = now()
        val dev = mic.open()
        if (dev == null) {
            ProbeLog.log("keys", "mic_open_failed", state = "mic_open", detail = "no earbud mic: ${audio.availableCommunicationDevices.joinToString(";") { describe(it) }}")
            return
        }
        var held: AudioRecord? = null
        try {
            val rec = openRecorder(MediaRecorder.AudioSource.VOICE_COMMUNICATION, mic.inputDevice()).also { held = it }
            rec.startRecording()
            val buf = ShortArray(320)
            var live = false
            while (currentCoroutineContext().isActive) {
                val n = rec.read(buf, 0, buf.size)
                val nonSilent = n > 0 && Signal.isNonSilent(buf, n)
                if (nonSilent != live) {
                    live = nonSilent
                    ProbeLog.log(
                        "keys", if (live) "mic_live" else "mic_silent", state = "mic_open", ms = now() - t0,
                        detail = "device=${describe(dev)} routed=${describe(rec.routedDevice)}",
                    )
                }
            }
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            ProbeLog.log("keys", "error", state = "mic_open", detail = "${e.javaClass.simpleName}: ${e.message}")
        } finally {
            held?.release()
            // Cancelled: whoever cancelled the hold (setKeyState, onDestroy) closes the route, and a newer hold may
            // already own it. Ended on its own (an error): close it here so it never stays open.
            if (currentCoroutineContext().isActive) mic.close()
        }
    }

    // ---- Tests ------------------------------------------------------------------------------------

    private fun runTest(name: String, body: suspend () -> Unit) {
        if (test?.isActive == true) {
            ProbeLog.log(name, "busy", detail = "another test is still running")
            return
        }
        test = scope.launch(Dispatchers.IO) {
            try {
                body()
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                ProbeLog.log(name, "error", detail = "${e.javaClass.simpleName}: ${e.message}")
            } finally {
                mic.close()
            }
        }
    }

    /** 10 rounds of: A2DP playing → open the earbud mic → first non-silent frame → release → A2DP playing again. */
    private suspend fun routeTest() {
        setKeyState("playing")
        ProbeLog.log("route", "start", detail = "10 rounds; mic held 1.5 s; 3 s between rounds")
        delay(2000)
        val micTimes = mutableListOf<Long?>()
        val backTimes = mutableListOf<Long?>()
        for (round in 1..10) {
            val before = waitFor(5000) { bt.a2dpPlaying() == true }
            ProbeLog.log("route", "a2dp_before", round = round, ms = before, detail = "a2dp_playing=${bt.a2dpPlaying()}")
            val t0 = now()
            val dev = mic.open()
            if (dev == null) {
                ProbeLog.log("route", "mic_open_failed", round = round)
                micTimes += null
                backTimes += null
                delay(3000)
                continue
            }
            val rec = openRecorder(MediaRecorder.AudioSource.VOICE_COMMUNICATION, mic.inputDevice())
            var first: Long? = null
            var firstPeak = 0
            var a2dpStopped = false
            val buf = ShortArray(320)
            try {
                rec.startRecording()
                while (now() - t0 < 8000) {
                    currentCoroutineContext().ensureActive()
                    val n = rec.read(buf, 0, buf.size)
                    if (bt.a2dpPlaying() == false) a2dpStopped = true
                    if (first == null && n > 0 && Signal.isNonSilent(buf, n)) {
                        first = now() - t0
                        firstPeak = Signal.peak(buf, n)
                    }
                    if (first != null && now() - t0 >= first + 1500) break
                }
            } finally {
                rec.release()
            }
            val sco = bt.scoConnectedAt.let { if (it >= t0) it - t0 else null }
            ProbeLog.log(
                "route", "mic_ready", round = round, ms = first, value = firstPeak.toDouble(),
                detail = "device=${describe(dev)} sco_connected_ms=${sco ?: "-"} a2dp_stopped_during_mic=$a2dpStopped",
            )
            val t1 = now()
            mic.close()
            val back = if (a2dpStopped) waitFor(8000) { bt.a2dpPlaying() == true } else null
            ProbeLog.log(
                "route", "a2dp_resumed", round = round, ms = back,
                detail = if (a2dpStopped) "" else "A2DP never reported stopping, so no resume time (a2dp_playing=${bt.a2dpPlaying()})",
            )
            micTimes += first
            backTimes += back
            delay(maxOf(0, 3000 - (now() - t1)))
        }
        ProbeLog.log("route", "summary_mic_ready", detail = Rounds.summarize(micTimes).toString())
        ProbeLog.log("route", "summary_a2dp_resumed", detail = Rounds.summarize(backTimes).toString())
    }

    /** Silero VAD over one mic: "sentence" (10 s, the speaker says one sentence) or "silence" (30 s; every segment is a false trigger). */
    private suspend fun vadTest(source: String, threshold: Float, mode: String) {
        setKeyState("off")
        val durationMs = if (mode == "silence") 30_000L else 10_000L
        val cfg = VadModelConfig(
            sileroVadModelConfig = SileroVadModelConfig(
                model = "silero_vad.onnx", threshold = threshold, minSilenceDuration = 0.3f,
                minSpeechDuration = 0.25f, windowSize = WINDOW, maxSpeechDuration = 20f,
            ),
            sampleRate = RATE, numThreads = 1, provider = "cpu",
        )
        val vad = Vad(assets, cfg)
        val state = "$source/$mode"
        var dev: android.media.AudioDeviceInfo? = null
        if (source == "earbud") {
            dev = mic.open()
            if (dev == null) {
                ProbeLog.log("vad", "mic_open_failed", state = state)
                vad.release()
                return
            }
        }
        val preferred = if (source == "earbud") mic.inputDevice()
        else audio.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.type == android.media.AudioDeviceInfo.TYPE_BUILTIN_MIC }
        var held: AudioRecord? = null
        var tones: ToneGenerator? = null
        try {
            val rec = openRecorder(
                if (source == "earbud") MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.VOICE_RECOGNITION,
                preferred,
            ).also { held = it }
            ProbeLog.log("vad", "get_ready", state = state, detail = "beep in 3 s: pocket the phone now if testing the phone mic")
            delay(3000)
            val beeps = ToneGenerator(if (source == "earbud") AudioManager.STREAM_VOICE_CALL else AudioManager.STREAM_MUSIC, 80)
                .also { tones = it }
            rec.startRecording()
            val buf = ShortArray(WINDOW)
            val floats = FloatArray(WINDOW)
            // Wait for the route to deliver real frames before prompting, so route time doesn't count as speech delay.
            val ready = waitFor(4000, 0) { val n = rec.read(buf, 0, buf.size); n > 0 && Signal.isNonSilent(buf, n) }
            beeps.startTone(ToneGenerator.TONE_PROP_BEEP, 150)
            delay(200)
            ProbeLog.log(
                "vad", "start", state = state, ms = ready, value = threshold.toDouble(),
                detail = "mic=${describe(rec.routedDevice ?: dev)} min_silence=0.3 min_speech=0.25 duration_ms=$durationMs " +
                    if (mode == "silence") "(stay silent)" else "(say one sentence, then stop)",
            )
            // The recorder kept capturing through the beep and the log write: that audio (the beep included) is
            // still in its buffer. Drop it, so the first sample counted below is captured after t0 and the audio
            // and wall clocks share one origin. What is left in the buffer at t0 is the clock's backlog (0 here).
            val dropped = drainBuffered(rec, buf)
            val t0 = now()
            val clock = AudioClock(RATE, backlogSamples = 0)
            val tracker = SpeechTracker(clock)
            ProbeLog.log(
                "vad", "clock", state = state, ms = clock.backlogMs, value = threshold.toDouble(),
                detail = "backlog_samples=${clock.backlogSamples} dropped_before_t0_samples=$dropped " +
                    "dropped_before_t0_ms=${dropped * 1000L / RATE}",
            )
            var samples = 0L
            var rmsSum = 0.0
            var windows = 0
            while (now() - t0 < durationMs) {
                currentCoroutineContext().ensureActive()
                var got = 0
                while (got < WINDOW) {
                    val n = rec.read(buf, got, WINDOW - got)
                    if (n <= 0) break
                    got += n
                }
                if (got < WINDOW) continue
                Signal.toFloat(buf, WINDOW, floats)
                rmsSum += Signal.rms(buf, WINDOW)
                windows++
                vad.acceptWaveform(floats)
                samples += WINDOW
                val events = tracker.onWindow(now() - t0, samples, vad.isSpeechDetected(), drain(vad))
                events.forEach { logSpeech(state, threshold, it) }
            }
            vad.flush()
            tracker.onWindow(now() - t0, samples, false, drain(vad)).forEach { logSpeech(state, threshold, it, cut = true) }
            ProbeLog.log(
                "vad", "summary", state = state, ms = tracker.speechMs, value = threshold.toDouble(),
                detail = "segments=${tracker.segments} mean_rms=${"%.5f".format(java.util.Locale.ROOT, if (windows > 0) rmsSum / windows else 0.0)}",
            )
            beeps.startTone(ToneGenerator.TONE_PROP_ACK, 300)
            delay(400)
        } finally {
            held?.release()
            tones?.release()
            vad.release()
            if (source == "earbud") mic.close()
        }
    }

    /** Reads and throws away whatever the recorder has buffered, without waiting for more; returns the samples dropped. */
    private fun drainBuffered(rec: AudioRecord, buf: ShortArray): Long {
        var dropped = 0L
        while (dropped < RATE * 5L) {
            val n = rec.read(buf, 0, buf.size, AudioRecord.READ_NON_BLOCKING)
            if (n <= 0) break
            dropped += n
            if (n < buf.size) break
        }
        return dropped
    }

    private fun drain(vad: Vad): List<Segment> {
        val out = mutableListOf<Segment>()
        while (!vad.empty()) {
            val s = vad.front()
            out += Segment(s.start.toLong(), s.samples.size)
            vad.pop()
        }
        return out
    }

    private fun logSpeech(state: String, threshold: Float, e: SpeechEvent, cut: Boolean = false) {
        when (e) {
            is SpeechEvent.Start -> ProbeLog.log(
                "vad", "speech_start", state = state, ms = e.atMs, value = threshold.toDouble(), detail = "audio_ms=${e.audioMs}",
            )
            is SpeechEvent.End -> ProbeLog.log(
                "vad", "speech_end", state = state, ms = e.latencyMs, value = threshold.toDouble(),
                detail = "audio_start_ms=${e.audioStartMs} audio_end_ms=${e.audioEndMs} detected_at_ms=${e.atMs}" +
                    if (cut) " cut_by_end_of_run" else "",
            )
        }
    }

    companion object {
        const val NOTIFICATION_ID = 1
        const val WINDOW = 512
        const val ACTION_KEYS = "keys"
        const val ACTION_ROUTE = "route"
        const val ACTION_VAD = "vad"
        const val EXTRA_STATE = "state"
        const val EXTRA_MIC = "mic"
        const val EXTRA_THRESHOLD = "threshold"
        const val EXTRA_MODE = "mode"

        @Volatile var running = false
            private set

        fun send(context: Context, action: String? = null, extras: Intent.() -> Unit = {}) {
            context.startForegroundService(Intent(context, ProbeService::class.java).setAction(action).apply(extras))
        }
    }
}
