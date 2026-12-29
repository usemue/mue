package com.usemue.phone.walk.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.URLDecoder

/**
 * One Mue server in memory, behind the client's Http seam: the routes the phone uses, with Mue's per-member
 * Idempotency-Key replay. `down` refuses every request; `revoked` answers 401; `failWith` answers every request with
 * that status; `loseNextAnswer` does the work of the next write, then drops its answer (the phone sees a network
 * error). `meId` and `handle` are the member the phone signed in as; `tokens` its live sessions (any other gets 401).
 * `hold` runs once at the start of the next request, while it is out (to pair the phone again meanwhile, say).
 * `paths` lists every request, as "METHOD /path", and `idempotencyKeys` every write's key.
 */
class FakeMue(val name: String, val meId: String = "mb_alice", val handle: String = "alice") : Http {
    var down = false
    var revoked = false
    var failWith: Int? = null
    /** Lead threads the member may not read (403). */
    val forbidden = mutableSetOf<String>()
    var loseNextAnswer = false
    /** Messages per page of a thread: small, so paging back is exercised (Mue's is 200). */
    var pageSize = 2
    var requests = 0
    val paths = mutableListOf<String>()
    val idempotencyKeys = mutableListOf<String?>()
    @Volatile var tokens: Set<String> = setOf("token-$name")
    @Volatile var hold: (() -> Unit)? = null

    data class Thread(val messages: MutableList<Message> = mutableListOf())
    val projects = mutableListOf<Project>()
    val threads = mutableMapOf<String, Thread>()
    val leadPosts = mutableListOf<Pair<String, String>>() // slug, body
    private val replay = mutableMapOf<String, HttpResponse>()
    private var seq = 0

    private fun nextId(): String = "ms_" + "%026d".format(++seq)

    fun project(slug: String, title: String = "Project $slug", lead: String = "lead-bot", owner: String = meId): Project {
        val p = Project(slug, title, owner, lead, "th_$slug")
        projects += p
        threads.getOrPut(p.leadThread!!) { Thread() }
        return p
    }

    /** A post in a lead thread, by its lead unless said otherwise; `kind` "digest" is the system's feed digest. */
    fun post(slug: String, body: String, author: String? = "mb_lead", handle: String? = "lead-bot", kind: String = "post"): String = synchronized(lock) {
        val id = nextId()
        threads.getValue("th_$slug").messages += Message(id, author, kind, body, "2026-11-22T10:00:00Z", handle)
        id
    }

    private fun ok(body: JsonElement) = HttpResponse(200, body.toString())
    private fun err(status: Int, code: String, message: String) =
        HttpResponse(status, buildJsonObject { put("code", code); put("message", message) }.toString())

    /** Requests (and posts made by a test) can come from several threads at once: served one at a time. */
    private val lock = Any()

    override fun send(method: String, url: String, headers: Map<String, String>, body: String?): HttpResponse =
        synchronized(lock) { serve(method, url, headers, body) }

    private fun serve(method: String, url: String, headers: Map<String, String>, body: String?): HttpResponse {
        requests++
        paths += "$method /" + url.substringAfter("://").substringAfter('/')
        hold?.let { hold = null; it() }
        if (down) throw IOException("connection refused")
        if (revoked) return err(401, "unauthorized", "session revoked")
        failWith?.let { return err(it, "error", "HTTP $it") }
        if (headers["authorization"]?.removePrefix("Bearer ") !in tokens) return err(401, "unauthorized", "bad token")
        val path = url.substringAfter("://").substringAfter('/').let { "/$it" }
        val key = headers["idempotency-key"]
        if (method == "POST") idempotencyKeys += key
        if (method == "POST" && key != null) replay[key]?.let { return it }
        val res = route(method, path, body?.let { Json.parseToJsonElement(it).jsonObject })
        if (method == "POST" && key != null && res.status == 200) replay[key] = res
        if (method == "POST" && loseNextAnswer) {
            loseNextAnswer = false
            throw IOException("connection reset")
        }
        return res
    }

    private fun route(method: String, path: String, body: JsonObject?): HttpResponse {
        val p = path.substringBefore('?')
        val q = path.substringAfter('?', "").split('&').filter { it.isNotEmpty() }
            .associate { it.substringBefore('=') to URLDecoder.decode(it.substringAfter('='), Charsets.UTF_8) }
        return when {
            method == "GET" && p == "/v1/me" -> ok(buildJsonObject { put("member", buildJsonObject { put("id", meId); put("handle", handle) }) })
            method == "GET" && p == "/v1/projects" -> ok(buildJsonArray {
                projects.forEach { add(buildJsonObject { put("slug", it.slug); put("title", it.title); put("owner_id", it.ownerId); put("lead", it.lead); put("lead_thread", it.leadThread) }) }
            })
            method == "GET" && p.startsWith("/v1/threads/") -> {
                val id = p.removePrefix("/v1/threads/")
                if (id in forbidden) return err(403, "forbidden", "no grant")
                val t = threads[id] ?: return err(404, "not_found", "no thread")
                val before = q["before"] ?: NEWEST
                val older = t.messages.filter { it.id < before }
                val page = older.takeLast(pageSize)
                ok(buildJsonObject {
                    put("messages", buildJsonArray {
                        page.forEach { m -> add(buildJsonObject { put("id", m.id); put("author_id", m.authorId); put("kind", m.kind); put("body", m.body); put("created_at", m.createdAt); put("author", buildJsonObject { put("handle", m.authorHandle) }) }) }
                    })
                    put("older", if (older.size > page.size) page.first().id else null)
                })
            }
            method == "POST" && p.startsWith("/v1/projects/") && p.endsWith("/lead") -> {
                val slug = p.removePrefix("/v1/projects/").removeSuffix("/lead")
                val proj = projects.firstOrNull { it.slug == slug } ?: return err(404, "not_found", "no project $slug")
                val text = body!!["body"]!!.jsonPrimitive.content
                leadPosts += slug to text
                val id = nextId()
                threads.getValue(proj.leadThread!!).messages += Message(id, meId, "post", text, "2026-11-22T10:00:00Z", handle)
                ok(buildJsonObject { put("thread", proj.leadThread); put("message", id) })
            }
            else -> err(404, "not_found", "$method $p")
        }
    }
}

/**
 * Servers over fakes, in order, each paired under its fake's name (its pairing ID too); `unpaired` collects the 401s and
 * drops them from the list, as the app does.
 */
class Fleet(vararg fakes: FakeMue, val store: Store = MemoryStore(), var clock: Long = 1_000_000L) {
    val fakes = fakes.toList()
    val unpaired = mutableListOf<String>()
    private val all = fakes.map { Server(it.name, it.name, Mue("https://${it.name}.example", "token-${it.name}", it)) }
    val servers = Servers({ all.filter { it.name !in unpaired } }, store) { unpaired += it.name }
    fun fake(name: String) = fakes.first { it.name == name }
}

/** A reply target on a pairing (its short name defaults to the ID, as in `Fleet`), by project slug (its lead thread is `th_<slug>`, as in `FakeMue`). */
fun target(pairing: String, slug: String, server: String = pairing) = ServerProject(server, Project(slug, slug, null, "lead-bot", "th_$slug"), pairing)
