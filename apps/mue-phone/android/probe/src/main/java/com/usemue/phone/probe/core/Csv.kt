package com.usemue.phone.probe.core

import java.util.Locale

/** One line of the probe's CSV log. Empty fields stay empty; see the README for what each test writes. */
data class LogRow(
    val wallTime: String,
    val uptimeMs: Long,
    val test: String,
    val event: String,
    val state: String = "",
    val round: Int? = null,
    val keycode: Int? = null,
    val keyName: String = "",
    val action: String = "",
    val repeat: Int? = null,
    val ms: Long? = null,
    val value: Double? = null,
    val detail: String = "",
)

object Csv {
    val COLUMNS = listOf(
        "wall_time", "uptime_ms", "test", "state", "round", "event",
        "keycode", "key_name", "action", "repeat", "ms", "value", "detail",
    )

    fun header(): String = COLUMNS.joinToString(",")

    fun line(r: LogRow): String = listOf(
        r.wallTime, r.uptimeMs.toString(), r.test, r.state, r.round?.toString() ?: "", r.event,
        r.keycode?.toString() ?: "", r.keyName, r.action, r.repeat?.toString() ?: "",
        r.ms?.toString() ?: "", r.value?.let(::number) ?: "", r.detail,
    ).joinToString(",") { escape(it) }

    /** One short line for the screen tail and logcat, starting with [clock] (see [LogTime.clock]). */
    fun tail(clock: String, r: LogRow): String = buildString {
        append(clock).append(' ').append(r.test).append('/').append(r.event)
        if (r.state.isNotEmpty()) append(" [").append(r.state).append(']')
        if (r.round != null) append(" #").append(r.round)
        if (r.keyName.isNotEmpty()) append(' ').append(r.keyName).append(' ').append(r.action)
        if (r.ms != null) append(' ').append(r.ms).append("ms")
        if (r.value != null) append(" v=").append(number(r.value))
        if (r.detail.isNotEmpty()) append(' ').append(r.detail)
    }

    fun escape(s: String): String =
        if (s.any { it == ',' || it == '"' || it == '\n' || it == '\r' }) "\"" + s.replace("\"", "\"\"") + "\"" else s

    /** Plain decimal (never scientific notation), at most 6 decimals, trailing zeros dropped. */
    fun number(v: Double): String {
        if (v.isNaN() || v.isInfinite()) return ""
        val s = String.format(Locale.ROOT, "%.6f", v).trimEnd('0').trimEnd('.')
        return if (s == "-0") "0" else s
    }
}
