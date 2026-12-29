package com.usemue.phone.walk.core

import java.net.URI

// Which Mue thread a tapped link is, so it opens in the app's own thread screen: a bare `th_…` ID belongs to the
// server of the conversation it was written in; a `https://<server>/t/th_…` page belongs to the paired server at that
// address. Any other link opens outside the app, as before.

/** A Mue thread on one pairing (by its ID). */
data class ThreadRef(val pairing: String, val id: String)

private val THREAD_ID = Regex("th_[0-9a-z]{26}")

/** `id` is a whole Mue thread ID (`th_` and a lower-case ULID). */
fun isThreadId(id: String) = THREAD_ID.matches(id)

/**
 * The thread `url` shows, when it is a thread page (`/t/th_…`, a trailing `/`, query or fragment allowed) on one of
 * `servers` (each pairing's ID and URL, in order: the first at that address wins), else null. Only `https://` counts,
 * and the server's own path, if it has one, must come before `/t/`.
 */
fun threadAt(url: String, servers: List<Pair<String, String>>): ThreadRef? {
    val u = runCatching { URI(url) }.getOrNull() ?: return null
    if (!u.scheme.equals("https", ignoreCase = true) || u.host == null) return null
    val path = u.rawPath ?: return null
    for ((pairing, base) in servers) {
        val b = runCatching { URI(base.trim().trimEnd('/')) }.getOrNull() ?: continue
        if (!b.scheme.equals("https", ignoreCase = true) || !b.host.equals(u.host, ignoreCase = true)) continue
        if (port(b) != port(u)) continue
        val prefix = b.rawPath.orEmpty().trimEnd('/') + "/t/"
        if (!path.startsWith(prefix)) continue
        val id = path.substring(prefix.length).removeSuffix("/")
        if (isThreadId(id)) return ThreadRef(pairing, id)
    }
    return null
}

private fun port(u: URI) = if (u.port == -1) 443 else u.port
