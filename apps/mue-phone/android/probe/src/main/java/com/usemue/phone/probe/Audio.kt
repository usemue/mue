package com.usemue.phone.probe

import android.annotation.SuppressLint
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.os.SystemClock
import kotlinx.coroutines.delay

const val RATE = 16000

fun now(): Long = SystemClock.elapsedRealtime()

fun describe(d: AudioDeviceInfo?): String {
    if (d == null) return "none"
    val type = when (d.type) {
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "a2dp"
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "sco"
        AudioDeviceInfo.TYPE_BLE_HEADSET -> "ble_headset"
        AudioDeviceInfo.TYPE_BLE_SPEAKER -> "ble_speaker"
        AudioDeviceInfo.TYPE_BUILTIN_MIC -> "builtin_mic"
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "builtin_speaker"
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece"
        AudioDeviceInfo.TYPE_WIRED_HEADSET -> "wired_headset"
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "wired_headphones"
        AudioDeviceInfo.TYPE_USB_HEADSET -> "usb_headset"
        AudioDeviceInfo.TYPE_TELEPHONY -> "telephony"
        else -> "type${d.type}"
    }
    return "$type:${d.productName}"
}

fun isBluetoothVoice(d: AudioDeviceInfo) =
    d.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || d.type == AudioDeviceInfo.TYPE_BLE_HEADSET

/** Opens and closes the earbud mic (Bluetooth hands-free / LE headset) the way walk mode would. */
class MicRoute(private val audio: AudioManager) {
    fun device(): AudioDeviceInfo? = audio.availableCommunicationDevices.firstOrNull(::isBluetoothVoice)

    fun inputDevice(): AudioDeviceInfo? = audio.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull(::isBluetoothVoice)

    /** Returns the device it asked for, or null if there is no earbud mic or the request was refused. */
    fun open(): AudioDeviceInfo? {
        val d = device() ?: return null
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        if (!audio.setCommunicationDevice(d)) {
            audio.mode = AudioManager.MODE_NORMAL
            return null
        }
        return d
    }

    fun close() {
        audio.clearCommunicationDevice()
        audio.mode = AudioManager.MODE_NORMAL
    }
}

@SuppressLint("MissingPermission")
fun openRecorder(source: Int, preferred: AudioDeviceInfo? = null): AudioRecord {
    val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val rec = AudioRecord.Builder()
        .setAudioSource(source)
        .setAudioFormat(
            AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO).build(),
        )
        .setBufferSizeInBytes(maxOf(min, RATE / 5 * 2))
        .build()
    if (preferred != null) rec.setPreferredDevice(preferred)
    return rec
}

/** Polls [cond] every [stepMs] until it holds; returns the ms it took, or null after [timeoutMs]. */
suspend fun waitFor(timeoutMs: Long, stepMs: Long = 10, cond: () -> Boolean): Long? {
    val t0 = now()
    while (now() - t0 <= timeoutMs) {
        if (cond()) return now() - t0
        delay(stepMs)
    }
    return null
}
