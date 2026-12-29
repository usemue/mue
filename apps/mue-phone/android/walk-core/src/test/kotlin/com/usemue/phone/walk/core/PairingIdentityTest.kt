package com.usemue.phone.walk.core

import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.UUID

/**
 * Queued replies and the remembered lead belong to one pairing (its ID), never to its reusable short name: Forget,
 * pairing another server under the freed name, or pairing the same server as another member never sends a reply, or
 * reconnects to a lead, chosen for the old pairing. Every server here has the same project slug, so a reply sent to the wrong
 * pairing would land.
 */
class PairingIdentityTest {
    private val dir = Files.createTempDirectory("walk-identity").toFile()
    private val file = File(dir, "walk-state.json")

    @After fun cleanUp() { dir.deleteRecursively() }

    /** The app's pairings and state, wired as the app does it (Pairings + WalkApp + MainActivity). */
    private class Phone(val store: Store, val book: MutableList<Entry> = mutableListOf()) {
        class Entry(val server: Server, val identity: Identity, var unpaired: Boolean = false)

        // As Pairings.markUnpaired: a 401 signs out only the pairing that still holds that session (see Sessions).
        val servers = Servers({ book.filter { !it.unpaired }.map { it.server } }, store) { s -> book.firstOrNull { it.server === s }?.unpaired = true }
        val outbox = Outbox(servers)
        fun known() = book.map { it.server.id }.toSet()

        /** Pair `fake` under `name` (replacing what has that name); how many queued replies the replaced pairing lost. */
        fun pair(name: String, fake: FakeMue, token: String = "token-${fake.name}"): Int {
            val url = "https://${fake.name}.example"
            val mue = Mue(url, token, fake)
            val identity = Identity(url, mue.me().id)
            val old = book.firstOrNull { it.server.name == name }
            val id = pairingIdFor(old?.let { it.server.id to it.identity }, identity) { "pa_" + UUID.randomUUID() }
            book.removeAll { it.server.name == name }
            book += Entry(Server(id, name, mue), identity)
            return store.keepOnly(known())
        }

        /** Forget: the pairing goes, then (unless the app died in between) its state; how many replies were dropped. */
        fun forget(name: String, crashBeforeSaving: Boolean = false): Int {
            book.removeAll { it.server.name == name }
            return if (crashBeforeSaving) 0 else store.keepOnly(known())
        }

        fun id(name: String) = book.first { it.server.name == name }.server.id
        fun signedOut(name: String) = book.first { it.server.name == name }.unpaired

        /** The app starts again: the state is read back from its file, then swept against the pairings. */
        fun restart(file: File) = Phone(FileStore(file), book).also { it.store.sweep(it.known()) }
    }

    private fun walkOn(name: String, meId: String = "mb_alice", handle: String = "alice") =
        FakeMue(name, meId, handle).apply { project("walk", "Walk app") }

    /** A reply to the walk lead on `name`, queued once `cut` has made its server unable to take it. */
    private suspend fun queue(phone: Phone, name: String, text: String, clip: String, cut: () -> Unit) {
        val target = ServerProject(name, Project("walk", "Walk app", null, "lead-bot", "th_walk"), phone.id(name))
        cut()
        phone.outbox.add(target, text, clip)
        assertTrue(phone.outbox.flush().all { it is Flushed.Held })
    }

    @Test fun `(a) Forget, then another server paired under the same name - the old reply is never sent to it`() = runBlocking<Unit> {
        val a = walkOn("a"); val b = walkOn("b")
        var phone = Phone(FileStore(file))
        phone.pair("home", a)
        queue(phone, "home", "private to a", "clip_1") { a.down = true }
        assertEquals(1, phone.store.state.queuedFor(phone.id("home")))
        // Forget says how many replies go with it.
        assertEquals(1, phone.forget("home"))
        phone = phone.restart(file) // (c) a restart between the steps
        assertEquals(0, phone.pair("home", b))
        a.down = false
        assertEquals(emptyList<Flushed>(), phone.outbox.flush())
        assertEquals(emptyList<Pair<String, String>>(), b.leadPosts)
        assertEquals(emptyList<Pair<String, String>>(), a.leadPosts)
        assertEquals(0, phone.store.takeDiscarded()) // Alice was told at Forget
    }

