package com.usemue.phone.walk.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.time.Instant

// A slow voice conversation with one project lead: its latest message is read on connect, the lead thread is read
// again every few seconds, and each new message is read after a chime. Play/pause records a reply and sends it,
// next skips (or cancels a recording), previous reads the message again. Only that lead thread is ever read.
// A reply can also be typed (`send`): it goes the same way, posted as written and never said aloud.
// What it is doing right now (`phase`) is shown on the screen and in the notification (`banner`).
// The whole conversation is also kept as written, for the screen (`conversation`), with the replies still queued:
// the pages read on connect, then earlier pages as the screen asks for them (`loadEarlier`), never read aloud.
// With read aloud off (`readAloud`, the header's switch), new messages are only shown: nothing is said by itself.

/** How often the lead thread is read while talking. */
const val POLL_MS = 8_000L

/** The longest wait between reads once they fail (the wait doubles from POLL_MS with each failure in a row). */
const val POLL_MAX_MS = 60_000L

/** How many pages back a read looks: for the lead's latest message on connect, or for messages since the last read. */
const val PAGES_MAX = 10

/** The walk's audio as the conversation needs it: the app plays it on the earbuds, tests script it. */
interface TalkAudio {
    /** Speak `text` until its end, or until a key stops it (which key it was). Keys pressed before are dropped. */
    suspend fun speak(text: String): Spoken

    /** The short chime before a new message: a key pressed while it plays stops it, and is returned (null: none). */
    suspend fun chime(): Key?

    /** The member's reply: the mic, a beep, then their words until play/pause (see `dictate`). */
    suspend fun record(): Recording

    /** Stop what is said or chimed now, at once, as next stops it (read aloud went off). Never a recording. */
    fun hush()
}

/** A message the member hears: a post by anyone else (the lead, or another member); digests and their own posts are not. */
fun heard(m: Message, me: String) = m.kind == "post" && m.authorId != me

/** How far a reply of mine got: posted, or queued (offline) until its server answers. */
enum class Delivery { SENT, QUEUED }

/**
 * What the conversation is doing: connecting (until the first read is done and something is said), reading a message
 * or a notice aloud (the chime too), listening to a reply, sending a reply just made, or waiting for the lead.
 */
enum class Phase { CONNECTING, READING, LISTENING, SENDING, WAITING }

/** How far back the screen's conversation goes: not read yet, earlier pages left, loading one, that failed, or all of it. */
enum class History { UNREAD, MORE, LOADING, FAILED, START }

/**
 * One message of the conversation as the screen shows it: a post in the lead thread (`id` is its message ID), or a
 * reply of mine still queued (`id` is its clip's). Mine go on the right, everyone else's on the left. `at` is ISO-8601;
 * `body` is as written (Markdown), without the spoken tag.
 */
data class ChatMessage(val id: String, val author: String?, val mine: Boolean, val at: String, val body: String, val delivery: Delivery = Delivery.SENT)

/** A post's written body, without the tag a spoken reply carries. */
fun written(body: String) = body.trimEnd().removeSuffix(SPOKEN_TAG).trimEnd()

/** A message as it is read: the lead's as it is, anyone else's with who wrote it. */
fun spoken(m: Message, lead: String?): String {
    val text = speakable(m.body).ifEmpty { "A message with nothing to read aloud. It's on the web." }
    return if (m.authorHandle == null || m.authorHandle == lead) text else "From ${m.authorHandle}. $text"
}

