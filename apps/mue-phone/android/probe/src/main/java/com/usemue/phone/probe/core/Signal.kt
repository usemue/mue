package com.usemue.phone.probe.core

import kotlin.math.abs
import kotlin.math.sqrt

/** 16-bit PCM helpers. "Silent" means digital silence: a route that is not up yet delivers zeros. */
object Signal {
    /** A frame whose peak is above this many LSB is a real (non-silent) mic frame. */
    const val SILENCE_PEAK = 2

    fun peak(buf: ShortArray, n: Int): Int {
        var p = 0
        for (i in 0 until n) p = maxOf(p, abs(buf[i].toInt()))
        return p
    }

    /** RMS on a 0..1 scale. */
    fun rms(buf: ShortArray, n: Int): Double {
        if (n <= 0) return 0.0
        var sum = 0.0
        for (i in 0 until n) {
            val s = buf[i] / 32768.0
            sum += s * s
        }
        return sqrt(sum / n)
    }

    fun isNonSilent(buf: ShortArray, n: Int, floor: Int = SILENCE_PEAK): Boolean = peak(buf, n) > floor

    fun toFloat(buf: ShortArray, n: Int, out: FloatArray) {
        for (i in 0 until n) out[i] = buf[i] / 32768f
    }
}