    @Test fun `(a) the app died between Forget and saving - the reply goes nowhere, then is dropped and said`() = runBlocking<Unit> {
        val a = walkOn("a"); val b = walkOn("b")
        var phone = Phone(FileStore(file))
        phone.pair("home", a)
        queue(phone, "home", "private to a", "clip_1") { a.down = true }
        phone.forget("home", crashBeforeSaving = true)
        a.down = false
        // Its pairing is gone: held, sent nowhere.
        assertTrue(phone.outbox.flush().single().let { it is Flushed.Held && it.unpaired })
        phone = phone.restart(file) // (c): the sweep drops it, for Alice to hear
        assertEquals(0, phone.store.state.outbox.size)
        assertEquals(1, phone.store.takeDiscarded())
        assertEquals(0, phone.pair("home", b))
        assertEquals(emptyList<Flushed>(), phone.outbox.flush())
        assertEquals(emptyList<Pair<String, String>>(), b.leadPosts)
        assertEquals(emptyList<Pair<String, String>>(), a.leadPosts)
    }

    @Test fun `(a) the app died between Forget and saving, then the name was paired again at once - dropped and counted`() = runBlocking<Unit> {
        val a = walkOn("a"); val b = walkOn("b")
        val phone = Phone(FileStore(file))
        phone.pair("home", a)
        queue(phone, "home", "private to a", "clip_1") { a.down = true }
        phone.forget("home", crashBeforeSaving = true)
        assertEquals(1, phone.pair("home", b)) // the pairing message says one reply was dropped
        assertEquals(emptyList<Flushed>(), phone.outbox.flush())
        assertEquals(emptyList<Pair<String, String>>(), b.leadPosts)
    }

    @Test fun `(b) the same name and URL paired as another member - the old reply is not posted as the new member`() = runBlocking<Unit> {
        val alice = walkOn("a")
        val other = walkOn("a", meId = "mb_other", handle = "other") // the same server, signed in as someone else
        var phone = Phone(FileStore(file))
        phone.pair("home", alice)
        val first = phone.id("home")
        // The server signs the phone out: the reply waits for the pairing to come back.
        queue(phone, "home", "private to alice's lead", "clip_1") { alice.revoked = true }
        assertEquals(1, phone.store.state.queuedFor(first))
        phone = phone.restart(file) // (c)
        // Paired again, but with a ticket for another member: a new pairing, and the old reply is dropped and counted.
        assertEquals(1, phone.pair("home", other))
        assertTrue(phone.id("home") != first)
        assertEquals(emptyList<Flushed>(), phone.outbox.flush())
        assertEquals(emptyList<Pair<String, String>>(), other.leadPosts)
        alice.revoked = false
        assertEquals(emptyList<Pair<String, String>>(), alice.leadPosts)
    }

    @Test fun `pairing again as the same member keeps the pairing, and its queued reply is sent`() = runBlocking<Unit> {
        val a = walkOn("a")
        var phone = Phone(FileStore(file))
        phone.pair("home", a)
        val first = phone.id("home")
        queue(phone, "home", "for my lead", "clip_1") { a.revoked = true }
        phone = phone.restart(file)
        a.revoked = false
        assertEquals(0, phone.pair("home", a))
        assertEquals(first, phone.id("home"))
        assertTrue(phone.outbox.flush().single() is Flushed.Sent)
        assertEquals(listOf("walk" to "for my lead\n\n$SPOKEN_TAG"), a.leadPosts)
    }

    /** Alice revokes `fake`'s session and pairs it again as the same member under `name`, with a new session. */
    private fun repair(phone: Phone, name: String, fake: FakeMue, token: String) {
        fake.tokens = setOf(token)
        assertEquals(0, phone.pair(name, fake, token))
    }

    @Test fun `a 401 to a read in flight while its server was paired again does not sign it out`() = runBlocking<Unit> {
        val a = walkOn("a")
        val phone = Phone(FileStore(file))
        phone.pair("home", a)
        val old = phone.servers.byId(phone.id("home"))!!
        a.tokens = emptySet() // the old session was revoked; it is paired again while the read is out
        a.hold = { repair(phone, "home", a, "token-a-2") }
        assertTrue(runCatching { phone.servers.leads(old) }.exceptionOrNull() is SessionReplaced)
        assertEquals(false, phone.signedOut("home"))
        // The new session reads; a 401 to the session it holds now still signs it out.
        assertEquals(listOf("walk"), phone.servers.leads(phone.servers.byId(phone.id("home"))!!).map { it.slug })
        a.tokens = emptySet()
        assertTrue(runCatching { phone.servers.leads(phone.servers.byId(phone.id("home"))!!) }.isFailure)
        assertEquals(true, phone.signedOut("home"))
    }

