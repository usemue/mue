package com.usemue.phone.walk

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.ToneGenerator
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import com.usemue.phone.walk.core.Hearing
import com.usemue.phone.walk.core.Key
import com.usemue.phone.walk.core.Retries
import com.usemue.phone.walk.core.Segment
import com.usemue.phone.walk.core.SessionEnd
import com.usemue.phone.walk.core.stretch
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.delay
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.sin

// The phone's own voice and ears: text-to-speech over A2DP (as media), the earbud mic over hands-free (SCO), and the
// on-device speech recognizer. Defaults account for Bluetooth route-switching delays.

/** Earbud mic ready: median ~590 ms, max 680 ms after the request; wait for the route, then this much more. */
const val MIC_SETTLE_MS = 250L
/** How long to wait for the earbud mic route before going on with whatever mic Android gives. */
const val MIC_ROUTE_TIMEOUT_MS = 1500L
/** Back to A2DP after the mic closes: median ~560 ms, max 836 ms. Speak only after this, or the start is cut. */
const val A2DP_BACK_MS = 850L
/** The pause the recognizer is asked to wait for before it ends a stretch (many ignore it; `Ears` restarts them anyway). */
const val PAUSE_MS = 4_000L
/** After a key stops the recognizer, how long to wait for what it heard. */
const val STOP_WAIT_MS = 5_000L

/** Text-to-speech as media, so it plays over the earbuds' A2DP like music. */
class Speaker(context: Context) {
    private val ready = CompletableDeferred<Boolean>()
    private val pending = ConcurrentHashMap<String, CompletableDeferred<Boolean>>()
    private val tts = TextToSpeech(context) { ready.complete(it == TextToSpeech.SUCCESS) }

    init {
        tts.setAudioAttributes(
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(),
        )
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String) {}
            override fun onDone(id: String) { pending.remove(id)?.complete(true) }
            @Deprecated("Deprecated in Java")
            override fun onError(id: String) { pending.remove(id)?.complete(false) }
            override fun onError(id: String, errorCode: Int) { pending.remove(id)?.complete(false) }
            override fun onStop(id: String, interrupted: Boolean) { pending.remove(id)?.complete(false) }
        })
    }

    suspend fun awaitReady(): Boolean = ready.await()

    /** Starts speaking; the result completes true when it was read to its end, false when stopped or failed. */
    fun speak(text: String): Deferred<Boolean> {
        val id = UUID.randomUUID().toString()
        val done = CompletableDeferred<Boolean>()
        pending[id] = done
        if (tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) {
            pending.remove(id)
            done.complete(false)
        }
        return done
    }

    fun stop() {
        tts.stop()
        pending.values.forEach { it.complete(false) }
        pending.clear()
    }

    fun shutdown() {
        stop()
        tts.shutdown()
    }
}

private fun isBluetoothVoice(d: AudioDeviceInfo) =
    d.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || d.type == AudioDeviceInfo.TYPE_BLE_HEADSET

/** Opens and closes the earbud mic (Bluetooth hands-free or an LE Audio headset), as the probe measured it. */
class MicRoute(private val audio: AudioManager) {
    /** The earbud mic it switched to, or null: no earbuds with a mic, or Android refused (then the phone mic is used). */
    suspend fun open(): AudioDeviceInfo? {
        val d = audio.availableCommunicationDevices.firstOrNull(::isBluetoothVoice) ?: return null
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        if (!audio.setCommunicationDevice(d)) {
            audio.mode = AudioManager.MODE_NORMAL
            return null
        }
        val t0 = System.currentTimeMillis()
        while (audio.communicationDevice?.id != d.id && System.currentTimeMillis() - t0 < MIC_ROUTE_TIMEOUT_MS) delay(20)
        delay(MIC_SETTLE_MS)
        return d
    }

    /** Back to media over A2DP; returns once the route had time to come back. */
    suspend fun close() {
        audio.clearCommunicationDevice()
        audio.mode = AudioManager.MODE_NORMAL
        delay(A2DP_BACK_MS)
    }
}

/** The "speak now" beep: on the call stream while the earbud mic is open (that is where it is heard), media otherwise. */
suspend fun cue(earbudMic: Boolean) {
    val tone = ToneGenerator(if (earbudMic) AudioManager.STREAM_VOICE_CALL else AudioManager.STREAM_MUSIC, 80)
    try {
        tone.startTone(ToneGenerator.TONE_PROP_BEEP, 150)
        delay(300) // the beep is over before the recognizer listens, so it is not heard as speech
    } finally {
        tone.release()
    }
}

/**
 * A looping silent track while walking. It keeps this app the one that "last played audio", so the earbud keys come
 * here (the probe measured them during playback), and keeps A2DP streaming, so speech starts without a gap.
 */
class SilentTrack {
    private val rate = 16000
    private val track = AudioTrack.Builder()
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
        .setTransferMode(AudioTrack.MODE_STATIC)
        .setBufferSizeInBytes(rate * 2)
        .build()

    init {
        val pcm = ShortArray(rate)
        track.write(pcm, 0, pcm.size)
        track.setLoopPoints(0, rate, -1)
    }

    fun play() { if (track.playState != AudioTrack.PLAYSTATE_PLAYING) track.play() }
    fun pause() { if (track.playState == AudioTrack.PLAYSTATE_PLAYING) track.pause() }
    fun release() = track.release()
}