class LeadTalk(
    private val servers: Servers,
    val target: ServerProject,
    private val audio: TalkAudio,
    private val outbox: Outbox,
    private val now: () -> Long = System::currentTimeMillis,
    private val newClipId: () -> String,
) {
    private val thread = target.project.leadThread ?: throw IllegalArgumentException("${target.project.slug} has no lead thread")
    private val title = speakable(target.project.title)
    private val reading = Mutex()
    /** Guards the conversation and the phase: a read, a recorded reply and a typed one can change them together. */
    private val lock = Any()

    /** The newest message ID read in the thread, of any kind; null until the thread was first read. */
    private var seen: String? = null
    /** The first read succeeded and its message (or the ready line) wasn't said yet. */
    private var opening = false
    /** The trouble said last, so it is said once (and shown); null while reads work. */
    @Volatile var trouble: String? = null
        private set
    /** The last read failed for want of the server (no network, a server error): it is tried again. */
    @Volatile var offline = false
        private set
    /** A typed reply the server refused, shown on the screen (never said); cleared by the next typed reply. */
    @Volatile var note: String? = null
        private set
    private var failures = 0
    // What is going on, for `phase`: each a count, as they nest (a reply recorded while a message is read).
    private var connecting = true
    private var speaking = 0
    private var recording = 0
    private var sending = 0
    private val waiting = ArrayDeque<Message>()
    private val notices = ArrayDeque<String>()
    /** The member this phone signed in as, once the thread was read. */
    @Volatile private var self: Me? = null
    /** The page before the oldest one read, for `loadEarlier`; null at the thread's start. */
    private var older: String? = null

    /** How far back `conversation` goes; told through `onChange`. */
    @Volatile var history = History.UNREAD
        private set

    /**
     * Read aloud (the header's switch, on by default): new messages are chimed and read, and notices said. Off, they
     * are only shown: the newest becomes `current` (what Re-read reads), and nothing is said by itself. Turning it off
     * stops what is said or chimed now, at once, and drops what was waiting to be said. Re-read, the earbud keys and a
     * reply just made still speak: the member asked for them.
     */
    @Volatile var readAloud = true
        set(on) {
            val off = field && !on
            field = on
            if (off) {
                audio.hush()
                hold()
            }
        }

    /** Told after `conversation`, `current`, `history`, `phase`, `trouble`, `offline` or `note` changed (the walk's screen). */
    var onChange: () -> Unit = {}

    /** The message read last, which previous reads again; null while the lead hasn't said anything. */
    var current: Message? = null
        private set(m) {
            field = m
            onChange()
        }

    /**
     * The conversation as written, for the screen: the lead thread's posts, oldest first (digests, events, exits and
     * the root left out), then my replies still queued, oldest first. A queued reply becomes its post once sent.
     */
    @Volatile var conversation: List<ChatMessage> = emptyList()
        private set

    /** What it is doing now: listening comes first, then sending, reading, connecting; otherwise waiting. */
    val phase: Phase get() = synchronized(lock) {
        when {
            recording > 0 -> Phase.LISTENING
            sending > 0 -> Phase.SENDING
            speaking > 0 -> Phase.READING
            connecting -> Phase.CONNECTING
            else -> Phase.WAITING
        }
    }

    /** The screen's banner and the notification: what it is doing, with `lead` (who it talks to) and what is queued. */
    fun banner(lead: String): String = when (phase) {
        Phase.CONNECTING -> "Connecting to the $lead…"
        Phase.READING -> "Reading — $lead"
        Phase.LISTENING -> "Listening — tap Send or play/pause to send"
        Phase.SENDING -> "Sending…"
        Phase.WAITING -> {
            val queued = conversation.count { it.delivery == Delivery.QUEUED }
            val trouble = trouble
            when {
                offline -> "Offline — retrying" + if (queued > 0) " · $queued queued" else ""
                trouble != null -> trouble
                queued > 0 -> "Waiting for reply · $queued queued (offline)"
                else -> "Waiting for reply"
            }
        }
    }

    private fun look() = listOf(phase, trouble, offline, note)

    /** Change what `phase` and the banner come from; the screen is told when they changed. */
    private fun mark(change: () -> Unit) {
        val (before, after) = synchronized(lock) { look().also { change() } to look() }
        if (before != after) onChange()
    }

    /** New messages not read yet. */
    val queued: Int get() = waiting.size

    /** How long until the next read: POLL_MS, doubled for each failed read in a row, up to POLL_MAX_MS. */
    val nextPollMs: Long get() = (POLL_MS shl minOf(failures, 3)).coerceAtMost(POLL_MAX_MS)

    val ready get() = "Connected to $title. Press play to talk."

    /** Speak `text` (reading, for `phase`). */
    private suspend fun speak(text: String): Spoken = aloud { audio.speak(text) }

    /** While `block` runs, the phase is reading (unless something before it in `phase` goes on too). */
    private suspend fun <T> aloud(block: suspend () -> T): T {
        mark { speaking++; connecting = false }
        try {
            return block()
        } finally {
            mark { speaking-- }
        }
    }

    /** Say `text`; play/pause meanwhile replies and previous reads the last message again, as with nothing playing. */
    private suspend fun say(text: String) {
        when (speak(text)) {
            Spoken.TAP -> key(Key.TAP)
            Spoken.PREV -> key(Key.PREV)
            Spoken.DONE, Spoken.FAILED, Spoken.NEXT -> Unit
        }
    }

    /** My replies to this lead queued from before, then the first read, then the lead's latest message, or the ready line. */
    suspend fun connect() {
        outbox.queued(target.pairing, target.project.slug).takeIf { it.isNotEmpty() }?.let { q -> update { it + q.map(::queued) } }
        poll()
        catchUp()
    }

    /**
     * Read the lead thread: the first time, its latest message from someone else (the one connect reads); after
     * that, every message from someone else since the last read, oldest first, queued for `catchUp`. Then queued
     * replies are sent. A failure is said once (and that it's back, once it is), and the next read waits longer.
     * What happened to a typed reply is shown, never said.
     */
    suspend fun poll() = reading.withLock {
        val s = servers.byId(target.pairing)
        if (s == null) {
            failures++
            mark { offline = false }
            notice("${target.server} isn't paired any more. Pair it again in the app.")
            return@withLock
        }
        try {
            val after = seen
            val (posts, newest, back) = servers.on(s) { srv -> read(srv.mue, after, srv.me().also { self = it }.id) }
            val me = self!!.id
            if (after == null) {
                older = back
                history = if (back == null) History.START else History.MORE
            }
            add(posts)
            val messages = posts.filter { heard(it, me) }
            if (after == null) {
                current = messages.lastOrNull()
                opening = true
            } else {
                waiting.addAll(messages)
            }
            if (newest != null && newest > (seen ?: "")) seen = newest else if (seen == null) seen = ""
            failures = 0
            if (trouble != null) notices += "${target.server} is back."
            mark { trouble = null; offline = false }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            failures++
            mark { offline = unreachable(e) }
            notice(why(e))
        }
        report(outbox.flush().also(::delivered), live = null)
    }

    /** Posts not in the conversation yet, added to it (in the server's order, by message ID). */
    private fun add(posts: List<Message>) {
        val me = self?.id
        update { list ->
            val have = list.mapTo(HashSet()) { it.id }
            list + posts.filter { it.id !in have }.map { ChatMessage(it.id, it.authorHandle, it.authorId == me, it.createdAt, written(it.body)) }
        }
    }

    /**
     * For the screen, scrolled to the top: the earlier posts, a page back at a time until there is one to show (up to
     * PAGES_MAX pages; digests take whole pages), or the thread's start. Shown only: none is read aloud, queued to be
     * read or made current, and the newest read stays as it was. Does nothing until the thread was first read, while
     * a load is out, or at the start. A failure is shown (`History.FAILED`), not said; calling again retries it.
     */
    suspend fun loadEarlier() {
        val before = older ?: return
        if (history != History.MORE && history != History.FAILED) return
        val s = servers.byId(target.pairing) ?: return
        history = History.LOADING
        onChange()
        history = try {
            val (posts, back) = servers.on(s) { srv ->
                var page = srv.mue.page(thread, before)
                val all = page.messages.toMutableList()
                var pages = 1
                while (page.older != null && pages < PAGES_MAX && all.none { it.kind == "post" }) {
                    page = srv.mue.page(thread, page.older)
                    all.addAll(0, page.messages)
                    pages++
                }
                all.filter { it.kind == "post" } to page.older
            }
            older = back
            add(posts)
            if (back == null) History.START else History.MORE
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            History.FAILED
        }
        onChange()
    }

    /**
     * The conversation as `change` makes it from the one now, kept as posts in the server's order (by message ID), then
     * the queued replies. One change at a time, so none is lost; the screen is told when it changed.
     */
    private fun update(change: (List<ChatMessage>) -> List<ChatMessage>) {
        val changed = synchronized(lock) {
            val (queued, posted) = change(conversation).partition { it.delivery == Delivery.QUEUED }
            val next = posted.sortedBy { it.id } + queued
            (next != conversation).also { if (it) conversation = next }
        }
        if (changed) onChange()
    }

    private fun queued(p: Pending) = ChatMessage(p.id, self?.handle, true, Instant.ofEpochMilli(p.createdAt).toString(), p.text, Delivery.QUEUED)

    /**
     * After a flush: a reply to this lead that was sent becomes its post (once, even when a read saw it first), one
     * that was refused goes, one held stays queued.
     */
    private fun delivered(results: List<Flushed>) = update { before ->
        var list = before
        for (r in results) {
            val p = r.pending
            if (p.pairing != target.pairing || p.project != target.project.slug) continue
            list = when (r) {
                is Flushed.Held -> if (list.any { it.id == p.id }) list else list + queued(p)
                is Flushed.Refused -> list.filter { it.id != p.id }
                is Flushed.Sent -> list.filter { it.id != p.id } + listOfNotNull(r.message?.takeIf { id -> list.none { it.id == id } }?.let {
                    ChatMessage(it, self?.handle, true, Instant.ofEpochMilli(now()).toString(), p.text)
                })
            }
        }
        list
    }

    /**
     * What a flush did to my replies, each told as it was made: the spoken ones said (`flushSay`), the typed ones
     * shown. `live` is the reply just made (spoken or typed; null: none). What is said about the spoken ones is said
     * now when `live` is one of them, just recorded (`early`: its recording broke off), else kept for the next read
     * (`catchUp`). The last typed reply refused shows in `note`, with its words; typed ones are never said.
     */
    private suspend fun report(flushed: List<Flushed>, live: String?, early: Boolean = false) {
        val (spoken, typed) = flushed.partition { it.pending.spoken }
        val lines = flushSay(spoken, live, early)
        if (spoken.any { it.pending.id == live }) for (s in lines) say(s) else notices.addAll(lines)
        val r = typed.filterIsInstance<Flushed.Refused>().lastOrNull() ?: return
        mark { note = refusal(r, r.pending.id == live, words = true) }
    }

    private fun notice(text: String) {
        if (text == trouble) return
        mark { trouble = text }
        notices += text
    }

    /** A failure that is the network's or the server's, not a refusal: the same reads will work once it is back. */
    private fun unreachable(e: Exception) = !(e is MueError && e.status < 500 && e.status != 429 && e.status !in 300..399)

    private fun why(e: Exception) = when {
        e is MueError && e.status == 401 -> "${target.server} isn't paired any more. Pair it again in the app."
        e is MueError && (e.status == 403 || e.status == 404) -> "I can't read the $title lead's thread."
        e is MueError && e.status < 500 && e.status != 429 && e.status !in 300..399 -> "${target.server} said: ${e.message}"
        else -> "I can't reach ${target.server}. I'll keep trying."
    }

    /**
     * The posts read and the newest message ID in the thread (null when it is empty). With no `after` (the first
     * read): every post in the pages read, back to the latest message from someone else, looking back up to PAGES_MAX
     * pages (a lead thread carries many digests). Otherwise: every post after `after`, paging back until it is in the
     * window. Read without marking the thread read for the member. Also the page before the oldest one read (null at
     * the thread's start).
     */
    private fun read(mue: Mue, after: String?, me: String): Triple<List<Message>, String?, String?> {
        var page = mue.page(thread)
        val all = page.messages.toMutableList()
        val newest = all.lastOrNull()?.id
        var pages = 1
        fun more() = page.older != null && pages < PAGES_MAX &&
            if (after == null) all.none { heard(it, me) } else (all.firstOrNull()?.id ?: "") > after
        while (more()) {
            page = mue.page(thread, page.older!!)
            all.addAll(0, page.messages)
            pages++
        }
        val posts = all.filter { it.kind == "post" }
        return Triple(if (after == null) posts else posts.filter { it.id > after }, newest, page.older)
    }

    /**
     * Say what changed (the server gone or back, queued replies sent), then, after connecting, the latest message or
     * the ready line, then each new message in turn, a chime before each. A key during the chime acts on that message:
     * play/pause replies to it, next skips it (both make it the current one, unread), previous reads the current one
     * again first. The phase stays reading from the first line to the last. With read aloud off, nothing is said.
     */
    suspend fun catchUp() {
        var held = false
        try {
            while (true) {
                if (!readAloud) hold()
                if (notices.isEmpty() && !opening && waiting.isEmpty()) return
                if (!held) mark { speaking++; held = true }
                notices.removeFirstOrNull()?.let { say(it); continue }
                if (opening) {
                    opening = false
                    current?.let { read(it) } ?: say(ready)
                    continue
                }
                val m = waiting.removeFirst()
                when (aloud { audio.chime() }) {
                    null -> read(m)
                    Key.TAP -> { current = m; reply() }
                    // Not back to `m` when read aloud went off during its chime and a newer one was made current.
                    Key.NEXT -> if (m.id > (current?.id ?: "")) current = m
                    Key.PREV -> current?.let { waiting.addFirst(m); read(it) } ?: read(m)
                }
            }
        } finally {
            mark { if (held) speaking--; connecting = false }
        }
    }

    /** Read aloud is off: what was waiting to be said is dropped, the newest message becoming the current one. */
    private fun hold() {
        notices.clear()
        opening = false
        waiting.lastOrNull()?.let { current = it }
        waiting.clear()
    }

    /** Read `m` from the start: next skips it, previous starts it again, play/pause stops it to reply. */
    private suspend fun read(m: Message) {
        current = m
        while (true) when (speak(spoken(m, target.project.lead))) {
            Spoken.PREV -> continue
            Spoken.TAP -> return reply()
            Spoken.DONE, Spoken.FAILED, Spoken.NEXT -> return
        }
    }

    /** A key with nothing playing: play/pause replies, previous reads the last message again, next has nothing to skip. */
    suspend fun key(k: Key) = when (k) {
        Key.TAP -> reply()
        Key.PREV -> current?.let { read(it) } ?: say(ready)
        Key.NEXT -> Unit
    }

    /**
     * Record a reply and send it at once (no read-back), with its own Idempotency-Key; offline, it waits in the outbox.
     * If the recognizer broke off, what was heard is sent, and the member told so. The phase goes listening, sending,
     * then reading what is said about it.
     */
    suspend fun reply() {
        mark { recording++; connecting = false }
        val r = try {
            audio.record()
        } catch (e: Throwable) {
            mark { recording-- }
            throw e
        }
        mark { recording--; speaking++; if (r is Recording.Said) sending++ }
        try {
            when (r) {
                is Recording.Said -> {
                    val id = newClipId()
                    val flushed = try { queue(id, r.text, spoken = true) } finally { mark { sending-- } }
                    report(flushed, live = id, early = r.interrupted != null)
                }
                Recording.Empty -> say("Nothing heard.")
                Recording.Cancelled -> say("Cancelled.")
                is Recording.Failed -> say(r.why)
            }
        } finally {
            mark { speaking-- }
        }
    }

    /**
     * A typed reply: queued and sent as a spoken one is (the outbox, its own Idempotency-Key), but posted as written
     * and never said aloud: its bubble shows how far it got, and a refusal shows in `note`. Spoken replies queued
     * earlier and sent with it are told at the next read (`catchUp`). Fine while a message is read, a reply recorded
     * or the thread read. Blank text is ignored (false); otherwise true, and the reply is in the outbox (and the
     * conversation) before this first suspends.
     */
    suspend fun send(text: String): Boolean {
        val t = text.trim()
        if (t.isEmpty()) return false
        val id = newClipId()
        mark { sending++; note = null }
        try {
            report(queue(id, t, spoken = false), live = id)
        } finally {
            mark { sending-- }
        }
        return true
    }

    /** A reply into the outbox, shown at once (queued), then the outbox flushed; its bubble follows how it went. */
    private suspend fun queue(id: String, text: String, spoken: Boolean): List<Flushed> {
        val p = outbox.add(target, text, id, spoken)
        update { it + queued(p) }
        return outbox.flush().also(::delivered)
    }
}
