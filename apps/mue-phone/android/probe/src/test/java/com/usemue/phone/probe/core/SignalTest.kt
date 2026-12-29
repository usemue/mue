package com.usemue.phone.probe.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SignalTest {
    @Test fun digitalSilenceAndDitherAreSilent() {
        assertFalse(Signal.isNonSilent(ShortArray(320), 320))
        assertFalse(Signal.isNonSilent(shortArrayOf(1, -2, 2, 0), 4))
    }

    @Test fun ambientNoiseIsNonSilent() {
        assertTrue(Signal.isNonSilent(shortArrayOf(0, 0, -3, 0), 4))
    }

    @Test fun onlyTheReadPartCounts() {
        assertFalse(Signal.isNonSilent(shortArrayOf(0, 0, 900), 2))
    }

    @Test fun peakHandlesTheMostNegativeSample() {
        assertEquals(32768, Signal.peak(shortArrayOf(Short.MIN_VALUE, 10), 2))
    }

    @Test fun rmsOfFullScaleSquareWaveIsAboutOne() {
        val buf = ShortArray(100) { if (it % 2 == 0) Short.MAX_VALUE else Short.MIN_VALUE }
        assertEquals(1.0, Signal.rms(buf, buf.size), 0.001)
        assertEquals(0.0, Signal.rms(buf, 0), 0.0)
    }

    @Test fun toFloatScalesToMinusOneOne() {
        val out = FloatArray(3)
        Signal.toFloat(shortArrayOf(Short.MIN_VALUE, 0, 16384), 3, out)
        assertEquals(-1f, out[0], 0f)
        assertEquals(0f, out[1], 0f)
        assertEquals(0.5f, out[2], 0f)
    }
}
