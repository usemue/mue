package com.usemue.phone.walk.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Duration
import java.time.Instant

// "Needs me" on the phone: the asks waiting on the member (decisions, reviews and updates, as the web's Needs me page
// lists them) on every paired server, merged into one list, newest first. Shown and answered on the screen only:
// nothing here is read aloud.

/**
 * An open ask: `id` (qn_…), its thread (null for one with no thread, such as a configuration draft to approve), its
 * text, `pattern` (question, approval, review, fyi), the options to pick from (empty: a free answer), and for a draft
 * approval the draft's ID (`action.type` "config.merge").
 */
data class Ask(
    val id: String,
    val thread: String?,
    val title: String?,
    val body: String,
    val pattern: String,
    val options: List<String>,
    val blocking: Boolean,
    val createdAt: String,
    val channelPath: String?,
    val draft: String?,
    val deadline: String?,
    /** On a thread: whether the member may answer it (else it is shown read-only), and whom it was asked of. */
    val canAnswer: Boolean = true,
    val toHandle: String? = null,
)

/** An ask on one pairing (its ID and short name), as the Needs me list shows it. */
data class NeedsMeItem(val pairing: String, val server: String, val ask: Ask)

/** The badge an ask carries, as on the web: Review (approvals and reviews), Update (fyi), else Question. */
fun askKind(pattern: String): String = when (pattern) {
    "approval", "review" -> "Review"
    "fyi" -> "Update"
    else -> "Question"
}

/** What an ask is called in a list: its thread's title, "Configuration change" for a draft, else its first line. */
fun askTitle(ask: Ask): String = ask.title?.takeIf { it.isNotBlank() }
    ?: (if (ask.draft != null) "Configuration change" else null)
    ?: ask.body.lineSequence().firstOrNull { it.isNotBlank() }?.trim()?.trimStart('#')?.trim()?.take(120)
    ?: "Request"

/** The asks in a `GET /v1/needs-me` answer: its decisions, reviews and updates, each once (an approval can be in two). */
fun needsMeAsks(json: JsonElement): List<Ask> {
    val o = json.obj() ?: return emptyList()
    val seen = HashSet<String>()
    return listOf("decide", "review", "fyi").flatMap { k -> o[k].arr().mapNotNull { it.obj()?.let(::askOf) } }.filter { seen.add(it.id) }
}

/** One ask, as needs-me and a thread's `asks` give it; null without an ID. */
fun askOf(q: JsonObject): Ask? {
    val id = q.str("id") ?: return null
    val action = q["action"].obj()
    return Ask(
        id = id,
        thread = q.str("thread_id"),
        title = q.str("title"),
        body = q.str("body") ?: "",
        pattern = q.str("pattern") ?: "question",
        options = q["options"].arr().mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content },
        blocking = q.bool("blocking") ?: true,
        createdAt = q.str("created_at") ?: "",
        channelPath = q.str("channel_path"),
        draft = action?.takeIf { it.str("type") == "config.merge" }?.str("draft_id"),
        deadline = q.str("deadline"),
        canAnswer = q.bool("can_answer") ?: true,
        toHandle = q.str("to_handle"),
    )
}

/**
 * Every server's asks in one list, newest first (an unreadable time last); `read` holds the pairings whose asks were
 * read, `usable` the pairings in their order with their short names. A server no longer usable lists nothing.
 */
fun needsMeList(usable: List<Pair<String, String>>, read: Map<String, List<Ask>>): List<NeedsMeItem> {
    val items = usable.flatMap { (id, name) -> read[id].orEmpty().map { NeedsMeItem(id, name, it) } }
    return items.withIndex()
        .sortedWith(compareByDescending<IndexedValue<NeedsMeItem>> { instant(it.value.ask.createdAt) ?: Instant.MIN }.thenBy { it.index })
        .map { it.value }
}

/** How long ago, as the web says it: "now", "5m", "3h", "2d" ("" when the time can't be read). */
fun ago(at: String, now: Instant): String {
    val t = instant(at) ?: return ""
    val s = maxOf(0L, Duration.between(t, now).seconds)
    return when {
        s < 60 -> "now"
        s < 3600 -> "${Math.round(s / 60.0)}m"
        s < 86400 -> "${Math.round(s / 3600.0)}h"
        else -> "${Math.round(s / 86400.0)}d"
    }
}

internal fun instant(at: String): Instant? = runCatching { Instant.parse(at) }.getOrNull()
