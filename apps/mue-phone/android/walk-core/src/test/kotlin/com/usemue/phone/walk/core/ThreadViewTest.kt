package com.usemue.phone.walk.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class ThreadViewTest {
    /** A server answering each "METHOD /path" with the JSON given (404 otherwise); `sent` keeps each request and its body. */
    private class Canned(val answers: Map<String, Pair<Int, String>>) : Http {
        val sent = mutableListOf<Triple<String, Map<String, String>, String?>>()
        override fun send(method: String, url: String, headers: Map<String, String>, body: String?): HttpResponse {
            val key = "$method /" + url.substringAfter("://").substringAfter('/')
            sent += Triple(key, headers, body)
            val (status, json) = answers[key] ?: (404 to """{"code":"not_found","title":"Not found"}""")
            return HttpResponse(status, json)
        }
    }

    private fun ask(id: String, pattern: String, at: String, blocking: Boolean = true, thread: String? = "th_x", title: String? = "T $id", extra: String = "") =
        """{"id":"$id","thread_id":${thread?.let { "\"$it\"" } ?: "null"},"to_kind":"member","to_id":"mb_me","body":"Body of $id","pattern":"$pattern",
           "options":["approve","reject"],"deadline":null,"blocking":$blocking,"action":null,"created_at":"$at","title":${title?.let { "\"$it\"" } ?: "null"},
           "channel_id":"ch_1","lead_of":null,"channel_path":"mue/our-work/implement"$extra}"""

    // ---- needs me -----------------------------------------------------------------------------

    @Test fun `needs-me lists decisions, reviews and updates once each, with draft approvals`() {
        val json = """{
          "decide":[${ask("qn_a", "approval", "2026-12-08T10:00:00Z")}, ${ask("qn_b", "question", "2026-12-08T11:00:00Z")}],
          "review":[${ask("qn_a", "approval", "2026-12-08T10:00:00Z")},
                    ${ask("qn_d", "approval", "2026-12-08T09:00:00Z", blocking = false, thread = null, title = null)
                        .replace("\"action\":null", "\"action\":{\"type\":\"config.merge\",\"draft_id\":\"cd_1\",\"version\":3}")}],
          "fyi":[${ask("qn_c", "fyi", "2026-12-08T12:00:00Z", blocking = false)}],
          "stale":[], "activity":[]}"""
        val asks = needsMeAsks(Json.parseToJsonElement(json))
        assertEquals(listOf("qn_a", "qn_b", "qn_d", "qn_c"), asks.map { it.id })
        val draft = asks.first { it.id == "qn_d" }
        assertEquals("cd_1", draft.draft)
        assertNull(draft.thread)
        assertEquals("Configuration change", askTitle(draft))
        assertEquals(listOf("approve", "reject"), draft.options)
        assertEquals(listOf("Review", "Question", "Review", "Update"), asks.map { askKind(it.pattern) })
        // Odd answers read as nothing rather than failing.
        assertEquals(emptyList<Ask>(), needsMeAsks(Json.parseToJsonElement("[]")))
        assertEquals(emptyList<Ask>(), needsMeAsks(Json.parseToJsonElement("""{"decide":[{"no":"id"}, 3]}""")))
    }

    @Test fun `the previews listed are the live ones the member may open, by an https link`() {
        fun p(id: String, open: Boolean = true, url: String? = "https://a.example/v1/previews/$id/open", title: String? = "T $id", thread: String? = "Thread") =
            """{"id":"$id","thread":"th_x","title":${title?.let { "\"$it\"" }},"thread_title":${thread?.let { "\"$it\"" }},"agent":"bot","can_open":$open,
                "url_open":${url?.let { "\"$it\"" }},"idle_expires_at":"2026-12-24T12:00:00.000Z"}"""
        val rows = listOf(p("pv_1"), p("pv_2", title = null), p("pv_3", title = null, thread = null), p("pv_no", open = false), p("pv_starting", url = null), p("pv_odd", url = "intent://x"))
        fun mue(status: Int, json: String) = Mue("https://a.example", "t", Canned(mapOf("GET /v1/previews" to (status to json))))
        assertEquals(
            listOf("pv_1" to "T pv_1", "pv_2" to "Thread", "pv_3" to "bot's preview"),
            mue(200, """{"enabled":true,"previews":[${rows.joinToString()}]}""").previews().map { it.id to it.name },
        )
        assertEquals("https://a.example/v1/previews/pv_1/open", mue(200, """{"previews":[${rows[0]}]}""").previews().single().url)
        // Off, odd or older than previews: none. Anything else the server refuses is said.
        assertEquals(emptyList<Preview>(), mue(200, """{"enabled":false,"previews":[]}""").previews())
        assertEquals(emptyList<Preview>(), mue(200, "[]").previews())
        assertEquals(emptyList<Preview>(), Mue("https://a.example", "t", Canned(emptyMap())).previews())
        assertEquals(500, runCatching { mue(500, "{}").previews() }.exceptionOrNull().let { (it as MueError).status })
    }

    @Test fun `every server's asks merge into one list, newest first`() {
        fun a(id: String, at: String) = Ask(id, "th_$id", id, "", "question", emptyList(), true, at, null, null, null)
        val read = mapOf(
            "pa_a" to listOf(a("a1", "2026-12-08T10:00:00Z"), a("a2", "not a time")),
            "pa_b" to listOf(a("b1", "2026-12-08T11:00:00Z"), a("b2", "2026-12-08T09:00:00Z")),
            "pa_gone" to listOf(a("g1", "2026-12-08T12:00:00Z")),
        )
        val list = needsMeList(listOf("pa_a" to "alpha", "pa_b" to "beta"), read)
        assertEquals(listOf("beta/b1", "alpha/a1", "beta/b2", "alpha/a2"), list.map { "${it.server}/${it.ask.id}" })
        assertEquals(emptyList<NeedsMeItem>(), needsMeList(listOf("pa_a" to "alpha"), emptyMap()))
    }

    @Test fun `the Mue client reads needs-me from each server`() {
        val alpha = Canned(mapOf("GET /v1/needs-me" to (200 to """{"decide":[${ask("qn_1", "question", "2026-12-08T10:00:00Z")}],"review":[],"fyi":[]}""")))
        val beta = Canned(mapOf("GET /v1/needs-me" to (200 to """{"decide":[],"review":[],"fyi":[${ask("qn_2", "fyi", "2026-12-08T11:00:00Z", blocking = false)}]}""")))
        val read = mapOf("pa_a" to Mue("https://a.example", "t", alpha).needsMe(), "pa_b" to Mue("https://b.example", "t", beta).needsMe())
        assertEquals(listOf("qn_2", "qn_1"), needsMeList(listOf("pa_a" to "a", "pa_b" to "b"), read).map { it.ask.id })
        assertEquals("Bearer t", alpha.sent.single().second["authorization"])
    }

    @Test fun `relative times read as on the web`() {
        val now = Instant.parse("2026-12-08T12:00:00Z")
        assertEquals("now", ago("2026-12-08T11:59:30Z", now))
        assertEquals("now", ago("2026-12-08T12:05:00Z", now)) // a clock ahead
        assertEquals("5m", ago("2026-12-08T11:55:00Z", now))
        assertEquals("3h", ago("2026-12-08T09:00:00Z", now))
        assertEquals("2d", ago("2026-12-06T12:00:00Z", now))
        assertEquals("", ago("yesterday", now))
    }

    @Test fun `an ask's title falls back to a draft's name, then its first line`() {
        fun a(title: String?, body: String, draft: String? = null) = Ask("qn", null, title, body, "question", emptyList(), true, "", null, draft, null)
        assertEquals("Thread", askTitle(a("Thread", "x")))
        assertEquals("Configuration change", askTitle(a(null, "x", draft = "cd_1")))
        assertEquals("Ship it?", askTitle(a("", "\n## Ship it?\nmore")))
        assertEquals("Request", askTitle(a(null, "  \n")))
    }

    // ---- a thread ---------------------------------------------------------------------------------

    private val thread = """{
      "thread":{"id":"th_01jq7zk3v9w2x4y6b8c0d1e2f3","title":"Fix it","state":"waiting","channel_path":"mue/our-work/implement"},
      "messages":[{"id":"ms_1","author_id":"mb_a","kind":"root","body":"Start","created_at":"2026-12-08T10:00:00Z","author":{"handle":"robin"}},
                  {"id":"ms_2","author_id":null,"kind":"event","body":"Claimed","created_at":"2026-12-08T10:01:00Z","author":{"id":null,"handle":"system"}}],
      "older":"ms_0",
      "questions":[{"id":"qn_open","to_kind":"member","body":"Which?","pattern":"question","options":["a","b"],"answered_at":null,"blocking":true,"can_answer":true,"to_handle":"robin"},
                   {"id":"qn_done","to_kind":"member","body":"Old","pattern":"question","options":[],"answered_at":"2026-12-08T10:00:00Z","blocking":true,"can_answer":true},
                   {"id":"qn_wait","to_kind":"system","body":"timer","pattern":"wait","options":null,"answered_at":null,"blocking":true,"can_answer":false},
                   {"id":"qn_ro","to_kind":"member","body":"Theirs","pattern":"review","options":["ok","no"],"answered_at":null,"blocking":true,"can_answer":false,"to_handle":"bob"}],
      "exits":[
        {"name":"done","kind":"settle","summary":{"required":true,"max":10},"fields":{"pr":{"type":"url","required":true},"n":{"type":"number"}}},
        {"name":"increase_budget","kind":"settle","fields":{"rounds":{"type":"number","required":true}},"create":[{"id":"fix","channel":"../fix","body":"required"},{"channel":"../next","from_task":"next"},{"channel":"../parts","body":"optional","count":"0..n"}]},
        {"name":"question","kind":"wait","ask":{"pattern":"approval","to":"owner"}},
        {"name":"give_up","kind":"fail"},
        {"name":"drop","kind":"fail","reason":{"required":false}},
        {"name":"pick","kind":"settle","fields":{"size":{"type":"enum","values":["s","m"],"required":true},"t":{"type":"thread"},"d":{"type":"date"},"s":{"type":"string"}}}
      ],
      "can":{"settle":true,"reply":false,"claim":false}}"""

    private fun view() = threadView(Json.parseToJsonElement(thread))
    private fun exit(name: String) = view().exits.first { it.name == name }

    @Test fun `a thread reads with its open asks and exits`() {
        val v = view()
        assertEquals("Fix it", v.title)
        assertEquals("waiting", v.state)
        assertEquals("mue/our-work/implement", v.channelPath)
        assertEquals(listOf("robin/root/Start", "system/event/Claimed"), v.messages.map { "${it.author}/${it.kind}/${it.body}" })
        assertEquals("ms_0", v.older)
        assertEquals(listOf("qn_open", "qn_ro"), v.asks.map { it.id })
        assertFalse(v.asks[1].canAnswer)
        assertEquals("bob", v.asks[1].toHandle)
        assertTrue(v.canSettle)
        assertFalse(v.canReply)
        val budget = exit("increase_budget")
        assertEquals(listOf(ExitField("rounds", "number", true, emptyList())), budget.fields)
        assertEquals(listOf(ExitBody("fix", "../fix", true, false), ExitBody("s2", "../parts", false, true)), budget.bodies)
        assertEquals("approval", exit("question").askPattern)
        assertTrue(exit("give_up").reasonRequired)
        assertFalse(exit("drop").reasonRequired)
        assertTrue(exit("done").summaryRequired)
        assertEquals(10, exit("done").summaryMax)
        assertEquals(listOf("s", "m"), exit("pick").fields.first { it.name == "size" }.values)
    }

    @Test fun `an exit is checked before it is sent, as the server checks it`() {
        assertEquals(listOf("Summary is required.", "pr is required."), exitProblems(exit("done"), ExitForm()))
        assertEquals(
            listOf("Summary is longer than 10 characters.", "pr must be an http(s) URL.", "n must be a number."),
            exitProblems(exit("done"), ExitForm(summary = "much too long", fields = mapOf("pr" to "github.com/x", "n" to "1d"))),
        )
        assertEquals(emptyList<String>(), exitProblems(exit("done"), ExitForm(summary = "ok", fields = mapOf("pr" to "https://x/1", "n" to "-1.5e3"))))
        assertEquals(emptyList<String>(), exitProblems(exit("done"), ExitForm(summary = "ok", fields = mapOf("pr" to "https://x/1", "n" to "0x1F"))))
        assertEquals(listOf("n must be a number."), exitProblems(exit("done"), ExitForm(summary = "ok", fields = mapOf("pr" to "https://x/1", "n" to "1e999"))))
        // increase_budget: the rounds and the fix body; the 0..n parts may be empty.
        assertEquals(listOf("rounds is required.", "The fix body (../fix) is required."), exitProblems(exit("increase_budget"), ExitForm()))
        assertEquals(emptyList<String>(), exitProblems(exit("increase_budget"), ExitForm(fields = mapOf("rounds" to "2"), bodies = mapOf("fix" to "Do this"))))
        assertEquals(listOf("Reason is required."), exitProblems(exit("give_up"), ExitForm()))
        assertEquals(emptyList<String>(), exitProblems(exit("drop"), ExitForm()))
        assertEquals(listOf("The question is required.", "Give 2 to 5 options."), exitProblems(exit("question"), ExitForm(askOptions = "only one")))
        assertEquals(emptyList<String>(), exitProblems(exit("question"), ExitForm(askBody = "Ship?", askOptions = "yes, no")))
        assertEquals(
            listOf("size must be one of s, m.", "t must be a thread ID (th_…).", "d must be a date (2026-12-08)."),
            exitProblems(exit("pick"), ExitForm(fields = mapOf("size" to "xl", "t" to "th_1", "d" to "Dec 8"))),
        )
        assertEquals(emptyList<String>(), exitProblems(exit("pick"), ExitForm(fields = mapOf("size" to "m", "t" to "th_01jq7zk3v9w2x4y6b8c0d1e2f3", "d" to "2026-12-08T10:00:00Z"))))
        assertEquals(listOf("s is longer than 500 characters."), exitProblems(exit("pick"), ExitForm(fields = mapOf("size" to "s", "s" to "x".repeat(501)))))
    }

    @Test fun `an exit's request body is what the web sends`() {
        fun body(name: String, f: ExitForm) = exitBody(exit(name), f).toString()
        assertEquals(
            """{"exit":"increase_budget","summary":null,"fields":{"rounds":"3"},"bodies":{"fix":"Fix the flake","s2":["one","two"]},"asks":{},"reason":null,"learning":null}""",
            body("increase_budget", ExitForm(summary = " ", fields = mapOf("rounds" to " 3 ", "stray" to "x"), bodies = mapOf("fix" to " Fix the flake\n", "s2" to "one\n---\n two \n ---\n\n"))),
        )
        assertEquals(
            """{"exit":"done","summary":"Shipped","fields":{"pr":"https://x/1"},"bodies":{},"asks":{},"reason":null,"learning":null}""",
            body("done", ExitForm(summary = "Shipped", fields = mapOf("pr" to "https://x/1", "n" to ""), reason = "ignored")),
        )
        assertEquals("""{"exit":"give_up","summary":null,"fields":{},"bodies":{},"asks":{},"reason":"Stuck","learning":null}""", body("give_up", ExitForm(reason = "Stuck")))
        assertEquals(
            """{"exit":"question","summary":null,"fields":{},"bodies":{},"asks":{},"reason":null,"learning":null,"ask":{"body":"Ship?","options":["yes","no"]}}""",
            body("question", ExitForm(askBody = "Ship? ", askOptions = "yes, ,no,")),
        )
    }

    @Test fun `an answer is checked as the server checks it`() {
        fun a(pattern: String, options: List<String>) = Ask("qn", "th", null, "", pattern, options, true, "", null, null, null)
        assertEquals("Write an answer first.", answerProblem(a("question", emptyList()), "  "))
        assertNull(answerProblem(a("question", listOf("a", "b")), "my own answer"))
        assertEquals("Pick one of: approve, reject.", answerProblem(a("approval", listOf("approve", "reject")), "maybe"))
        assertNull(answerProblem(a("approval", listOf("approve", "reject")), "approve"))
        assertNull(answerProblem(a("review", emptyList()), "Looks good"))
    }

    @Test fun `the client posts answers, exits and replies with their keys, and reads refusals`() {
        val id = "th_01jq7zk3v9w2x4y6b8c0d1e2f3"
        val server = Canned(mapOf(
            "GET /v1/threads/$id" to (200 to thread),
            "GET /v1/threads/$id?before=ms_0" to (200 to """{"thread":{"id":"$id"},"messages":[],"older":null}"""),
            "POST /v1/asks/qn_open/answer" to (200 to """{"state":"ready"}"""),
            "POST /v1/threads/$id/messages" to (200 to """{"id":"ms_9","resumed":false,"state":"waiting"}"""),
            "POST /v1/threads/$id/exit" to (422 to """{"type":"https://usemue.com/problems/exit_fields","title":"Exit not accepted","status":422,"code":"exit_fields",
                "missing":["bodies.fix"],"invalid":[{"path":"fields.rounds","message":"must be a number"}]}"""),
            "GET /v1/config/drafts/cd_1" to (200 to """{"id":"cd_1","title":"Tune","status":"open","version":3,"diff":[{"path":"a.yaml","before":"x\ny\nz","after":"x\nY\nz"},{"path":"s.md","before":null,"after":null,"redacted":true}]}"""),
        ))
        val mue = Mue("https://m.example/", "t", server)
        assertEquals("Fix it", mue.thread(id).title)
        assertNull(mue.thread(id, before = "ms_0").older)
        mue.answer("qn_open", "a", "k1")
        assertEquals("ms_9", mue.reply(id, "On it", "k2"))
        val refused = runCatching { mue.exit(id, exitBody(exit("increase_budget"), ExitForm(fields = mapOf("rounds" to "x"))), "k3") }.exceptionOrNull() as MueError
        assertEquals(422, refused.status)
        assertEquals("exit_fields", refused.code)
        assertEquals("Exit not accepted", refused.message)
        assertEquals(listOf("bodies.fix"), refused.missing)
        assertEquals(listOf("fields.rounds" to "must be a number"), refused.invalid)
        val posts = server.sent.filter { it.first.startsWith("POST") }
        assertEquals(listOf("k1", "k2", "k3"), posts.map { it.second["idempotency-key"] })
        assertEquals(Json.parseToJsonElement("""{"answer":"a"}"""), Json.parseToJsonElement(posts[0].third!!))
        assertEquals(Json.parseToJsonElement("""{"body":"On it"}"""), Json.parseToJsonElement(posts[1].third!!))
        assertEquals("increase_budget", Json.parseToJsonElement(posts[2].third!!).jsonObject["exit"].toString().trim('"'))
        val draft = mue.draft("cd_1")
        assertEquals(listOf("a.yaml changed", "s.md changed (hidden)"), draft.files.map { "${it.path} ${it.change()}" })
        assertEquals(listOf("@@ -1,3 +1,3 @@", "  x", "- y", "+ Y", "  z"), lineDiff(draft.files[0].before, draft.files[0].after))
    }

    @Test fun `a draft's diff shows every change, in hunks with their context`() {
        assertEquals(listOf("@@ -0,0 +1,2 @@", "+ a", "+ b"), lineDiff(null, "a\nb"))
        assertEquals(listOf("@@ -1,1 +0,0 @@", "- a"), lineDiff("a", null))
        assertEquals(emptyList<String>(), lineDiff("same\ntext", "same\ntext"))
        assertEquals(listOf("@@ -1,2 +1,3 @@", "  a", "+ new", "  b"), lineDiff("a\nb", "a\nnew\nb"))
        assertEquals(listOf("@@ -1,3 +1,2 @@", "  a", "- old", "  b"), lineDiff("a\nold\nb", "a\nb"))
        // A repeated line is not counted twice by the common start and end.
        assertEquals(listOf("@@ -1,1 +1,2 @@", "  a", "+ a"), lineDiff("a", "a\na"))
        // Lines kept between two changes are kept, not shown removed and added again.
        assertEquals(listOf("@@ -1,3 +1,3 @@", "- a", "+ A", "  b", "- c", "+ C"), lineDiff("a\nb\nc", "A\nb\nC"))
    }

    @Test fun `two changes far apart in one file are both shown`() {
        val before = (1..400).map { "line $it" }
        val after = before.toMutableList().apply { this[49] = "grant: admin"; this[249] = "role: owner" }
        val diff = lineDiff(before.joinToString("\n"), after.joinToString("\n"))
        assertEquals(listOf("@@ -47,7 +47,7 @@", "@@ -247,7 +247,7 @@"), diff.filter { it.startsWith("@@") })
        assertEquals(listOf("- line 50", "+ grant: admin", "- line 250", "+ role: owner"), diff.filter { it.startsWith("- ") || it.startsWith("+ ") })
        assertEquals(18, diff.size) // two hunks: a header, 3 lines before, the change, 3 after
    }

    @Test(timeout = 2_000) fun `a large draft diffs quickly`() {
        val big = (1..200_000).joinToString("\n") { "line $it" }
        assertEquals(
            listOf("@@ -99997,7 +99997,7 @@", "  line 99997", "  line 99998", "  line 99999", "- line 100000", "+ changed", "  line 100001", "  line 100002", "  line 100003"),
            lineDiff(big, big.replace("line 100000\n", "changed\n")),
        )
        // Unrelated files too large to compare line by line still show every line, old then new.
        val other = (1..3_000).joinToString("\n") { "other $it" }
        val whole = lineDiff(big.lines().take(3_000).joinToString("\n"), other)
        assertEquals(6_001, whole.size)
        assertEquals(3_000, whole.count { it.startsWith("+ ") })
    }

    // ---- waiting successors and learnings ---------------------------------------------------------

    /** An exit that proposes work: its successor starts waiting on a question to the lead. */
    private val proposed = threadView(Json.parseToJsonElement("""{"thread":{"id":"th_1"},"exits":[
        {"name":"proposed","kind":"settle","summary":{"required":true},"learning":"optional",
         "create":[{"id":"proposal","channel":"../proposal","body":"required","start":"waiting","ask":{"pattern":"question","to":"lead","options":"optional","default":"hold"}}]},
        {"name":"vote","kind":"settle","learning":"required","create":[{"id":"poll","channel":"../poll","count":"0..n","start":"waiting","ask":{"pattern":"approval"}}]},
        {"name":"plain","kind":"settle"}],"can":{"settle":true}}""")).exits

    @Test fun `a waiting successor's ask is asked for and checked as the server checks it`() {
        val x = proposed[0]
        assertEquals(listOf(ExitBody("proposal", "../proposal", true, false, waiting = true, askPattern = "question")), x.bodies)
        assertEquals("optional", x.learning)
        assertEquals(listOf("The question for proposal is required."), exitProblems(x, ExitForm(summary = "s", bodies = mapOf("proposal" to "Plan"))))
        assertEquals(
            listOf("A question for proposal has at most 5 options.", "An option is at most 60 characters."),
            exitProblems(x, ExitForm(summary = "s", bodies = mapOf("proposal" to "Plan"), asks = mapOf("proposal" to AskForm("Go?", "a,b,c,d,e,${"f".repeat(61)}")))),
        )
        assertEquals(emptyList<String>(), exitProblems(x, ExitForm(summary = "s", bodies = mapOf("proposal" to "Plan"), asks = mapOf("proposal" to AskForm("Go ahead?")))))
        // An approval needs 2 to 5 options; a 0..n successor left empty makes no successor, so no ask.
        val vote = proposed[1]
        assertEquals(listOf("Learning is required."), exitProblems(vote, ExitForm()))
        assertEquals(
            listOf("The question for poll is required.", "Give 2 to 5 options for poll."),
            exitProblems(vote, ExitForm(bodies = mapOf("poll" to "one\n---\ntwo"), learning = "Lesson")),
        )
    }

    @Test fun `a waiting successor's ask and the learning go as the web sends them`() {
        val x = proposed[0]
        assertEquals(
            """{"exit":"proposed","summary":"Proposed","fields":{},"bodies":{"proposal":"Plan"},"asks":{"proposal":{"body":"Go ahead?","options":["yes","hold"]}},"reason":null,"learning":{"body":"Title\nMore"}}""",
            exitBody(x, ExitForm(summary = "Proposed", bodies = mapOf("proposal" to "Plan"), asks = mapOf("proposal" to AskForm(" Go ahead? ", "yes, hold")), learning = "Title\nMore\n")).toString(),
        )
        // Optional learning left out; an exit with no learning sends none even if typed.
        assertEquals("null", exitBody(x, ExitForm(summary = "s")).getValue("learning").toString())
        assertEquals("null", exitBody(proposed[2], ExitForm(learning = "stray")).getValue("learning").toString())
        assertEquals(emptyList<String>(), exitProblems(proposed[2], ExitForm(learning = "stray")))
    }
}
