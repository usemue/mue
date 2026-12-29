package com.usemue.phone.walk.core

import kotlinx.serialization.json.JsonElement

// Live previews on the phone: an agent's running app, which the member opens in the phone's browser. The link is Mue's
// own (`url_open`): the browser signs in to Mue there, so the app hands over no credential. On the screen only.

/** A live preview the member may open: its name, its agent, the link, and when it ends if nobody uses it. */
data class Preview(val id: String, val name: String, val agent: String, val url: String, val idleExpiresAt: String)

/** The previews in a `GET /v1/previews` answer that the member may open now, newest first; only `https://` links count. */
fun openPreviews(json: JsonElement): List<Preview> = json.obj()?.get("previews").arr().mapNotNull { it.obj() }.mapNotNull { p ->
    val url = p.str("url_open")?.takeIf { it.startsWith("https://") }
    val id = p.str("id")
    if (id == null || url == null || p.bool("can_open") != true) return@mapNotNull null
    val agent = p.str("agent") ?: "an agent"
    // The same name the voice agent says (mue-voice): its title, else its thread's, else its agent's.
    Preview(id, (p.str("title") ?: p.str("thread_title"))?.takeIf { it.isNotBlank() } ?: "$agent's preview", agent, url, p.str("idle_expires_at") ?: "")
}
