package com.usemue.phone.walk.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

// A Mue thread on the phone's screen, as the web's thread page shows it: its messages, its open asks to answer, and the
// exits the member may take, with the checks and request bodies the server expects (see apps/mue's exits.ts). Only
// shown and tapped: nothing here is read aloud.

/** One message: `kind` is root, post, exit or event; `author` the handle (`system` for Mue itself). */
data class ThreadMessage(val id: String, val authorId: String?, val author: String, val kind: String, val body: String, val createdAt: String)

/** A field an exit takes: `type` string, markdown, url, number, enum (with `values`), member, thread, date or channel. */
data class ExitField(val name: String, val type: String, val required: Boolean, val values: List<String>)

/**
 * A successor body an exit asks for, under `key` (its `create` entry's ID, else `s<index>`); `many`: `count` 0..n.
 * `waiting`: the successor starts waiting on an ask the member writes (`start: waiting`), of `askPattern`.
 */
data class ExitBody(
    val key: String,
    val channel: String,
    val required: Boolean,
    val many: Boolean,
    val waiting: Boolean = false,
    val askPattern: String? = null,
)

/**
 * An exit of the thread's channel: `kind` settle, wait or fail. `summaryRequired`, `reasonRequired` (a fail's reason),
 * its fields, the successor bodies it asks for, for an exit that opens an ask of its own, that ask's pattern, and
 * whether it takes a learning (`optional`, `required`, or null).
 */
data class ExitSpec(
    val name: String,
    val kind: String,
    val description: String?,
    val summaryRequired: Boolean,
    val summaryMax: Int,
    val reasonRequired: Boolean,
    val fields: List<ExitField>,
    val bodies: List<ExitBody>,
    val askPattern: String?,
    val learning: String? = null,
)

/**
 * A thread as its screen shows it: the latest page of messages (`older` pages back), its open asks, its exits, and
 * whether the member may take one (`canSettle`) or reply (`canReply`).
 */
data class ThreadView(
    val id: String,
    val title: String,
    val state: String,
    val channelPath: String,
    val messages: List<ThreadMessage>,
    val older: String?,
    val asks: List<Ask>,
    val exits: List<ExitSpec>,
    val canSettle: Boolean,
    val canReply: Boolean,
)

fun threadView(json: JsonElement): ThreadView {
    val o = json.obj() ?: JsonObject(emptyMap())
    val t = o["thread"].obj() ?: JsonObject(emptyMap())
    val can = o["can"].obj()
    return ThreadView(
        id = t.str("id") ?: "",
        title = t.str("title") ?: "",
        state = t.str("state") ?: "",
        channelPath = t.str("channel_path") ?: "",
        messages = o["messages"].arr().mapNotNull { it.obj() }.map { m ->
            ThreadMessage(m.str("id") ?: "", m.str("author_id"), m["author"].obj()?.str("handle") ?: "system", m.str("kind") ?: "post", m.str("body") ?: "", m.str("created_at") ?: "")
        },
        older = o.str("older"),
        // Open asks only (answered ones are history); a timer's `wait` is not one to answer.
        asks = o["questions"].arr().mapNotNull { it.obj() }
            .filter { it["answered_at"].let { a -> a == null || a is JsonNull } && it.str("pattern") != "wait" }
            .mapNotNull(::askOf),
        exits = o["exits"].arr().mapNotNull { it.obj()?.let(::exitOf) },
        canSettle = can?.bool("settle") == true,
        canReply = can?.bool("reply") == true,
    )
}

private fun exitOf(x: JsonObject): ExitSpec? {
    val name = x.str("name") ?: return null
    val kind = x.str("kind") ?: "settle"
    val summary = x["summary"].obj()
    val fields = x["fields"].obj().orEmpty().mapNotNull { (k, v) ->
        val f = v.obj() ?: return@mapNotNull null
        ExitField(k, f.str("type") ?: "string", f.bool("required") == true, f["values"].arr().mapNotNull { (it as? JsonPrimitive)?.content })
    }
    val bodies = x["create"].arr().mapIndexedNotNull { i, e ->
        val c = e.obj() ?: return@mapIndexedNotNull null
        // A successor made from the plan's next task brings its own body.
        if (c["from_task"] != null && c["from_task"] !is JsonNull) return@mapIndexedNotNull null
        val waiting = c.str("start") == "waiting"
        ExitBody(c.str("id") ?: "s$i", c.str("channel") ?: "", c.str("body") == "required", c.str("count") == "0..n", waiting, c["ask"].obj()?.str("pattern")?.takeIf { waiting })
    }
    return ExitSpec(
        name = name,
        kind = kind,
        description = x.str("description"),
        summaryRequired = summary?.bool("required") == true,
        summaryMax = (summary?.get("max") as? JsonPrimitive)?.content?.toIntOrNull() ?: 4000,
        reasonRequired = kind == "fail" && x["reason"].obj()?.bool("required") != false,
        fields = fields,
        bodies = bodies,
        askPattern = x["ask"].obj()?.takeIf { kind == "wait" }?.let { it.str("pattern") ?: "question" },
        learning = x.str("learning")?.takeIf { it == "optional" || it == "required" },
    )
}