    @Test fun `a 401 to a reply in flight while its server was paired again keeps the pairing, and the reply goes next flush`() = runBlocking<Unit> {
        val a = walkOn("a")
        val phone = Phone(FileStore(file))
        phone.pair("home", a)
        queue(phone, "home", "for my lead", "clip_1") { a.down = true }
        a.down = false
        a.hold = { repair(phone, "home", a, "token-a-2") }
        val held = phone.outbox.flush().single()
        assertTrue(held is Flushed.Held && !held.unpaired)
        assertEquals(false, phone.signedOut("home"))
        assertEquals(emptyList<Pair<String, String>>(), a.leadPosts)
        assertTrue(phone.outbox.flush().single() is Flushed.Sent)
        assertEquals(listOf("walk" to "for my lead\n\n$SPOKEN_TAG"), a.leadPosts)
    }

    @Test fun `Sessions - a pairing made again holds a new session, and only the held one is signed out`() {
        val sessions = Sessions()
        var opened = 0
        fun open(token: String) = { opened++; Server("pa_1", "home", Mue("https://a.example", token, FakeMue("a"))) }
        val old = sessions.get("pa_1", open("token-a"))!!
        assertTrue(sessions.get("pa_1", open("token-a")) === old) // made once, kept
        assertEquals(1, opened)
        assertTrue(sessions.holds(old))
        sessions.drop("pa_1") // paired again (same ID)
        assertTrue(!sessions.holds(old)) // the old session's 401, before the new one is made
        val new = sessions.get("pa_1", open("token-a-2"))!!
        assertTrue(!sessions.holds(old))
        assertTrue(sessions.holds(new))
        assertEquals(null, sessions.get("pa_2") { null }) // a session the Vault can't open is not kept
    }

    @Test fun `a pairing link never replaces a pairing by itself - the member is asked first, whoever the ticket is for`() {
        val url = "https://mue.example.com"
        assertEquals(PairStep.Add, pairStep("home", url, held = null, queued = 0))
        // The same name and server: the ticket may sign in as somebody else.
        val ask = pairStep("home", url, held = url, queued = 0) as PairStep.Ask
        assertTrue(ask.question, "home ($url) is already paired. Replace that pairing?" in ask.question && "queued" !in ask.question)
        assertTrue("the reply still queued for home is discarded" in (pairStep("home", url, url, 1) as PairStep.Ask).question)
        assertTrue("the 3 replies still queued for home are discarded" in (pairStep("home", url, url, 3) as PairStep.Ask).question)
        // Another server under that name never replaces it, however alike the URLs are.
        for (other in listOf("https://evil.example.com", "https://mue.example.com:8443", "https://MUE.example.com"))
            assertTrue(pairStep("home", other, held = url, queued = 0) is PairStep.Refuse)
    }

    @Test fun `(d) the lead remembered for the old pairing is not reconnected on the new one`() = runBlocking<Unit> {
        val a = walkOn("a"); val b = walkOn("b")
        var phone = Phone(FileStore(file))
        phone.pair("home", a)
        val old = phone.id("home")
        phone.store.choose(Selection(old, Project("walk", "Walk app", null, "lead-bot", "th_walk")))
        phone.forget("home", crashBeforeSaving = true)
        phone = phone.restart(file) // (c): the sweep drops the forgotten pairing's lead
        assertEquals(null, phone.store.state.last)
        phone.pair("home", b)
        assertEquals(null, FileStore(file).state.last)
        // Pairing the same member again keeps it.
        phone.store.choose(Selection(phone.id("home"), Project("walk", "Walk app", null, "lead-bot", "th_walk")))
        phone.pair("home", b)
        assertEquals(phone.id("home"), phone.store.state.last?.pairing)
    }

    @Test fun `a state file from before pairing IDs - its replies are dropped and said, never sent by name`() = runBlocking<Unit> {
        file.writeText(
            """{"cursors":{"home":{"threads":{"th_walk":"ms_9"},"asks":["q_1"]}},""" +
                """"outbox":[{"id":"clip_1","server":"home","project":"walk","text":"old","created_at":1}]}""",
        )
        val b = walkOn("b")
        val phone = Phone(FileStore(file))
        phone.pair("home", b)
        assertEquals(emptyList<Flushed>(), phone.outbox.flush())
        assertEquals(emptyList<Pair<String, String>>(), b.leadPosts)
        assertEquals(1, phone.store.takeDiscarded())
        assertEquals("One queued reply was not sent: the pairing it was made for is gone.", discardedSay(1))
        assertEquals(0, phone.store.takeDiscarded())
        assertEquals(0, FileStore(file).state.discarded)
    }

    @Test fun `an unreadable state file is set aside, not written over`() {
        file.writeText("{not json")
        val store = FileStore(file, now = { 42 })
        assertEquals(0, store.state.outbox.size)
        assertEquals("{not json", File(dir, "walk-state.json.bad-42").readText())
        assertTrue(!file.exists())
    }
}
