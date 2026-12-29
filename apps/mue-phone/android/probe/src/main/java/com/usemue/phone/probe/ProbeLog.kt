package com.usemue.phone.probe

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.usemue.phone.probe.core.Csv
import com.usemue.phone.probe.core.LogRow
import com.usemue.phone.probe.core.LogTime
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.util.concurrent.CopyOnWriteArrayList

/** The CSV log in app storage (never sent anywhere; the member shares it by hand) plus a short tail for the screen. */
object ProbeLog {
    private lateinit var logFile: File
    private val tail = ArrayDeque<String>()
    private val listeners = CopyOnWriteArrayList<() -> Unit>()
    private val main = Handler(Looper.getMainLooper())

    @Synchronized
    fun init(context: Context) {
        if (::logFile.isInitialized) return
        logFile = File(context.filesDir, "mue-probe-log.csv")
        if (!logFile.exists() || logFile.length() == 0L) logFile.writeText(Csv.header() + "\n")
    }

    fun file(): File = logFile

    @Synchronized
    fun log(
        test: String,
        event: String,
        state: String = "",
        round: Int? = null,
        keycode: Int? = null,
        keyName: String = "",
        action: String = "",
        repeat: Int? = null,
        ms: Long? = null,
        value: Double? = null,
        detail: String = "",
    ) {
        val at = Instant.now()
        val zone = ZoneId.systemDefault()
        val row = LogRow(
            LogTime.wall(at, zone), SystemClock.elapsedRealtime(),
            test, event, state, round, keycode, keyName, action, repeat, ms, value, detail,
        )
        logFile.appendText(Csv.line(row) + "\n")
        val short = Csv.tail(LogTime.clock(at, zone), row)
        Log.i("MueProbe", short)
        tail.addLast(short)
        while (tail.size > 300) tail.removeFirst()
        main.post { listeners.forEach { it() } }
    }

    @Synchronized
    fun tailText(lines: Int = 40): String = tail.toList().takeLast(lines).asReversed().joinToString("\n")

    @Synchronized
    fun clear() {
        logFile.writeText(Csv.header() + "\n")
        tail.clear()
        main.post { listeners.forEach { it() } }
    }

    fun addListener(l: () -> Unit) = listeners.add(l)
    fun removeListener(l: () -> Unit) = listeners.remove(l)
}