/** An ask the member writes: its text and its options as typed (comma-separated). */
data class AskForm(val body: String = "", val options: String = "")

/**
 * What the member filled in for an exit: by field name, by body key, the exit's own ask (its text and options), the
 * asks of its waiting successors (by body key) and its learning.
 */
data class ExitForm(
    val summary: String = "",
    val reason: String = "",
    val fields: Map<String, String> = emptyMap(),
    val bodies: Map<String, String> = emptyMap(),
    val askBody: String = "",
    val askOptions: String = "",
    val asks: Map<String, AskForm> = emptyMap(),
    val learning: String = "",
)

// The server's own checks (apps/mue/src/domain/exits.ts).
private val ISO_DATE = Regex("^\\d{4}-\\d{2}-\\d{2}(T[\\d:.]+Z?)?$")
private val URL = Regex("^https?://\\S+$")
/** What JavaScript's `Number(…)` reads as a finite number (the server's check): decimals, exponents, 0x/0o/0b literals. */
private val NUMBER = Regex("^[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?$|^0([xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)$")

/** The ask's options as typed: comma-separated, trimmed, the empty ones dropped. */
fun options(typed: String) = typed.split(',').map { it.trim() }.filter { it.isNotEmpty() }

/** A `0..n` body as typed: parts separated by a line of `---` (or more dashes), each trimmed, the empty ones dropped. */
fun bodyParts(typed: String) = typed.split(Regex("(?m)^\\s*-{3,}\\s*$")).map { it.trim() }.filter { it.isNotEmpty() }

/**
 * What stops the exit from being taken, before it is sent, as the server would say it: each a line naming the input
 * ("Summary is required", "rounds must be a number"). Empty when it can go. The server still decides.
 */
fun exitProblems(x: ExitSpec, f: ExitForm): List<String> = buildList {
    if (x.summaryRequired && f.summary.isBlank()) add("Summary is required.")
    if (f.summary.trim().length > x.summaryMax) add("Summary is longer than ${x.summaryMax} characters.")
    if (x.reasonRequired && f.reason.isBlank()) add("Reason is required.")
    for (field in x.fields) {
        val v = f.fields[field.name].orEmpty().trim()
        if (v.isEmpty()) {
            if (field.required) add("${field.name} is required.")
            continue
        }
        val problem = when (field.type) {
            "number" -> if (!NUMBER.matches(v) || v.toDoubleOrNull()?.isFinite() == false) "must be a number" else null
            "enum" -> if (v !in field.values) "must be one of ${field.values.joinToString(", ")}" else null
            "url" -> if (!URL.matches(v)) "must be an http(s) URL" else null
            "thread" -> if (!isThreadId(v)) "must be a thread ID (th_…)" else null
            "date" -> if (!ISO_DATE.matches(v)) "must be a date (2026-12-08)" else null
            "string" -> if (v.length > 500) "is longer than 500 characters" else null
            "markdown" -> if (v.length > 20_000) "is longer than 20000 characters" else null
            else -> null
        }
        if (problem != null) add("${field.name} $problem.")
    }
    // A `0..n` body may hold no part at all (no successor), as the server allows.
    for (b in x.bodies) if (b.required && !b.many && f.bodies[b.key].isNullOrBlank()) {
        add("The ${b.key} body (${b.channel}) is required.")
    }
    // A waiting successor's ask, checked for each successor it makes (none for a `0..n` body left empty).
    for (b in x.bodies) if (b.waiting && (!b.many || bodyParts(f.bodies[b.key].orEmpty()).isNotEmpty())) {
        askProblems(b.askPattern, f.asks[b.key] ?: AskForm(), " for ${b.key}")
    }
    x.askPattern?.let { askProblems(it, AskForm(f.askBody, f.askOptions), "") }
    if (x.learning == "required" && f.learning.isBlank()) add("Learning is required.")
}

