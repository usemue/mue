package com.usemue.phone.walk.core

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class WalkCoreTest {
    /** Two servers, each with a lead project. */
    private fun twoServers(): Fleet {
        val a = FakeMue("alpha").apply { project("walk", "Walk app") }
        val b = FakeMue("beta").apply { project("ops", "Ops") }
        return Fleet(a, b)
    }

    // ---- the chat list ----------------------------------------------------------------------

    @Test fun `the chat list holds every server's leads, the one talked to last on top`() {
        fun p(slug: String) = Project(slug, slug.uppercase(), null, "lead-bot", "th_$slug")
        val leads = mapOf("pa_a" to listOf(p("walk"), p("ops")), "pa_b" to listOf(p("web")))
        fun list(usable: List<String>, read: Map<String, List<Project>>, last: Selection?) =
            chatList(usable, read, last).map { "${it.pairing}/${it.project.slug}" }
        assertEquals(listOf("pa_a/walk", "pa_a/ops", "pa_b/web"), list(listOf("pa_a", "pa_b"), leads, last = null))
        assertEquals(listOf("pa_a/ops", "pa_a/walk", "pa_b/web"), list(listOf("pa_a", "pa_b"), leads, Selection("pa_a", p("ops"))))
        assertEquals(listOf("pa_b/web", "pa_a/walk", "pa_a/ops"), list(listOf("pa_a", "pa_b"), leads, Selection("pa_b", p("web"))))
        // The last lead shows before its server's leads are read (or when they couldn't be), and not once they no
        // longer include it.
        assertEquals(listOf("pa_b/web", "pa_a/walk", "pa_a/ops"), list(listOf("pa_a", "pa_b"), leads - "pa_b", Selection("pa_b", p("web"))))
        assertEquals(listOf("pa_a/walk", "pa_a/ops", "pa_b/web"), list(listOf("pa_a", "pa_b"), leads, Selection("pa_b", p("gone"))))
        // A server no longer usable (forgotten, signed out) lists nothing, not even the last lead.
        assertEquals(listOf("pa_a/walk", "pa_a/ops"), list(listOf("pa_a"), leads, Selection("pa_b", p("web"))))
        assertEquals(emptyList<String>(), list(emptyList(), leads, Selection("pa_a", p("walk"))))
    }

    @Test fun `the screen sends only to the lead the walk's live talk is with`() {
        val walk = Selection("pa_a", Project("walk", "Walk app", null, "lead-bot", "th_walk"))
        val ops = Selection("pa_a", Project("ops", "Ops", null, "lead-bot", "th_ops"))
        assertTrue(sameLead(walk, walk))
        // The project read again (a new title): still the same lead.
        assertTrue(sameLead(walk, walk.copy(project = walk.project.copy(title = "Walk"))))
        // Lead B shown while the talk is still A's, or while the walk switches (no talk yet), or with nothing shown.
        assertFalse(sameLead(walk, ops))
        assertFalse(sameLead(null, ops))
        assertFalse(sameLead(walk, null))
        // The same project on another pairing is another lead.
        assertFalse(sameLead(walk, walk.copy(pairing = "pa_b")))
    }

    @Test fun `the leads listed are the projects with a lead thread, led by someone else`() = runBlocking<Unit> {
        val a = FakeMue("alpha").apply {
            project("walk", "Walk app")
            project("mine", "Led by me", lead = "alice")
            project("other", "Someone else's", owner = "mb_bob")
            projects += Project("nolead", "No lead", "mb_alice", null, null)
        }
        val f = Fleet(a)
        assertEquals(listOf("walk", "other"), f.servers.leads(f.servers.byId("alpha")!!).map { it.slug })
    }

    @Test fun `the last lead is remembered across a restart, and forgotten with its pairing`() {
        val dir = Files.createTempDirectory("walk").toFile()
        val file = File(dir, "state.json")
        val store = FileStore(file)
        val walk = Project("walk", "Walk app", null, "lead-bot", "th_walk")
        store.choose(Selection("pa_a", walk))
        store.choose(Selection("pa_b", walk.copy(slug = "ops", title = "Ops", leadThread = "th_ops")))
        val reloaded = FileStore(file)
        assertEquals(Selection("pa_b", Project("ops", "Ops", null, "lead-bot", "th_ops")), reloaded.state.last)
        // Its pairing kept: kept. Its pairing forgotten: forgotten, and never applied to another pairing.
        reloaded.keepOnly(setOf("pa_a", "pa_b"))
        assertEquals("pa_b", reloaded.state.last?.pairing)
        reloaded.keepOnly(setOf("pa_a"))
        assertEquals(null, FileStore(file).state.last)
        dir.deleteRecursively()
    }

    @Test fun `a state file from the news walk keeps its queued replies and drops its news cursors`() {
        val dir = Files.createTempDirectory("walk").toFile()
        val file = File(dir, "state.json")
        file.writeText(
            """{"version":2,"cursors":{"pa_a":{"threads":{"th_walk":"ms_9"},"asks":["q_1"],"skipped":{}}},""" +
                """"outbox":[{"id":"clip_1","pairing":"pa_a","server":"home","project":"walk","text":"queued","created_at":1}],"discarded":0}""",
        )
        val store = FileStore(file)
        assertEquals(listOf("queued"), store.state.outbox.map { it.text })
        assertEquals(null, store.state.last)
        store.save()
        assertTrue("cursors" !in file.readText())
        dir.deleteRecursively()
    }

    @Test fun `a version 2 file's queued reply without spoken was dictated, and a typed one stays typed across a restart`() = runBlocking<Unit> {
        val dir = Files.createTempDirectory("walk").toFile()
        val file = File(dir, "state.json")
        file.writeText(
            """{"version":2,"outbox":[{"id":"clip_1","pairing":"alpha","server":"alpha","project":"walk","text":"said","created_at":1}],"discarded":0}""",
        )
        val store = FileStore(file)
        assertEquals(listOf(true), store.state.outbox.map { it.spoken })
        val a = FakeMue("alpha").apply { project("walk") }
        val servers = Servers({ listOf(Server("alpha", "alpha", Mue("https://alpha.example", "token-alpha", a))) }, store)
        a.down = true
        Outbox(servers).add(target("alpha", "walk"), "typed", "clip_2", spoken = false)
        val reloaded = FileStore(file)
        assertEquals(listOf("said" to true, "typed" to false), reloaded.state.outbox.map { it.text to it.spoken })
        assertTrue("\"version\":2" in file.readText())
        // Sent: the dictated one with the spoken tag, the typed one as written.
        a.down = false
        val servers2 = Servers({ listOf(Server("alpha", "alpha", Mue("https://alpha.example", "token-alpha", a))) }, reloaded)
        Outbox(servers2).flush()
        assertEquals(listOf("walk" to "said\n\n$SPOKEN_TAG", "walk" to "typed"), a.leadPosts)
        dir.deleteRecursively()
    }

    // ---- the outbox -----------------------------------------------------------------------------------

    @Test fun `401 while sending a reply marks the server unpaired and keeps the reply`() = runBlocking<Unit> {
        val f = twoServers()
        val out = Outbox(f.servers)
        f.fake("beta").revoked = true
        out.add(target("beta", "ops"), "hello", "clip_1")
        val r = out.flush().single()
        assertTrue(r is Flushed.Held && r.unpaired)
        assertEquals(listOf("beta"), f.unpaired)
        assertEquals(1, out.size)
        // It has left the paired list: the reply waits for a new pairing.
        assertEquals(listOf(Flushed.Held(f.store.state.outbox.single(), unpaired = true)), out.flush())
    }

    @Test fun `idempotent offline retries - one post however many times it is sent`() = runBlocking<Unit> {
        val f = twoServers()
        val a = f.fake("alpha")
        val out = Outbox(f.servers)
        a.down = true
        out.add(target("alpha", "walk"), "on my way", "clip_9")
        assertEquals(listOf("I can't reach alpha right now. I'll send it when it's back."), flushSay(out.flush(), live = "clip_9"))
        assertEquals(1, out.size)
        // Back, but the answer to the post is lost on the way: Mue has it, the phone doesn't know.
        a.down = false
        a.loseNextAnswer = true
        assertTrue(out.flush().single() is Flushed.Held)
        assertEquals(1, a.leadPosts.size)
        // The retry carries the same key: Mue replays its answer, and keeps one post.
        val sent = out.flush()
        assertTrue(sent.single() is Flushed.Sent)
        assertEquals(listOf("One queued reply was sent."), flushSay(sent, live = null))
        assertEquals(listOf("walk" to "on my way\n\n$SPOKEN_TAG"), a.leadPosts)
        assertEquals(0, out.size)
        assertEquals(emptyList<Flushed>(), out.flush())
        // Adding the same clip twice queues it once.
        out.add(target("alpha", "walk"), "again", "clip_10"); out.add(target("alpha", "walk"), "again", "clip_10")
        assertEquals(1, out.size)
    }

    @Test fun `the outbox survives a restart, and a refused reply is dropped with Mue's reason`() = runBlocking<Unit> {
        val dir = Files.createTempDirectory("walk").toFile()
        val file = File(dir, "state.json")
        val store = FileStore(file)
        val a = FakeMue("alpha").apply { project("walk") }
        val servers = Servers({ listOf(Server("alpha", "alpha", Mue("https://alpha.example", "token-alpha", a))) }, store)
        a.down = true
        Outbox(servers).add(target("alpha", "gone"), "for a project that no longer exists", "clip_1")
        Outbox(servers).flush()
        val reloaded = FileStore(file)
        assertEquals(1, reloaded.state.outbox.size)
        a.down = false
        val servers2 = Servers({ listOf(Server("alpha", "alpha", Mue("https://alpha.example", "token-alpha", a))) }, reloaded)
        val r = Outbox(servers2).flush()
        assertEquals(listOf("alpha refused a queued reply: no project gone"), flushSay(r, live = null))
        assertEquals(0, reloaded.state.outbox.size)
        dir.deleteRecursively()
    }

    @Test fun `a redirect while sending holds the reply instead of dropping it`() = runBlocking<Unit> {
        val f = twoServers()
        val out = Outbox(f.servers)
        f.fake("alpha").failWith = 302
        out.add(target("alpha", "walk"), "hello", "clip_1")
        assertEquals(listOf(Flushed.Held(f.store.state.outbox.single(), unpaired = false)), out.flush())
        f.fake("alpha").failWith = null
        assertTrue(out.flush().single() is Flushed.Sent)
    }

    // ---- text ----------------------------------------------------------------------------------------

    @Test fun `speakable drops what a voice can't read`() {
        assertEquals("Title.\n\nSee docs and a link. (code left out)", speakable("# Title\n\nSee [docs](https://x) and https://y.\n```\ncode\n```"))
        assertEquals("bold and code", speakable("**bold** and `code`"))
    }
}
