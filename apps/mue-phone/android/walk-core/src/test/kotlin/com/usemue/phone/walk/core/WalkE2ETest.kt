package com.usemue.phone.walk.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/**
 * The walk, end to end, against two real throwaway Mue servers (e2e/run.sh starts them with e2e/servers.ts): pair
 * both with real cli-login tickets, list each one's leads, pick one, and talk with it: its latest message on connect,
 * a reply (spoken, then typed), the lead's answers after a chime, the server down mid-walk (the replies wait, then
 * go), then the phone revoked. Speech is the only stand-in: the earbuds are scripted, and transcripts are given as text. Skipped unless
 * MUE_E2E_FILE names the harness's file.
 */
class WalkE2ETest {
    private val file = System.getenv("MUE_E2E_FILE")
    private val control by lazy { Json.parseToJsonElement(File(file!!).readText()).jsonObject["control"]!!.jsonPrimitive.content }

    private fun ctl(method: String, path: String, body: JsonObject? = null): String {
        val r = UrlHttp.send(method, "$control$path", mapOf("content-type" to "application/json"), body?.toString() ?: if (method == "POST") "{}" else null)
        check(r.status == 200) { "$method $path: ${r.status} ${r.body}" }
        return r.body
    }
    private fun ctlJson(method: String, path: String, body: JsonObject? = null) = Json.parseToJsonElement(ctl(method, path, body))
    private fun info(name: String) = ctlJson("GET", "/info/$name").jsonObject
    private fun post(name: String, text: String) = ctlJson("POST", "/post/$name", buildJsonObject { put("body", text) }).jsonObject["id"]!!.jsonPrimitive.content
    /**
     * Each body posted in turn, returned in the server's order: by message ID. IDs are ULIDs, random within one
     * millisecond, so posts made in a burst can be in another order than they were posted.
     */
    private fun postAll(name: String, bodies: List<String>) = bodies.map { post(name, it) to it }.sortedBy { it.first }.map { it.second }
    private fun messages(name: String) = ctlJson("GET", "/messages/$name").jsonArray.map { it.jsonObject }
    private fun mine(name: String) = messages(name).filter { it["author"]?.jsonPrimitive?.content == "alice" }.map { it["body"]!!.jsonPrimitive.content }

    /** The earbuds, scripted: each recording in turn; `log` is what was heard ("♪" a chime, "🎙" a recording). */
    private class Earbuds : TalkAudio {
        val log = mutableListOf<String>()
        val recordings = ArrayDeque<Recording>()
        override suspend fun speak(text: String): Spoken { log += text; return Spoken.DONE }
        override suspend fun chime(): Key? { log += "♪"; return null }
        override suspend fun record(): Recording { log += "🎙"; return recordings.removeFirst() }
        override fun hush() = Unit
        fun take(): List<String> = log.toList().also { log.clear() }
    }