/** An ask's checks (the server's `checkAsk`): text, and 2 to 5 options unless it is a question (at most 5). */
private fun MutableList<String>.askProblems(pattern: String?, a: AskForm, forWhat: String) {
    val opts = options(a.options)
    if (a.body.isBlank()) add("The question$forWhat is required.")
    if (pattern == "question" && opts.size > 5) add("A question$forWhat has at most 5 options.")
    if (pattern != "question" && opts.size !in 2..5) add("Give 2 to 5 options$forWhat.")
    if (opts.any { it.length > 60 }) add("An option is at most 60 characters.")
}

/** The request body of `POST /v1/threads/:id/exit`, as the web sends it: empty inputs left out, every field a string. */
fun exitBody(x: ExitSpec, f: ExitForm): JsonObject = buildJsonObject {
    put("exit", x.name)
    put("summary", f.summary.trim().takeIf { it.isNotEmpty() })
    put("fields", JsonObject(x.fields.mapNotNull { fd -> f.fields[fd.name]?.trim()?.takeIf { it.isNotEmpty() }?.let { fd.name to JsonPrimitive(it) } }.toMap()))
    put("bodies", JsonObject(x.bodies.mapNotNull { b ->
        val typed = f.bodies[b.key].orEmpty()
        if (b.many) bodyParts(typed).takeIf { it.isNotEmpty() }?.let { b.key to JsonArray(it.map(::JsonPrimitive)) }
        else typed.trim().takeIf { it.isNotEmpty() }?.let { b.key to JsonPrimitive(it) }
    }.toMap()))
    put("asks", JsonObject(x.bodies.filter { it.waiting }.associate { b -> b.key to askJson(f.asks[b.key] ?: AskForm()) }))
    put("reason", f.reason.trim().takeIf { x.kind == "fail" && it.isNotEmpty() })
    put("learning", f.learning.trim().takeIf { x.learning != null && it.isNotEmpty() }?.let { buildJsonObject { put("body", it) } } ?: JsonNull)
    if (x.askPattern != null) put("ask", askJson(AskForm(f.askBody, f.askOptions)))
}

private fun askJson(a: AskForm) = buildJsonObject {
    put("body", a.body.trim())
    put("options", JsonArray(options(a.options).map(::JsonPrimitive)))
}

/**
 * Why `answer` can't be sent for `ask`, as the server would refuse it, or null: it must have text, and an approval's or
 * review's answer must be one of its options (a question takes any answer).
 */
fun answerProblem(ask: Ask, answer: String): String? = when {
    answer.isBlank() -> "Write an answer first."
    ask.pattern != "question" && ask.options.isNotEmpty() && answer !in ask.options -> "Pick one of: ${ask.options.joinToString(", ")}."
    else -> null
}

/** One file a configuration draft changes: `before` null when it adds the file, `after` null when it deletes it. */
data class DraftFile(val path: String, val before: String?, val after: String?, val redacted: Boolean)

/** A configuration draft (`cd_…`): its title, `status` (open, applied, closed) and the files it changes. */
data class Draft(val id: String, val title: String, val status: String, val files: List<DraftFile>)

fun draftOf(json: JsonElement): Draft {
    val o = json.obj() ?: JsonObject(emptyMap())
    return Draft(
        id = o.str("id") ?: "",
        title = o.str("title") ?: "",
        status = o.str("status") ?: "",
        files = o["diff"].arr().mapNotNull { it.obj() }.map { d -> DraftFile(d.str("path") ?: "", d.str("before"), d.str("after"), d.bool("redacted") == true) },
    )
}

/** What a draft does to a file, in a word. */
fun DraftFile.change(): String = when {
    redacted -> "changed (hidden)"
    before == null -> "added"
    after == null -> "deleted"
    else -> "changed"
}

/**
 * Every change a draft makes to a file, as a unified diff: hunks headed `@@ -old,n +new,n @@`, each change with up to
 * `context` unchanged lines around it (`  ` kept, `- ` old, `+ ` new). Nothing is left out, however far apart the
 * changes are: what is approved is what is shown. Empty when nothing changed.
 */