/** The new-message chime: two short rising notes on the media stream, so it plays over the earbuds like the speech. */
class Chime {
    private val rate = 22050
    private val pcm = notes(listOf(660.0, 990.0), seconds = 0.14)

    private fun notes(freqs: List<Double>, seconds: Double): ShortArray {
        val n = (rate * seconds).toInt()
        val out = ShortArray(n * freqs.size)
        freqs.forEachIndexed { k, f ->
            for (i in 0 until n) {
                val t = i.toDouble() / rate
                val envelope = minOf(1.0, t / 0.005) * exp(-t * 18) // a quick attack, then a bell-like fade
                out[k * n + i] = (sin(2 * PI * f * t) * envelope * 0.35 * Short.MAX_VALUE).toInt().toShort()
            }
        }
        return out
    }

    suspend fun play() {
        val track = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setTransferMode(AudioTrack.MODE_STATIC)
            .setBufferSizeInBytes(pcm.size * 2)
            .build()
        try {
            track.write(pcm, 0, pcm.size)
            track.play()
            delay(pcm.size * 1000L / rate + 150)
        } finally {
            track.release()
        }
    }
}

/**
 * The phone's speech recognizer: on-device when the phone has it, else the regular one, asked to prefer offline. It
 * runs one stretch at a time (`segment`); `dictate` (walk-core) joins the stretches into a reply. On Android 13+ a
 * stretch is one segmented session for all the time left, so pauses don't end it (when the recognizer supports it);
 * otherwise, or when it ends early, `Retries` (walk-core) says when to start it again.
 */
class Ears(private val context: Context) {
    private val retries = Retries(
        onDevice = SpeechRecognizer.isOnDeviceRecognitionAvailable(context),
        regularAvailable = SpeechRecognizer.isRecognitionAvailable(context),
    )

    val available get() = retries.onDevice || SpeechRecognizer.isRecognitionAvailable(context)

    private fun intent(leftMs: Long) = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
        .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
        .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, PAUSE_MS)
        .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, PAUSE_MS)
        .apply {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                // One session for all the time left, its words in segments: the mic isn't closed at each pause.
                putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS)
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, leftMs.toInt()) // documented as an integer
            }
        }

    /**
     * One stretch of speech (`stretch` in walk-core): recognizer sessions until a pause, a key, a broken recognizer
     * or `leftMs` (then as if play/pause was pressed). After a session that ended by itself, it waits before the
     * next one (`Retries`); a key meanwhile ends the stretch as if it came during it. Main thread only
     * (SpeechRecognizer's rule).
     */
    suspend fun segment(keys: ReceiveChannel<Key>, leftMs: Long): Segment {
        val onDevice = retries.onDevice
        val s = stretch(retries, { listen(it, keys, leftMs) }) { ms -> withTimeoutOrNull(ms) { keys.receive() } }
        if (onDevice && !retries.onDevice) Log.i(WalkApp.TAG, "on-device recognizer failing; using the regular one")
        return s
    }

    /**
     * One recognizer session: until it ends (a pause, the end of a segmented session, an error), a key, or `leftMs`
     * (then as if play/pause was pressed). What it heard so far counts when a key stops it (its partial result, if no
     * final one comes). The transcripts are never logged.
     */
    private suspend fun listen(onDevice: Boolean, keys: ReceiveChannel<Key>, leftMs: Long): SessionEnd {
        val t0 = SystemClock.elapsedRealtime()
        val rec = if (onDevice) SpeechRecognizer.createOnDeviceSpeechRecognizer(context) else SpeechRecognizer.createSpeechRecognizer(context)
        val hearing = Hearing()
        // How the session ended: null at its end (results, or the end of a segmented session), else the error code.
        val ended = CompletableDeferred<Int?>()
        fun best(b: Bundle?) = b?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
        rec.setRecognitionListener(object : RecognitionListener {
            override fun onResults(b: Bundle) {
                hearing.final(best(b))
                ended.complete(null)
            }
            override fun onPartialResults(b: Bundle?) { hearing.partial(best(b)) }
            override fun onSegmentResults(b: Bundle) { hearing.segment(best(b)) }
            override fun onEndOfSegmentedSession() { ended.complete(null) }
            override fun onError(code: Int) {
                Log.i(WalkApp.TAG, "recognizer error $code")
                ended.complete(code)
            }
            override fun onReadyForSpeech(p: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(v: Float) {}
            override fun onBufferReceived(b: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onEvent(t: Int, b: Bundle?) {}
        })
        suspend fun stopped() {
            rec.stopListening()
            withTimeoutOrNull(STOP_WAIT_MS) { ended.await() }
        }
        try {
            rec.startListening(intent(leftMs))
            val (code, key) = withTimeoutOrNull(leftMs) {
                select<Pair<Int?, Key?>> {
                    ended.onAwait { it to null }
                    keys.onReceive { k ->
                        if (k == Key.NEXT) rec.cancel() else stopped()
                        null to k
                    }
                }
            } ?: run {
                stopped()
                null to Key.TAP
            }
            return SessionEnd(hearing.text(), SystemClock.elapsedRealtime() - t0, code, key)
        } finally {
            rec.destroy()
        }
    }
}