    @Test fun `a slow conversation with one lead, on a phone paired with two Mue servers`() = runBlocking<Unit> {
        assumeTrue("MUE_E2E_FILE is not set: run e2e/run.sh", file != null)
        val device = "phone walk (e2e)"
        val dir = Files.createTempDirectory("walk-e2e").toFile()
        val store = FileStore(File(dir, "state.json"))

        // 1. Pairing, per server: a cli-login ticket traded for the phone's own session.
        val paired = mutableListOf<Server>()
        val unpaired = mutableListOf<String>()
        for (name in listOf("alpha", "beta")) {
            val url = info(name)["url"]!!.jsonPrimitive.content
            val ticket = ctlJson("POST", "/ticket/$name").jsonObject["ticket"]!!.jsonPrimitive.content
            val token = Mue.exchange(url, ticket, device)
            paired += Server(name, name, Mue(url, token))
            val sessions = ctlJson("GET", "/sessions/$name").jsonArray.map { it.jsonObject["device"]?.jsonPrimitive?.content }
            assertTrue(device in sessions)
            // A ticket is single-use.
            val again = runCatching { Mue.exchange(url, ticket, device) }.exceptionOrNull()
            assertTrue(again is MueError && again.status == 401)
        }
        assertEquals("alice", paired[0].me().handle)
        val all = Servers({ paired.filter { it.name !in unpaired } }, store) { unpaired += it.name }

        // 2. Two servers: the chat list holds both servers' leads (none is remembered yet), and one is picked.
        val read = paired.associate { it.id to all.leads(it) }
        assertEquals(listOf("alpha/walk", "beta/ops"), chatList(paired.map { it.id }, read, store.state.last).map { "${it.pairing}/${it.project.slug}" })
        val walk = all.leads(paired[0]).single()
        assertEquals(info("alpha")["lead_thread"]!!.jsonPrimitive.content, walk.leadThread)
        store.choose(Selection("alpha", walk))
        assertEquals("alpha/walk", chatList(paired.map { it.id }, read, FileStore(File(dir, "state.json")).state.last).first().let { "${it.pairing}/${it.project.slug}" })

        // 3. Connect: the lead's latest message is read. Only the pinned pairing is talked to.
        val first = postAll("alpha", listOf("Alpha lead: an older note.", "Alpha lead: **the build is green.**"))
        post("beta", "Beta lead: not this one.")
        val servers = Servers({ all.list.filter { it.id == "alpha" } }, store) { unpaired += it.name }
        val outbox = Outbox(servers)
        val ears = Earbuds()
        var clips = 0
        val talk = LeadTalk(servers, ServerProject("alpha", walk, "alpha"), ears, outbox) { "clip_e2e_${++clips}" }
        talk.connect()
        assertEquals(listOf(speakable(first.last())), ears.take())
        // The screen's transcript: the posts as written, not the thread's root or digests.
        fun chat() = talk.conversation.map { (if (it.mine) "me: " else "") + it.body + if (it.delivery == Delivery.QUEUED) " (queued)" else "" }
        assertEquals(first, chat())
        assertTrue(talk.conversation.all { java.time.Instant.parse(it.at) > java.time.Instant.EPOCH })

        // 4. A reply, sent at once with the spoken tag; it isn't read back to me.
        ears.recordings += Recording.Said("Great, ship it.")
        talk.key(Key.TAP)
        assertEquals(listOf("🎙", "Sent."), ears.take())
        assertEquals(listOf("Great, ship it.\n\n$SPOKEN_TAG"), mine("alpha"))

        // 4b. A typed reply: posted as written (no spoken tag), nothing said, shown as mine.
        assertTrue(talk.send("Typed on the bus."))
        assertEquals(emptyList<String>(), ears.take())
        assertEquals(listOf("Great, ship it.\n\n$SPOKEN_TAG", "Typed on the bus."), mine("alpha"))
        assertEquals("me: Typed on the bus.", chat().last())
        assertEquals(Delivery.SENT, talk.conversation.last().delivery)

        // 5. The lead answers twice: each is read after a chime, in the server's order.
        val answers = postAll("alpha", listOf("Alpha lead: shipping now.", "Alpha lead: shipped."))
        talk.poll(); talk.catchUp()
        assertEquals(answers.flatMap { listOf("♪", it) }, ears.take())
        talk.poll(); talk.catchUp()
        assertEquals(emptyList<String>(), ears.take())
        assertEquals(first + "me: Great, ship it." + "me: Typed on the bus." + answers, chat())

        // 6. The server goes down mid-walk: the reply waits, the trouble is said once, and both come back together.
        ctl("POST", "/stop/alpha")
        ears.recordings += Recording.Said("Sent while alpha was down.")
        talk.key(Key.TAP)
        assertEquals(listOf("🎙", "I can't reach alpha right now. I'll send it when it's back."), ears.take())
        assertEquals("me: Sent while alpha was down. (queued)", chat().last())
        // Typed meanwhile: queued too, silently.
        assertTrue(talk.send("Typed while alpha was down."))
        assertEquals(emptyList<String>(), ears.take())
        assertEquals("me: Typed while alpha was down. (queued)", chat().last())
        talk.poll(); talk.catchUp()
        talk.poll(); talk.catchUp()
        assertEquals(listOf("I can't reach alpha. I'll keep trying."), ears.take())
        assertEquals(2, store.state.outbox.size)
        assertEquals(listOf(true, false), FileStore(File(dir, "state.json")).state.outbox.map { it.spoken })
        ctl("POST", "/start/alpha")
        talk.poll(); talk.catchUp()
        assertEquals(listOf("alpha is back.", "One queued reply was sent."), ears.take()) // the spoken one only
        assertEquals(1, mine("alpha").count { it.startsWith("Sent while alpha was down.") })
        assertEquals(1, mine("alpha").count { it == "Typed while alpha was down." })
        talk.poll(); talk.catchUp()
        assertEquals(emptyList<String>(), ears.take())
        // Sent, and its echo in the thread is not a second copy.
        assertEquals(listOf("me: Sent while alpha was down.", "me: Typed while alpha was down."), chat().filter { it.contains("alpha was down") })

        // The same Idempotency-Key twice makes one post on a real server.
        val alpha = paired[0].mue
        alpha.lead("walk", "Once only.", "phone-reply-clip_once")
        alpha.lead("walk", "Once only.", "phone-reply-clip_once")
        assertEquals(1, mine("alpha").count { it == "Once only." })

        // 7. A long lead thread (more than one of Mue's pages): connecting again reads only the latest message (the
        // largest ID), and the screen loads every earlier post, page by page, back to the thread's start, in ID order,
        // none of them read aloud.
        val history = postAll("alpha", (1..260).map { "Alpha lead: history $it." })
        val ears2 = Earbuds()
        val again = LeadTalk(servers, ServerProject("alpha", walk, "alpha"), ears2, outbox) { "clip_e2e_again_${++clips}" }
        again.connect()
        assertEquals(listOf(history.last()), ears2.take())
        assertEquals(History.MORE, again.history)
        var loads = 0
        while (again.history == History.MORE && loads++ < 10) again.loadEarlier()
        assertEquals(History.START, again.history)
        again.catchUp()
        assertEquals(emptyList<String>(), ears2.take())
        val shown = again.conversation.map { it.body }
        assertEquals(first.first(), shown.first())
        assertEquals(history, shown.filter { it.startsWith("Alpha lead: history ") })
        val ids = again.conversation.map { it.id }
        assertEquals(ids.distinct().sorted(), ids)

        // 8. Alice revokes the phone on alpha: said once, and the pairing is signed out.
        ctl("POST", "/revoke/alpha", buildJsonObject { put("device", device) })
        talk.poll(); talk.catchUp()
        talk.poll(); talk.catchUp()
        assertEquals(listOf("alpha isn't paired any more. Pair it again in the app."), ears.take())
        assertEquals(listOf("alpha"), unpaired)

        // The remembered lead and the (empty) outbox are on disk.
        val reloaded = FileStore(File(dir, "state.json")).state
        assertEquals("walk", reloaded.last?.project?.slug)
        assertEquals(0, reloaded.outbox.size)
        dir.deleteRecursively()
        println("walk e2e: pass")
    }
}