fun lineDiff(before: String?, after: String?, context: Int = 3): List<String> {
    val a = before?.lines().orEmpty()
    val b = after?.lines().orEmpty()
    // What both start and end with is set aside first, so a large file with a small change is quick.
    var start = 0
    while (start < a.size && start < b.size && a[start] == b[start]) start++
    var end = 0
    while (end < a.size - start && end < b.size - start && a[a.size - 1 - end] == b[b.size - 1 - end]) end++
    if (start == a.size && start == b.size) return emptyList()
    val middle = edits(a.subList(start, a.size - end), b.subList(start, b.size - end))
    // The edits, with the context the common start and end give, as (kind, old index, new index).
    val ops = ArrayList<Triple<Char, Int, Int>>()
    for (i in maxOf(0, start - context) until start) ops += Triple(' ', i, i)
    for ((k, i, j) in middle) ops += Triple(k, i + start, j + start)
    for (n in 0 until minOf(context, end)) ops += Triple(' ', a.size - end + n, b.size - end + n)
    val changed = ops.indices.filter { ops[it].first != ' ' }
    val out = ArrayList<String>()
    var h = 0
    while (h < changed.size) {
        // A hunk runs on while the next change is within twice the context.
        var last = h
        while (last + 1 < changed.size && changed[last + 1] - changed[last] <= 2 * context + 1) last++
        val from = maxOf(0, changed[h] - context)
        val to = minOf(ops.size - 1, changed[last] + context)
        val part = ops.subList(from, to + 1)
        val olds = part.count { it.first != '+' }
        val news = part.count { it.first != '-' }
        val oldAt = part.firstOrNull { it.first != '+' }?.second?.plus(1) ?: part.first().second
        val newAt = part.firstOrNull { it.first != '-' }?.third?.plus(1) ?: part.first().third
        out += "@@ -$oldAt,$olds +$newAt,$news @@"
        for ((k, i, j) in part) out += when (k) {
            '-' -> "- ${a[i]}"
            '+' -> "+ ${b[j]}"
            else -> "  ${a[i]}"
        }
        h = last + 1
    }
    return out
}

/**
 * The shortest edit script from `a` to `b` (Myers): each line kept (' '), removed ('-') or added ('+'), with its index in
 * `a` and in `b`. Past [MAX_EDITS] differences it gives up on the shortest one: all of `a` removed, all of `b` added.
 */
private fun edits(a: List<String>, b: List<String>): List<Triple<Char, Int, Int>> {
    val n = a.size
    val m = b.size
    // The furthest x reached on each diagonal k = x - y, after d differences (-1: not reachable inside the grid).
    val off = n + m + 1
    val v = IntArray(2 * off + 1) { -1 }
    val trace = ArrayList<IntArray>() // v after each step d, for diagonals -d..d
    /** How diagonal `k` is reached at step `d` from `at` (step d - 1): the diagonal it came from and x after that edit. */
    fun from(d: Int, k: Int, at: (Int) -> Int): Pair<Int, Int>? {
        if (d == 0) return 0 to 0
        val down = if (k < d) at(k + 1) else -1 // a line added: from diagonal k + 1, x stays
        val right = if (k > -d && at(k - 1) >= 0) at(k - 1) + 1 else -1 // a line removed: from k - 1, x moves on
        val downOk = down >= 0 && down - k <= m
        val rightOk = right in 0..n
        return when {
            downOk && (!rightOk || right <= down) -> k + 1 to down
            rightOk -> k - 1 to right
            else -> null
        }
    }
    var found = -1
    for (d in 0..minOf(n + m, MAX_EDITS)) {
        for (k in -d..d step 2) {
            var x = from(d, k) { v[off + it] }?.second ?: -1
            if (x >= 0) while (x < n && x - k < m && a[x] == b[x - k]) x++
            v[off + k] = x
            if (x == n && x - k == m) found = d
        }
        trace += v.copyOfRange(off - d, off + d + 1)
        if (found >= 0) break
    }
    if (found < 0) return a.indices.map { Triple('-', it, 0) } + b.indices.map { Triple('+', n, it) }
    val out = ArrayList<Triple<Char, Int, Int>>()
    var x = n
    var y = m
    for (d in found downTo 1) {
        val prev = trace[d - 1]
        val (pk, start) = from(d, x - y) { k -> if (k in -(d - 1)..(d - 1)) prev[k + d - 1] else -1 }!!
        while (x > start) { x--; y--; out += Triple(' ', x, y) }
        if (pk == x - y + 1) { y--; out += Triple('+', x, y) } else { x--; out += Triple('-', x, y) }
    }
    while (x > 0) { x--; y--; out += Triple(' ', x, y) }
    return out.asReversed()
}

/** How many differences a file's diff looks for at most before it shows the old part and the new part whole. */
private const val MAX_EDITS = 1_000
