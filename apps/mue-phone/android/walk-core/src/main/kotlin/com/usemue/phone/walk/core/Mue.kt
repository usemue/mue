package com.usemue.phone.walk.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder

// One Mue server, as the phone sees it: an ordinary Mue client like the CLI (a CLI session from a cli-login ticket),
// using only existing routes. Ported from apps/mue-voice/src/mue.ts.

/**
 * Mue answered with an error: `status` is the HTTP status, `code` Mue's error code; for a refused write, what was
 * `missing` (`summary`, `fields.commit`…) and what was `invalid` (each path and why), as its problem says.
 */
class MueError(
    val status: Int,
    val code: String,
    message: String,
    val missing: List<String> = emptyList(),
    val invalid: List<Pair<String, String>> = emptyList(),
) : Exception(message)

/** The server could not be reached at all (no answer, refused, DNS, timeout): `url` is its base URL. */
class MueUnreachable(val url: String, cause: Throwable) : Exception("$url: ${cause.message}", cause)

data class Me(val id: String, val handle: String)
data class Project(val slug: String, val title: String, val ownerId: String?, val lead: String?, val leadThread: String?)
data class Message(val id: String, val authorId: String?, val kind: String, val body: String, val createdAt: String, val authorHandle: String?)
/** One page of a thread, oldest first; `older` pages back, null at the thread's start. */
data class Page(val messages: List<Message>, val older: String?)

/** An HTTP answer: any status, with its body. */
data class HttpResponse(val status: Int, val body: String)

/** How the client talks HTTP; throws IOException when the server can't be reached. Tests pass a fake. */
fun interface Http {
    fun send(method: String, url: String, headers: Map<String, String>, body: String?): HttpResponse
}

/** How long a Mue request may take, answer included, before its server counts as unreachable. */
const val MUE_TIMEOUT_MS = 10_000

/** HttpURLConnection: on the JVM and on Android alike. */
object UrlHttp : Http {
    override fun send(method: String, url: String, headers: Map<String, String>, body: String?): HttpResponse {
        val c = URI(url).toURL().openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = MUE_TIMEOUT_MS
            c.readTimeout = MUE_TIMEOUT_MS
            c.instanceFollowRedirects = false
            for ((k, v) in headers) c.setRequestProperty(k, v)
            if (body != null) {
                c.doOutput = true
                c.outputStream.use { it.write(body.toByteArray()) }
            }
            val status = c.responseCode
            val stream = if (status >= 400) c.errorStream else c.inputStream
            return HttpResponse(status, stream?.use { it.readBytes().decodeToString() } ?: "")
        } finally {
            c.disconnect()
        }
    }
}

/**
 * Above every message ID (`ms_` + a ULID; `z` is the last letter of its alphabet). Reading a thread with `before` set
 * is paging, which Mue does not count as a read: the member's unread marks on the web stay as they are.
 */
val NEWEST = "ms_" + "z".repeat(26)

private fun enc(s: String) = URLEncoder.encode(s, Charsets.UTF_8).replace("+", "%20")

class Mue(base: String, private val token: String, private val http: Http = UrlHttp) {
    val base = base.trimEnd('/')

    private fun call(method: String, path: String, body: JsonObject? = null, key: String? = null): JsonElement {
        val headers = buildMap {
            put("authorization", "Bearer $token")
            put("content-type", "application/json")
            if (key != null) put("idempotency-key", key)
        }
        val res = try {
            http.send(method, base + path, headers, body?.toString())
        } catch (e: IOException) {
            throw MueUnreachable(base, e)
        }
        return parse(res)
    }

    fun me(): Me {
        val m = call("GET", "/v1/me").obj()?.get("member").obj() ?: throw MueError(500, "bad_response", "no member")
        return Me(m.str("id") ?: "", m.str("handle") ?: "")
    }

    fun projects(): List<Project> = call("GET", "/v1/projects").arr().mapNotNull { it.obj() }.map {
        Project(it.str("slug") ?: "", it.str("title") ?: it.str("slug") ?: "", it.str("owner_id"), it.str("lead"), it.str("lead_thread"))
    }

