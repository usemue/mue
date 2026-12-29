package com.usemue.phone.probe

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRouting
import android.media.AudioTrack
import android.os.Handler
import kotlin.math.PI
import kotlin.math.sin

/** A quiet looping 440 Hz tone, so the probe is "the app that last played audio" and A2DP is streaming. */
class TonePlayer(handler: Handler) {
    private val rate = 48000
    private val track = AudioTrack.Builder()
        .setAudioAttributes(
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build(),
        )
        .setAudioFormat(
            AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
        )
        .setTransferMode(AudioTrack.MODE_STATIC)
        .setBufferSizeInBytes(rate * 2)
        .build()

    private val routing = AudioRouting.OnRoutingChangedListener { r ->
        ProbeLog.log("bt", "tone_routed", detail = describe(r.routedDevice))
    }

    val playing get() = track.playState == AudioTrack.PLAYSTATE_PLAYING

    init {
        // One second holds exactly 440 cycles, so the loop is seamless.
        val pcm = ShortArray(rate) { (sin(2 * PI * 440 * it / rate) * 0.08 * Short.MAX_VALUE).toInt().toShort() }
        track.write(pcm, 0, pcm.size)
        track.setLoopPoints(0, rate, -1)
        track.addOnRoutingChangedListener(routing, handler)
    }

    fun play() { if (!playing) track.play() }

    fun pause() { if (playing) track.pause() }

    fun release() {
        track.removeOnRoutingChangedListener(routing)
        track.release()
    }
}
