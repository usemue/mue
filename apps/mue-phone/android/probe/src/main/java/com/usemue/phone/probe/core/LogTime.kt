package com.usemue.phone.probe.core

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Fixed-pattern timestamps for the log. Never format with toString(): it drops zero seconds and
 * milliseconds, so the width (and any substring of it) changes from one row to the next.
 */
object LogTime {
    private val WALL = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", Locale.ROOT)
    private val CLOCK = DateTimeFormatter.ofPattern("HH:mm:ss.SSS", Locale.ROOT)

    /** The `wall_time` column: local time to the millisecond with its UTC offset (`Z` at UTC). */
    fun wall(at: Instant, zone: ZoneId): String = WALL.format(at.atZone(zone))

    /** The time at the start of an on-screen tail line: local `HH:mm:ss.SSS`. */
    fun clock(at: Instant, zone: ZoneId): String = CLOCK.format(at.atZone(zone))
}
