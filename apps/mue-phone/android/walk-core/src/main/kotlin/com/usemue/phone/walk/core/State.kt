package com.usemue.phone.walk.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.io.File

// The phone's own durable state, one JSON file in the app's private storage: the replies still to send, and the lead
// last talked to. Mue keeps the conversation; tokens live elsewhere (encrypted).
//
// Everything here is keyed by the pairing's ID, never by its short name: Forget frees a name, and another server (or
// the same server signed in as someone else) can take it. Nothing queued or chosen for one pairing applies to another.

/** The lead last talked to: its pairing's ID, and the project (with its lead thread), so the next walk is one tap. */
data class Selection(val pairing: String, val project: Project)

/** Which lead this is: its pairing's ID and project slug. The project's title or lead thread may be read again since. */
fun Selection.leadKey() = pairing to project.slug

/**
 * Whether the walk's live talk (`talking`, null while it switches) is with the lead the screen shows (`shown`): the
 * same pairing and project, even if the project was read again since. Only then may the screen send or press keys.
 */
fun sameLead(talking: Selection?, shown: Selection?): Boolean =
    talking != null && shown != null && talking.leadKey() == shown.leadKey()

/**
 * A reply waiting to reach its lead: `id` is the clip's, and its Idempotency-Key is made from it. `pairing` is the
 * pairing it was made for, the only one it is ever sent to; `server` is that pairing's short name, to say aloud.
 * `spoken`: dictated (posted with the spoken tag, its outcome said aloud), or typed (posted as written, silently).
 */
data class Pending(val id: String, val pairing: String, val server: String, val project: String, val text: String, val createdAt: Long, val spoken: Boolean = true) {
    val key get() = "phone-reply-$id"
}

class WalkState(
    val outbox: MutableList<Pending> = mutableListOf(),
    /** Queued replies dropped that the member hasn't been told about (an older state file, a pairing gone while the app was closed). */
    var discarded: Int = 0,
    var last: Selection? = null,
) {
    fun queuedFor(pairing: String): Int = outbox.count { it.pairing == pairing }

    /** Drop the remembered lead and the queued replies of every pairing not in `known`; how many replies were dropped. */
    fun keepOnly(known: Set<String>): Int {
        if (last?.pairing !in known) last = null
        val before = outbox.size
        outbox.removeAll { it.pairing !in known }
        return before - outbox.size
    }
}

interface Store {
    val state: WalkState
    fun save()
}

/** Remember the lead talked to, for the next walk. */
fun Store.choose(selection: Selection) = synchronized(state) {
    state.last = selection
    save()
}

/** Forget every pairing but `known` (see `WalkState.keepOnly`), and save; how many queued replies were dropped. */
fun Store.keepOnly(known: Set<String>): Int = synchronized(state) { state.keepOnly(known).also { save() } }

/** At app start: drop what belongs to no pairing now (a crash between Forget and saving), counted in `discarded`. */
fun Store.sweep(known: Set<String>) = synchronized(state) {
    state.discarded += state.keepOnly(known)
    save()
}

/** The dropped replies the member hasn't been told about, taken: the count goes back to zero. */
fun Store.takeDiscarded(): Int = synchronized(state) {
    val n = state.discarded
    if (n > 0) { state.discarded = 0; save() }
    n
}

/** What to tell the member about queued replies that were dropped instead of sent. */
fun discardedSay(n: Int): String =
    if (n == 1) "One queued reply was not sent: the pairing it was made for is gone."
    else "$n queued replies were not sent: the pairing they were made for is gone."

class MemoryStore(override val state: WalkState = WalkState()) : Store {
    var saves = 0
    override fun save() { saves++ }
}

/**
 * A state file; written whole and renamed, so a crash leaves the old or the new file. A file that can't be read is set
 * aside (`<file>.bad-<time>`) rather than written over, and the app starts empty.
 */
class FileStore(private val file: File, now: () -> Long = System::currentTimeMillis) : Store {
    override val state: WalkState = load(now)

    private fun load(now: () -> Long): WalkState {
        if (!file.exists()) return WalkState()
        decode(file.readText())?.let { return it }
        file.renameTo(File("${file.path}.bad-${now()}"))
        return WalkState()
    }

    @Synchronized
    override fun save() {
        val tmp = File(file.path + ".tmp")
        tmp.writeText(encode(state))
        if (!tmp.renameTo(file)) throw IllegalStateException("could not write ${file.path}")
    }

    companion object {
        /**
         * The file's format. 2: keyed by pairing ID. Before it (no version): keyed by short name. The news cursors an
         * earlier version 2 file holds (`cursors`) are no longer read, and go at the next save. A queued reply's
         * `spoken` came later in version 2: a reply without it was dictated.
         */
        private const val VERSION = 2

        fun encode(s: WalkState): String = buildJsonObject {
            put("version", VERSION)
            put("outbox", buildJsonArray {
                for (p in s.outbox) add(buildJsonObject {
                    put("id", p.id); put("pairing", p.pairing); put("server", p.server); put("project", p.project); put("text", p.text)
                    put("created_at", p.createdAt); put("spoken", p.spoken)
                })
            })
            put("discarded", s.discarded)
            s.last?.let { l ->
                putJsonObject("last") {
                    put("pairing", l.pairing); put("slug", l.project.slug); put("title", l.project.title); put("lead", l.project.lead)
                    put("lead_thread", l.project.leadThread)
                }
            }
        }.toString()

        /**
         * The state, or null when the text isn't a state file. A file from before pairing IDs (no version) can't say
         * which pairing its replies were for, so they are dropped, never matched by name; they are counted in
         * `discarded`, for the member to hear.
         */
        fun decode(text: String): WalkState? {
            val o = runCatching { Json.parseToJsonElement(text).obj() }.getOrNull() ?: return null
            val s = WalkState()
            if ((o["version"] as? JsonPrimitive)?.content?.toIntOrNull() != VERSION) {
                s.discarded = o["outbox"].arr().size
                return s
            }
            for (p in o["outbox"].arr().mapNotNull { it.obj() }) {
                s.outbox += Pending(p.str("id") ?: continue, p.str("pairing") ?: continue, p.str("server") ?: continue, p.str("project") ?: continue,
                    p.str("text") ?: continue, (p["created_at"] as? JsonPrimitive)?.content?.toLongOrNull() ?: 0,
                    (p["spoken"] as? JsonPrimitive)?.booleanOrNull ?: true)
            }
            s.discarded = (o["discarded"] as? JsonPrimitive)?.content?.toIntOrNull() ?: 0
            s.last = o["last"].obj()?.let { l ->
                val slug = l.str("slug") ?: return@let null
                val thread = l.str("lead_thread") ?: return@let null
                Selection(l.str("pairing") ?: return@let null, Project(slug, l.str("title") ?: slug, null, l.str("lead"), thread))
            }
            return s
        }
    }
}
