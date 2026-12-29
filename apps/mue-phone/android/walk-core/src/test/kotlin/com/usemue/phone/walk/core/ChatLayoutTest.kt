package com.usemue.phone.walk.core

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

class ChatLayoutTest {
    private val zone = ZoneId.of("Europe/Paris")
    private val today = LocalDate.of(2026, 12, 6)
    private var n = 0

    /** A message at `hhmm` local time today (or `day` days before), from the lead unless `author` or `mine` say otherwise. */
    private fun msg(hhmm: String, author: String? = "lead-bot", mine: Boolean = false, day: Long = 0, delivery: Delivery = Delivery.SENT): ChatMessage {
        val (h, m) = hhmm.split(":").map(String::toInt)
        val at = today.minusDays(day).atTime(h, m).atZone(zone).toInstant().toString()
        return ChatMessage("m${++n}", if (mine) "alice" else author, mine, at, "text", delivery)
    }

    private fun layout(vararg m: ChatMessage) = chatLayout(m.toList(), lead = "lead-bot", zone = zone, today = today)

    @Test fun `a divider shows above the first message, after 15 minutes or more, and at a new day`() {
        val rows = layout(
            msg("09:00"),
            msg("09:14"), // 14 min: none
            msg("09:29"), // 15 min: one
        )
        assertEquals(listOf("09:00", null, "09:29"), rows.map { it.divider })

        val days = layout(msg("23:58", day = 1), msg("00:03"), msg("00:05"))
        assertEquals(listOf("Yesterday, 23:58", "00:03", null), days.map { it.divider })

        val older = layout(msg("10:00", day = 3))
        assertEquals("Dec 3, 10:00", older.single().divider)
    }

    @Test fun `consecutive messages from one sender cluster - broken by another sender, a 5 minute gap, or a divider`() {
        val rows = layout(
            msg("09:00"), msg("09:01"), msg("09:02"), // FIRST MIDDLE LAST
            msg("09:03", mine = true), // SOLO: another sender
            msg("09:04"), msg("09:09"), // FIRST LAST: 5 minutes still clusters
            msg("09:15"), // SOLO: 6 minutes
            msg("09:16", author = "bob"), // SOLO: another member
            msg("09:40"), msg("09:41"), // a divider at 09:40 opens a new run
        )
        assertEquals(
            listOf(
                ClusterPos.FIRST, ClusterPos.MIDDLE, ClusterPos.LAST,
                ClusterPos.SOLO,
                ClusterPos.FIRST, ClusterPos.LAST,
                ClusterPos.SOLO,
                ClusterPos.SOLO,
                ClusterPos.FIRST, ClusterPos.LAST,
            ),
            rows.map { it.pos },
        )
        // A divider inside what would be a run splits it.
        val split = layout(msg("09:00"), msg("09:04"), msg("09:20"), msg("09:21"))
        assertEquals(listOf("09:00", null, "09:20", null), split.map { it.divider })
        assertEquals(listOf(ClusterPos.FIRST, ClusterPos.LAST, ClusterPos.FIRST, ClusterPos.LAST), split.map { it.pos })
    }

    @Test fun `the avatar sits beside the last bubble of an incoming run, never beside mine`() {
        val rows = layout(msg("09:00"), msg("09:01"), msg("09:02"), msg("09:03", mine = true), msg("09:04", mine = true), msg("09:05"))
        assertEquals(listOf(false, false, true, false, false, true), rows.map { it.avatar })
    }

    @Test fun `a sender's name shows above an incoming run only when it isn't the lead`() {
        val rows = layout(
            msg("09:00"), // the lead: no name
            msg("09:01", author = "bob"), msg("09:02", author = "bob"), // bob: on the first only
            msg("09:03", mine = true), // mine: never
            msg("09:04", author = null), // no handle: no name
        )
        assertEquals(listOf(null, "bob", null, null, null), rows.map { it.label })
    }

    @Test fun `my last message says sent, or queued when it waits for signal`() {
        val sent = layout(msg("09:00", mine = true), msg("09:01", mine = true), msg("09:02"))
        assertEquals(listOf(null, RECEIPT_SENT, null), sent.map { it.receipt })
        val queued = layout(msg("09:00", mine = true), msg("09:01"), msg("09:02", mine = true, delivery = Delivery.QUEUED))
        assertEquals(listOf(null, null, RECEIPT_QUEUED), queued.map { it.receipt })
        assertEquals(listOf<String?>(null), layout(msg("09:00")).map { it.receipt })
    }

    @Test fun `a message whose time can't be read has no divider and stands alone`() {
        val bad = ChatMessage("x", "lead-bot", false, "not a time", "text")
        val rows = chatLayout(listOf(msg("09:00"), bad, msg("09:01")), "lead-bot", zone, today)
        assertEquals(listOf("09:00", null, null), rows.map { it.divider })
        assertEquals(listOf(ClusterPos.SOLO, ClusterPos.SOLO, ClusterPos.SOLO), rows.map { it.pos })
    }

    @Test fun `a divider label is the time today, yesterday, or the date`() {
        fun at(day: Long, h: Int) = today.minusDays(day).atTime(h, 5).atZone(zone).toInstant()
        assertEquals("20:05", dividerLabel(at(0, 20), zone, today))
        assertEquals("Yesterday, 20:05", dividerLabel(at(1, 20), zone, today))
        assertEquals("Nov 29, 08:05", dividerLabel(at(7, 8), zone, today))
        assertEquals("09:30", dividerLabel(Instant.parse("2026-12-06T08:30:00Z"), zone, today))
    }

    @Test fun `initials are the first letters of the first two words`() {
        assertEquals("MD", initials("Mue development"))
        assertEquals("O", initials("ops"))
        assertEquals("WA", initials("war-arena app tests"))
        assertEquals("É", initials("été"))
        assertEquals("?", initials("—"))
    }

    @Test fun `the status line is short while things pass quickly, and the walk's banner while waiting`() {
        assertEquals("Reading…", statusLine(Phase.READING, "Reading — Walk app lead"))
        assertEquals("Listening…", statusLine(Phase.LISTENING, "Listening — tap Send or play/pause to send"))
        assertEquals("Sending…", statusLine(Phase.SENDING, "Sending…"))
        assertEquals("Connecting…", statusLine(Phase.CONNECTING, "Connecting to the Walk app lead…"))
        assertEquals("Offline — retrying · 1 queued", statusLine(Phase.WAITING, "Offline — retrying · 1 queued"))
        assertEquals("Waiting for reply", statusLine(Phase.WAITING, ""))
    }
}
