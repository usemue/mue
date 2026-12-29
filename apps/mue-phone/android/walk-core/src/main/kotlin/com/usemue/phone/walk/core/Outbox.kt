package com.usemue.phone.walk.core

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

// Replies (spoken or typed) on their way to a lead. Each one is saved first, with an Idempotency-Key made from its clip, then
// sent; a reply whose server is down (or signed this phone out) waits for the next flush. A retry after a lost answer
// sends the same key, so Mue keeps one post. A reply goes only to the pairing it was made for (by ID, not by name):
// once that pairing is forgotten or replaced, nothing else ever sends it.

sealed class Flushed {
    abstract val pending: Pending
    /** Posted: `message` is the post's ID in the lead thread (null if the server didn't say). */
    data class Sent(override val pending: Pending, val message: String? = null) : Flushed()
    /** Still queued: its server is down, or signed this phone out (or its pairing is gone: the app drops those). */
    data class Held(override val pending: Pending, val unpaired: Boolean) : Flushed()
    /** Mue refused it (the project is gone, say): dropped, with Mue's reason. */
    data class Refused(override val pending: Pending, val why: String) : Flushed()
}

class Outbox(private val servers: Servers, private val now: () -> Long = System::currentTimeMillis) {
    private val lock = Mutex()
    private val state get() = servers.store.state

    val size: Int get() = synchronized(state) { state.outbox.size }

    /** The replies still queued for one project's lead on one pairing, oldest first. */
    fun queued(pairing: String, project: String): List<Pending> = synchronized(state) {
        state.outbox.filter { it.pairing == pairing && it.project == project }
    }

    /** Queue a reply to the target's lead (saved before anything is sent); `spoken` false for a typed one. */
    fun add(target: ServerProject, text: String, clipId: String, spoken: Boolean = true): Pending = synchronized(state) {
        val p = Pending(clipId, target.pairing, target.server, target.project.slug, text, now(), spoken)
        if (state.outbox.none { it.id == clipId }) state.outbox += p
        servers.store.save()
        p
    }

    private fun drop(p: Pending) = synchronized(state) {
        state.outbox.removeAll { it.id == p.id }
        servers.store.save()
    }

    /** Send what is queued, oldest first. One flush at a time, so a reply is never in flight twice. */
    suspend fun flush(): List<Flushed> = lock.withLock {
        val queued = synchronized(state) { state.outbox.toList() }
        val out = mutableListOf<Flushed>()
        val stuck = mutableMapOf<String, Boolean>() // pairing → unpaired: the rest of its queue waits
        for (p in queued) {
            stuck[p.pairing]?.let { out += Flushed.Held(p, it); continue }
            val s = servers.byId(p.pairing)
            if (s == null) {
                stuck[p.pairing] = true
                out += Flushed.Held(p, true)
                continue
            }
            try {
                val message = servers.on(s) { it.mue.lead(p.project, if (p.spoken) "${p.text}\n\n$SPOKEN_TAG" else p.text, p.key) }
                drop(p)
                out += Flushed.Sent(p, message)
            } catch (e: SessionReplaced) {
                // Paired again while it was out: the new session sends it at the next flush.
                stuck[p.pairing] = false
                out += Flushed.Held(p, false)
            } catch (e: MueUnreachable) {
                stuck[p.pairing] = false
                out += Flushed.Held(p, false)
            } catch (e: MueError) {
                when {
                    e.status == 401 -> { stuck[p.pairing] = true; out += Flushed.Held(p, true) }
                    // The server itself failed, or something between (a redirect, a captive portal): try again later.
                    e.status >= 500 || e.status == 429 || e.status in 300..399 -> { stuck[p.pairing] = false; out += Flushed.Held(p, false) }
                    else -> { drop(p); out += Flushed.Refused(p, e.message ?: e.code) }
                }
            }
        }
        out
    }
}
