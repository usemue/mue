package com.usemue.phone.walk

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.SharedPreferences
import com.usemue.phone.walk.core.FileStore
import com.usemue.phone.walk.core.Prefs
import com.usemue.phone.walk.core.ReadAloud
import com.usemue.phone.walk.core.keepOnly
import com.usemue.phone.walk.core.sweep
import java.io.File

/**
 * The app's singletons: the pairings, the walk state file (queued replies and the last lead, per pairing ID), and the
 * read-aloud switch (in SharedPreferences).
 */
class WalkApp : Application() {
    lateinit var pairings: Pairings
        private set
    lateinit var store: FileStore
        private set
    lateinit var readAloud: ReadAloud
        private set

    override fun onCreate() {
        super.onCreate()
        pairings = Pairings(this)
        store = FileStore(File(filesDir, "walk-state.json"))
        readAloud = ReadAloud(SharedPrefs(getSharedPreferences("walk-settings", MODE_PRIVATE)))
        // State left for a pairing that is gone (the app stopped between Forget and saving): dropped, and said later.
        store.sweep(known())
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CH_WALK, "Walk", NotificationManager.IMPORTANCE_LOW),
        )
    }

    private fun known() = pairings.list().map { it.id }.toSet()

    /** After Forget or a pairing that replaced another: drop the walk state of pairings that are gone; how many queued replies went. */
    fun dropGone(): Int = store.keepOnly(known())

    private class SharedPrefs(private val prefs: SharedPreferences) : Prefs {
        override fun getBoolean(key: String) = if (prefs.contains(key)) prefs.getBoolean(key, true) else null
        override fun putBoolean(key: String, value: Boolean) = prefs.edit().putBoolean(key, value).apply()
    }

    companion object {
        const val CH_WALK = "walk"
        const val TAG = "MueWalk"
    }
}
