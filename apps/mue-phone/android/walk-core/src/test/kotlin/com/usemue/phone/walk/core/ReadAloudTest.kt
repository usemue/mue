package com.usemue.phone.walk.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The read-aloud switch, over an in-memory stand-in for the app's SharedPreferences. */
class ReadAloudTest {
    private class MapPrefs : Prefs {
        val map = HashMap<String, Boolean>()
        override fun getBoolean(key: String) = map[key]
        override fun putBoolean(key: String, value: Boolean) { map[key] = value }
    }

    @Test fun `on by default on a fresh install`() {
        val prefs = MapPrefs()
        assertTrue(ReadAloud(prefs).on)
        assertEquals(emptyMap<String, Boolean>(), prefs.map) // nothing written until it is switched
    }

    @Test fun `the switch is kept, and read back after a restart`() {
        val prefs = MapPrefs()
        val r = ReadAloud(prefs)
        val told = mutableListOf<Boolean>()
        r.watchers += { told += it }
        r.toggle()
        assertFalse(r.on)
        assertEquals(false, prefs.map[ReadAloud.KEY])
        assertFalse(ReadAloud(prefs).on) // a restart: still off
        r.set(false) // no change: not told again
        r.toggle()
        assertTrue(r.on)
        assertTrue(ReadAloud(prefs).on)
        assertEquals(listOf(false, true), told)
    }
}
