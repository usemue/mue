package com.usemue.phone.walk.core

import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

// How the screen lays the conversation out, as a messenger does: a time divider where the talk resumes after a while,
// runs of messages from one sender drawn as one cluster (tight, with the inner corners squared), the sender's avatar
// beside the last bubble of an incoming run, a name only for someone other than the lead, and a receipt under my last.

/** A divider shows above a message this long after the one before it (and above the first, and at each new day). */
val DIVIDER_GAP: Duration = Duration.ofMinutes(15)

/** Two messages from one sender cluster when the second came within this long of the first (and no divider is between). */
val CLUSTER_GAP: Duration = Duration.ofMinutes(5)

/** Where a bubble sits in its sender's run: alone, or its first, a middle one, or its last. */
enum class ClusterPos { SOLO, FIRST, MIDDLE, LAST }

/**
 * One message as the screen draws it. `divider`: the time label above it, or null. `avatar`: an incoming bubble that
 * has the sender's avatar beside it (the last of its run). `label`: the sender's name above an incoming run, when it
 * isn't the lead. `receipt`: under my last message, how far it got.
 */
data class ChatRow(
    val message: ChatMessage,
    val divider: String?,
    val pos: ClusterPos,
    val avatar: Boolean,
    val label: String?,
    val receipt: String?,
)

const val RECEIPT_SENT = "Sent"
const val RECEIPT_QUEUED = "Queued · will send when online"

/**
 * The conversation laid out: `lead` is the lead's handle (its messages carry no name), `zone` and `today` place the
 * divider labels. A message whose time can't be read gets no divider and never clusters with its neighbours; the one
 * after it is compared with the last message whose time could be read.
 */
fun chatLayout(chat: List<ChatMessage>, lead: String?, zone: ZoneId, today: LocalDate): List<ChatRow> {
    val times = chat.map { m -> runCatching { Instant.parse(m.at) }.getOrNull() }
    val dividers = chat.indices.map { i ->
        val t = times[i] ?: return@map null
        val before = times.subList(0, i).lastOrNull { it != null }
        val show = before == null ||
            t.atZone(zone).toLocalDate() != before.atZone(zone).toLocalDate() ||
            Duration.between(before, t) >= DIVIDER_GAP
        if (show) dividerLabel(t, zone, today) else null
    }
    // Whether message i continues the run of message i - 1.
    val joins = chat.indices.map { i ->
        if (i == 0 || dividers[i] != null) return@map false
        val a = chat[i - 1]
        val b = chat[i]
        val ta = times[i - 1]
        val tb = times[i]
        a.mine == b.mine && a.author == b.author && ta != null && tb != null && Duration.between(ta, tb) <= CLUSTER_GAP
    }
    val lastMine = chat.indexOfLast { it.mine }
    return chat.mapIndexed { i, m ->
        val joinsBefore = joins[i]
        val joinsAfter = i + 1 < chat.size && joins[i + 1]
        val pos = when {
            joinsBefore && joinsAfter -> ClusterPos.MIDDLE
            joinsBefore -> ClusterPos.LAST
            joinsAfter -> ClusterPos.FIRST
            else -> ClusterPos.SOLO
        }
        val opens = pos == ClusterPos.SOLO || pos == ClusterPos.FIRST
        val closes = pos == ClusterPos.SOLO || pos == ClusterPos.LAST
        ChatRow(
            message = m,
            divider = dividers[i],
            pos = pos,
            avatar = !m.mine && closes,
            label = m.author?.takeIf { !m.mine && opens && it != lead },
            receipt = if (i != lastMine) null else if (m.delivery == Delivery.QUEUED) RECEIPT_QUEUED else RECEIPT_SENT,
        )
    }
}

/** A divider's label: the time today, "Yesterday, 20:13" the day before, else the date and time ("Dec 4, 20:13"). */
fun dividerLabel(t: Instant, zone: ZoneId, today: LocalDate): String {
    val at = t.atZone(zone)
    val time = at.format(DateTimeFormatter.ofPattern("HH:mm", Locale.ENGLISH))
    return when (at.toLocalDate()) {
        today -> time
        today.minusDays(1) -> "Yesterday, $time"
        else -> at.format(DateTimeFormatter.ofPattern("MMM d, HH:mm", Locale.ENGLISH))
    }
}

/** An avatar's letters: the first letter of the first two words ("Mue development" → "MD"), else of the name ("ops" → "O"). */
fun initials(name: String): String {
    val words = name.split(Regex("[^\\p{L}\\p{N}]+")).filter { it.isNotEmpty() }
    return words.take(2).joinToString("") { it.substring(0, it.offsetByCodePoints(0, 1)) }.uppercase().ifEmpty { "?" }
}

/**
 * The status line under the lead's name (the chat's header, its row in the chat list): short for what passes quickly,
 * and the walk's own banner while waiting, which says what is queued or what the trouble is.
 */
fun statusLine(phase: Phase, banner: String): String = when (phase) {
    Phase.CONNECTING -> "Connecting…"
    Phase.READING -> "Reading…"
    Phase.LISTENING -> "Listening…"
    Phase.SENDING -> "Sending…"
    Phase.WAITING -> banner.ifEmpty { "Waiting for reply" }
}

/**
 * The chat list: every lead found on the usable pairings (in their order, each server's leads in its order), with the
 * lead talked to last on top. That one shows even before its server's leads are read (or when reading them failed), so
 * it is one tap away; once they are read and it is no longer among them, it is not listed. `leads` holds the pairings
 * whose leads were read.
 */
fun chatList(usable: List<String>, leads: Map<String, List<Project>>, last: Selection?): List<Selection> {
    val found = usable.flatMap { id -> leads[id].orEmpty().map { Selection(id, it) } }
    val top = last?.takeIf { it.pairing in usable }?.let { l -> found.firstOrNull { sameLead(l, it) } ?: l.takeIf { it.pairing !in leads } }
    return listOfNotNull(top) + found.filterNot { sameLead(last, it) }
}
