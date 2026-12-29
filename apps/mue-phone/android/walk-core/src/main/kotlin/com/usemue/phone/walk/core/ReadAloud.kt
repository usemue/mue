package com.usemue.phone.walk.core

import java.util.concurrent.CopyOnWriteArrayList

/** Where a phone setting is kept: the app's SharedPreferences, a map in tests. */
interface Prefs {
    /** The value kept under `key`; null when it was never set. */
    fun getBoolean(key: String): Boolean?
    fun putBoolean(key: String, value: Boolean)
}

/**
 * The read-aloud switch in the chat header: on (the default, on a fresh install), new messages are chimed and read
 * aloud; off, they are only shown (see `LeadTalk.readAloud`). Kept in `prefs`, so it holds across leads and restarts.
 */
class ReadAloud(private val prefs: Prefs) {
    @Volatile var on: Boolean = prefs.getBoolean(KEY) ?: true
        private set

    /** Told after `on` changed. */
    val watchers = CopyOnWriteArrayList<(Boolean) -> Unit>()

    fun set(on: Boolean) {
        if (on == this.on) return
        this.on = on
        prefs.putBoolean(KEY, on)
        watchers.forEach { it(on) }
    }

    fun toggle() = set(!on)

    companion object {
        const val KEY = "read_aloud"
    }
}