    /** The page of messages before `before` (NEWEST: the latest page), without moving the member's read cursor. */
    fun page(thread: String, before: String = NEWEST): Page {
        val o = call("GET", "/v1/threads/${enc(thread)}?before=${enc(before)}").obj() ?: JsonObject(emptyMap())
        val messages = o["messages"].arr().mapNotNull { it.obj() }.map {
            Message(it.str("id") ?: "", it.str("author_id"), it.str("kind") ?: "", it.str("body") ?: "", it.str("created_at") ?: "", it["author"].obj()?.str("handle"))
        }
        return Page(messages, o.str("older"))
    }

    /** The asks waiting on the member (`GET /v1/needs-me`): decisions, reviews and updates, each once. */
    fun needsMe(): List<Ask> = needsMeAsks(call("GET", "/v1/needs-me"))

    /** The live previews the member may open (`GET /v1/previews`); none on a server too old to have them. */
    fun previews(): List<Preview> = try {
        openPreviews(call("GET", "/v1/previews"))
    } catch (e: MueError) {
        if (e.status == 404) emptyList() else throw e
    }

    /** A thread as its screen shows it: the latest page (`before` pages back), its open asks and exits, and what the member may do. */
    fun thread(id: String, before: String? = null): ThreadView =
        threadView(call("GET", "/v1/threads/${enc(id)}" + (before?.let { "?before=${enc(it)}" } ?: "")))

    /** Answer an ask with `answer` (an option's exact text, or free text); a draft approval's "approve" merges the draft. */
    fun answer(ask: String, answer: String, key: String) {
        call("POST", "/v1/asks/${enc(ask)}/answer", buildJsonObject { put("answer", answer) }, key)
    }

    /** A configuration draft, with its diff. */
    fun draft(id: String): Draft = draftOf(call("GET", "/v1/config/drafts/${enc(id)}"))

    /** Take an exit (see `exitBody`); the thread's state after it. */
    fun exit(thread: String, body: JsonObject, key: String): String? =
        call("POST", "/v1/threads/${enc(thread)}/exit", body, key).obj()?.str("state")

    /** Post a comment on a thread; the new message's ID. */
    fun reply(thread: String, body: String, key: String): String? =
        call("POST", "/v1/threads/${enc(thread)}/messages", buildJsonObject { put("body", body) }, key).obj()?.str("id")

    /** Post to a project's lead; the new message's ID (null if the server didn't say). */
    fun lead(slug: String, body: String, key: String): String? =
        call("POST", "/v1/projects/${enc(slug)}/lead", buildJsonObject { put("body", body) }, key).obj()?.str("message")

    companion object {
        /** Trade a cli-login ticket (`mue ticket cli-login <handle>`) for a CLI session token on that server. */
        fun exchange(base: String, ticket: String, device: String, http: Http = UrlHttp): String {
            val url = base.trimEnd('/')
            val res = try {
                http.send("POST", "$url/v1/auth/exchange", mapOf("content-type" to "application/json"),
                    buildJsonObject { put("ticket", ticket.trim()); put("device", device) }.toString())
            } catch (e: IOException) {
                throw MueUnreachable(url, e)
            }
            return parse(res).obj()?.str("token") ?: throw MueError(res.status, "bad_response", "no token in the answer")
        }

        private fun parse(res: HttpResponse): JsonElement {
            val json = try {
                Json.parseToJsonElement(res.body)
            } catch (_: Exception) {
                JsonObject(emptyMap())
            }
            if (res.status !in 200..299) {
                val o = json.obj()
                throw MueError(
                    res.status, o?.str("code") ?: "error", o?.str("message") ?: o?.str("detail") ?: o?.str("title") ?: "HTTP ${res.status}",
                    o?.get("missing").arr().mapNotNull { (it as? JsonPrimitive)?.content },
                    o?.get("invalid").arr().mapNotNull { it.obj() }.map { (it.str("path") ?: "") to (it.str("message") ?: "") },
                )
            }
            return json
        }
    }
}

internal fun JsonElement?.obj(): JsonObject? = this as? JsonObject
internal fun JsonElement?.arr(): JsonArray = this as? JsonArray ?: JsonArray(emptyList())
internal fun JsonObject.str(k: String): String? = (this[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
internal fun JsonObject.bool(k: String): Boolean? = (this[k] as? JsonPrimitive)?.takeIf { !it.isString }?.content?.toBooleanStrictOrNull()
