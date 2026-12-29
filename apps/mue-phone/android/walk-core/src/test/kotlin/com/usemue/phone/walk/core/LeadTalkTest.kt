package com.usemue.phone.walk.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

/** The conversation with one lead, over a scripted pair of earbuds and an in-memory Mue (`FakeMue`). */
class LeadTalkTest {
    /**
     * The earbuds, scripted: `ends` is how each line spoken in turn ends (DONE when the script runs out), `chimeKeys`
     * the key pressed during each chime in turn (none when the script runs out), `recordings` what each recording
     * comes to, `whileSpeaking`, `whileChiming` and `whileRecording` what happens meanwhile. A hush meanwhile stops the
     * line or the chime as next does (`hushes` counts them). `log` is what was heard: each line spoken, "♪" for a
     * chime, "🎙" for a recording.
     */
    private class Earbuds : TalkAudio {
        val log = mutableListOf<String>()
        val ends = ArrayDeque<Spoken>()
        val chimeKeys = ArrayDeque<Key?>()
        val recordings = ArrayDeque<Recording>()
        var whileSpeaking: suspend (String) -> Unit = {}
        var whileChiming: suspend () -> Unit = {}
        var whileRecording: suspend () -> Unit = {}
        var hushes = 0
        private var hushed = false

        override suspend fun speak(text: String): Spoken {
            log += text
            hushed = false
            whileSpeaking(text)
            return if (hushed) Spoken.NEXT else ends.removeFirstOrNull() ?: Spoken.DONE
        }
        override suspend fun chime(): Key? {
            log += "♪"
            hushed = false
            whileChiming()
            return if (hushed) Key.NEXT else chimeKeys.removeFirstOrNull()
        }
        override suspend fun record(): Recording { log += "🎙"; whileRecording(); return recordings.removeFirst() }
        override fun hush() { hushes++; hushed = true }

        /** What was heard since the last call. */
        fun take(): List<String> = log.toList().also { log.clear() }
    }

    private class Phone(vararg fakes: FakeMue, pinned: String = fakes.first().name) {
        val fleet = Fleet(*fakes)
        val alpha = fleet.fakes.first()
        val ears = Earbuds()
        // As the app does it: only the pinned pairing is talked to, and only its queued replies are sent.
        val servers = Servers({ fleet.servers.list.filter { it.id == pinned } }, fleet.store) { fleet.unpaired += it.name }
        private val clips = AtomicInteger()
        var clock = 1_700_000_000_000L
        val talk = LeadTalk(servers, ServerProject(pinned, fleet.fake(pinned).projects.first(), pinned), ears, Outbox(servers) { clock }, { clock }) { "clip_${clips.incrementAndGet()}" }
        var changes = 0
        /** Each phase in turn, as the screen is told of them (the same one twice in a row once). */
        val phases = mutableListOf(talk.phase)
        init {
            talk.onChange = {
                changes++
                talk.phase.let { if (it != phases.last()) phases += it }
            }
        }

        /** The phases since the last call, after the one it ended on. */
        fun takePhases(): List<Phase> {
            val out = phases.drop(1)
            val last = phases.last()
            phases.clear()
            phases += last
            return out
        }

        /** The conversation as the screen shows it: who, which side, what, and whether it is still queued. */
        fun chat() = talk.conversation.map { "${if (it.mine) "me" else it.author}: ${it.body}" + if (it.delivery == Delivery.QUEUED) " (queued)" else "" }
    }

    private fun walkOn(name: String = "alpha") = FakeMue(name).apply { project("walk", "Walk app") }

    private fun mine(fake: FakeMue, text: String) = fake.post("walk", text, author = fake.meId, handle = fake.handle)

    // ---- connecting -------------------------------------------------------------------------------------

    @Test fun `on connect the latest message from the lead is read - not my own, not a digest`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "An older update.")
        p.alpha.post("walk", "**Latest:** the build is green.")
        // Pages of 2 in the fake: the lead's latest is two pages back, behind my reply and digests.
        mine(p.alpha, "My earlier reply.")
        p.alpha.post("walk", "Feed since noon.", author = null, handle = null, kind = "digest")
        p.alpha.post("walk", "Feed since one.", author = null, handle = null, kind = "digest")
        p.talk.connect()
        assertEquals(listOf("Latest: the build is green."), p.ears.take())
    }

    @Test fun `on connect with nothing from the lead yet, the member hears it is ready`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        mine(p.alpha, "Only me so far.")
        p.talk.connect()
        assertEquals(listOf("Connected to Walk app. Press play to talk."), p.ears.take())
        // Previous with nothing to read again says it once more.
        p.talk.key(Key.PREV)
        assertEquals(listOf("Connected to Walk app. Press play to talk."), p.ears.take())
    }

    @Test fun `a post by someone other than the lead says who wrote it`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "I reviewed it.", author = "mb_bob", handle = "bob")
        p.talk.connect()
        assertEquals(listOf("From bob. I reviewed it."), p.ears.take())
    }

    // ---- next and previous -----------------------------------------------------------------------------

    @Test fun `next skips the message being read, and previous reads it again from the start`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Long update.")
        p.ears.ends += Spoken.NEXT
        p.talk.connect()
        assertEquals(listOf("Long update."), p.ears.take()) // skipped: read once, not again
        // Next with nothing playing has nothing to skip.
        p.talk.key(Key.NEXT)
        assertEquals(emptyList<String>(), p.ears.take())
        // Previous after it: read again, to its end.
        p.talk.key(Key.PREV)
        assertEquals(listOf("Long update."), p.ears.take())
        // Previous in the middle of it: started again from the start, then read to its end.
        p.ears.ends += Spoken.PREV
        p.talk.key(Key.PREV)
        assertEquals(listOf("Long update.", "Long update."), p.ears.take())
    }

    @Test fun `previous in the middle of the first read starts it again`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Hello.")
        p.ears.ends += listOf(Spoken.PREV, Spoken.PREV)
        p.talk.connect()
        assertEquals(listOf("Hello.", "Hello.", "Hello."), p.ears.take())
    }

    // ---- replying ---------------------------------------------------------------------------------------

    @Test fun `play-pause in the middle of a message stops it and records - the reply is sent at once, with its Idempotency-Key`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "What next?")
        p.ears.ends += Spoken.TAP
        p.ears.recordings += Recording.Said("Ship it after lunch.")
        p.talk.connect()
        assertEquals(listOf("What next?", "🎙", "Sent."), p.ears.take()) // no read-back
        assertEquals(listOf("walk" to "Ship it after lunch.\n\n$SPOKEN_TAG"), p.alpha.leadPosts)
        assertEquals(listOf<String?>("phone-reply-clip_1"), p.alpha.idempotencyKeys)
        assertEquals(0, p.fleet.store.state.outbox.size)
    }

    @Test fun `play-pause with nothing playing records - nothing heard sends nothing, next cancels`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.ears.recordings += listOf(Recording.Empty, Recording.Cancelled, Recording.Failed("Speech recognition isn't available on this phone."))
        p.talk.key(Key.TAP)
        p.talk.key(Key.TAP)
        p.talk.key(Key.TAP)
        assertEquals(listOf("🎙", "Nothing heard.", "🎙", "Cancelled.", "🎙", "Speech recognition isn't available on this phone."), p.ears.take())
        assertEquals(emptyList<Pair<String, String>>(), p.alpha.leadPosts)
        assertEquals(0, p.fleet.store.state.outbox.size)
    }

    @Test fun `a recording is every stretch of speech until play-pause, across pauses`() = runBlocking<Unit> {
        val stretches = ArrayDeque(listOf(
            Segment.Pause("I think we should"),
            Segment.Pause(""), // a long pause: nothing heard, the recognizer starts again
            Segment.Pause("  wait for QA "),
            Segment.Stopped(Key.PREV, "before"), // previous doesn't end it
            Segment.Stopped(Key.TAP, "merging."),
        ))
        assertEquals(Recording.Said("I think we should wait for QA before merging."), dictate { stretches.removeFirst() })
        assertTrue(stretches.isEmpty())
    }

    @Test fun `next while recording cancels it, and play-pause after nothing heard is empty`() = runBlocking<Unit> {
        val cancelled = ArrayDeque(listOf(Segment.Pause("Half a thought"), Segment.Stopped(Key.NEXT, "and more")))
        assertEquals(Recording.Cancelled, dictate { cancelled.removeFirst() })
        val empty = ArrayDeque(listOf(Segment.Pause(""), Segment.Stopped(Key.TAP, " ")))
        assertEquals(Recording.Empty, dictate { empty.removeFirst() })
        assertEquals(Recording.Failed("no mic"), dictate { Segment.Broken("no mic") })
    }

    @Test fun `the recognizer breaking keeps what was heard - it fails only when nothing was`() = runBlocking<Unit> {
        val broke = "The app needs the microphone permission. Open it to allow it."
        val heard = ArrayDeque(listOf(Segment.Pause("I was saying"), Segment.Pause(""), Segment.Pause("something important"), Segment.Broken(broke)))
        assertEquals(Recording.Said("I was saying something important", interrupted = broke), dictate { heard.removeFirst() })
        val nothing = ArrayDeque(listOf(Segment.Pause(" "), Segment.Broken(broke)))
        assertEquals(Recording.Failed(broke), dictate { nothing.removeFirst() })
        // What its last session heard before it broke counts too.
        assertEquals(Recording.Said("all at once", interrupted = broke), dictate { Segment.Broken(broke, " all at once ") })
    }

    @Test fun `what was heard before the mic stopped is sent, and the member told so`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.ears.recordings += Recording.Said("Half of what I meant", interrupted = "The app needs the microphone permission. Open it to allow it.")
        p.talk.key(Key.TAP)
        assertEquals(listOf("🎙", "The mic stopped early, so I sent what I heard so far."), p.ears.take())
        assertEquals(listOf("walk" to "Half of what I meant\n\n$SPOKEN_TAG"), p.alpha.leadPosts)
        // Offline, it waits in the outbox like any reply, and the member hears both.
        p.alpha.down = true
        p.ears.recordings += Recording.Said("From the tunnel", interrupted = "The app needs the microphone permission. Open it to allow it.")
        p.talk.key(Key.TAP)
        assertEquals(listOf("🎙", "The mic stopped early. I can't reach alpha right now. I'll send it when it's back."), p.ears.take())
        assertEquals(listOf("From the tunnel"), p.fleet.store.state.outbox.map { it.text })
    }

    @Test fun `a recording stops at its ceiling and sends what was heard`() = runBlocking<Unit> {
        var clock = 0L
        val lefts = mutableListOf<Long>()
        val r = dictate(now = { clock }, maxMs = 10_000) { left ->
            lefts += left
            clock += 4_000
            Segment.Pause("more")
        }
        assertEquals(Recording.Said("more more more"), r)
        assertEquals(listOf(10_000L, 6_000L, 2_000L), lefts)
    }

    // ---- the slow conversation ---------------------------------------------------------------------------

    @Test fun `new lead replies are read after a chime, oldest first - my own echo, digests and other projects are not`() = runBlocking<Unit> {
        val a = walkOn().apply { project("ops", "Ops") }
        val p = Phone(a)
        a.post("walk", "First.")
        p.talk.connect()
        p.ears.take()
        // Nothing new: nothing said.
        p.talk.poll(); p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take())
        mine(a, "My reply.")
        a.post("walk", "Second.")
        a.post("walk", "Feed.", author = null, handle = null, kind = "digest")
        a.post("ops", "From another project.")
        a.post("walk", "Third.")
        a.post("walk", "Fourth.") // more than a page since the last read
        p.talk.poll()
        assertEquals(3, p.talk.queued)
        p.talk.catchUp()
        assertEquals(listOf("♪", "Second.", "♪", "Third.", "♪", "Fourth."), p.ears.take())
        // Previous reads the last one again.
        p.talk.key(Key.PREV)
        assertEquals(listOf("Fourth."), p.ears.take())
        // Only the lead thread was read: no Needs me, no other thread.
        val reads = a.paths.filter { it.startsWith("GET") }.map { it.substringBefore('?') }.toSet()
        assertEquals(setOf("GET /v1/me", "GET /v1/threads/th_walk"), reads)
    }

    @Test fun `my sent reply is not read back to me, and the lead's answer is`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.ears.recordings += Recording.Said("How is the build?")
        p.talk.key(Key.TAP)
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("🎙", "Sent."), p.ears.take())
        p.alpha.post("walk", "Green.")
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("♪", "Green."), p.ears.take())
    }

    @Test fun `replies that arrive while I'm recording are read after, each with its chime`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.ears.recordings += Recording.Said("Thinking out loud.")
        p.ears.whileRecording = {
            p.alpha.post("walk", "One.")
            p.alpha.post("walk", "Two.")
            p.talk.poll()
        }
        p.talk.key(Key.TAP)
        p.talk.catchUp()
        assertEquals(listOf("🎙", "Sent.", "♪", "One.", "♪", "Two."), p.ears.take())
    }

    @Test fun `play-pause during a new reply stops it to answer, and the rest still play`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.alpha.post("walk", "Question one?")
        p.alpha.post("walk", "Question two?")
        p.talk.poll()
        p.ears.take()
        p.ears.ends += Spoken.TAP
        p.ears.recordings += Recording.Said("Yes to one.")
        p.talk.catchUp()
        assertEquals(listOf("♪", "Question one?", "🎙", "Sent.", "♪", "Question two?"), p.ears.take())
    }

    @Test fun `offline - the reply is queued, the trouble said once, reads back off, and it all goes when the server is back`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Hello.")
        p.talk.connect()
        p.ears.take()
        p.alpha.down = true
        p.ears.recordings += Recording.Said("Sent from a dead zone.")
        p.talk.key(Key.TAP)
        assertEquals(listOf("🎙", "I can't reach alpha right now. I'll send it when it's back."), p.ears.take())
        assertEquals(1, p.fleet.store.state.outbox.size)
        assertEquals(POLL_MS, p.talk.nextPollMs)
        for (wait in listOf(16_000L, 32_000L, 60_000L, 60_000L)) {
            p.talk.poll(); p.talk.catchUp()
            assertEquals(wait, p.talk.nextPollMs)
        }
        assertEquals(listOf("I can't reach alpha. I'll keep trying."), p.ears.take()) // once
        p.alpha.down = false
        p.alpha.post("walk", "Got signal?")
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("alpha is back.", "One queued reply was sent.", "♪", "Got signal?"), p.ears.take())
        assertEquals(POLL_MS, p.talk.nextPollMs)
        assertEquals(listOf("walk" to "Sent from a dead zone.\n\n$SPOKEN_TAG"), p.alpha.leadPosts)
        // My reply, now in the thread, is not read to me.
        p.talk.poll(); p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take())
    }

    @Test fun `unreachable on connect - the latest message is read once the server answers`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "While you were away.")
        p.alpha.down = true
        p.talk.connect()
        assertEquals(listOf("I can't reach alpha. I'll keep trying."), p.ears.take())
        p.alpha.down = false
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("alpha is back.", "While you were away."), p.ears.take())
    }

    @Test fun `only the pinned pairing's queued replies are sent`() = runBlocking<Unit> {
        val a = walkOn("alpha"); val b = walkOn("beta")
        val p = Phone(a, b)
        Outbox(p.fleet.servers).apply {
            b.down = true
            add(target("beta", "walk"), "Queued for beta.", "clip_beta")
            flush()
            b.down = false
        }
        p.talk.connect()
        p.talk.poll()
        assertEquals(emptyList<Pair<String, String>>(), b.leadPosts)
        assertEquals(listOf("clip_beta"), p.fleet.store.state.outbox.map { it.id })
    }

    @Test fun `signed out - said once, and the conversation stays quiet until it is paired again`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.alpha.revoked = true
        p.talk.poll(); p.talk.catchUp()
        p.talk.poll(); p.talk.catchUp() // the pairing has left the list now
        assertEquals(listOf("alpha isn't paired any more. Pair it again in the app."), p.ears.take())
        assertEquals(listOf("alpha"), p.fleet.unpaired)
    }

    @Test fun `a lead thread I can't read is said once`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.forbidden += "th_walk"
        p.talk.connect()
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("I can't read the Walk app lead's thread."), p.ears.take())
    }

    // ---- the conversation on the screen ---------------------------------------------------------------------

    @Test fun `on connect the conversation is the thread's posts as written - no root, digest or event, mine marked`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.pageSize = 200 // as Mue pages: the history is the pages read on connect
        p.alpha.post("walk", "Lead thread for Walk app.", author = null, handle = null, kind = "root")
        p.alpha.post("walk", "**Plan:** ship the walk app.\n\n- one\n- two")
        mine(p.alpha, "Sounds good.\n\n$SPOKEN_TAG")
        p.alpha.post("walk", "Feed since noon.", author = null, handle = null, kind = "digest")
        p.alpha.post("walk", "claimed", author = null, handle = null, kind = "event")
        p.alpha.post("walk", "I reviewed it.", author = "mb_bob", handle = "bob")
        p.talk.connect()
        assertEquals(listOf("lead-bot: **Plan:** ship the walk app.\n\n- one\n- two", "me: Sounds good.", "bob: I reviewed it."), p.chat())
        assertEquals(listOf(false, true, false), p.talk.conversation.map { it.mine })
        assertEquals("2026-11-22T10:00:00Z", p.talk.conversation.first().at)
        // The current message is the latest from someone else, as read aloud.
        assertEquals("I reviewed it.", p.talk.current?.body)
        assertTrue(p.changes > 0)
    }

    @Test fun `my sent reply, a reply queued offline and the lead's answers are added in the order they were written`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "How do you want it?")
        p.talk.connect()
        p.ears.recordings += Recording.Said("Small and quiet.")
        p.talk.key(Key.TAP)
        assertEquals(listOf("lead-bot: How do you want it?", "me: Small and quiet."), p.chat())
        // Offline: the reply shows as queued at once.
        p.alpha.down = true
        p.ears.recordings += Recording.Said("From the tunnel.")
        p.talk.key(Key.TAP)
        assertEquals(listOf("lead-bot: How do you want it?", "me: Small and quiet.", "me: From the tunnel. (queued)"), p.chat())
        assertEquals("clip_2", p.talk.conversation.last().id)
        // The lead answered meanwhile; back online, the answer comes before my queued reply, which is now sent.
        p.alpha.post("walk", "Noted.")
        p.alpha.down = false
        p.talk.poll(); p.talk.catchUp()
        val after = listOf("lead-bot: How do you want it?", "me: Small and quiet.", "lead-bot: Noted.", "me: From the tunnel.")
        assertEquals(after, p.chat())
        assertTrue(p.talk.conversation.none { it.id.startsWith("clip_") })
        // Its echo in the thread is the same message: no duplicate.
        p.talk.poll(); p.talk.catchUp()
        assertEquals(after, p.chat())
        p.alpha.post("walk", "Done.")
        p.talk.poll(); p.talk.catchUp()
        assertEquals(after + "lead-bot: Done.", p.chat())
        assertEquals(p.talk.conversation.map { it.id }.sorted(), p.talk.conversation.map { it.id })
    }

    @Test fun `a reply whose answer was lost shows once - the read sees it before the retry does`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.alpha.loseNextAnswer = true
        p.ears.recordings += Recording.Said("Did that go?")
        p.talk.key(Key.TAP)
        assertEquals(listOf("me: Did that go? (queued)"), p.chat())
        // The read finds the post, then the retry gets the same post back (Idempotency-Key).
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("me: Did that go?"), p.chat())
        assertEquals(listOf("walk" to "Did that go?\n\n$SPOKEN_TAG"), p.alpha.leadPosts)
    }

    @Test fun `replies queued before the walk show on connect, and a refused one goes`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.down = true
        Outbox(p.servers).apply {
            add(target("alpha", "walk"), "Queued yesterday.", "clip_old")
            flush()
        }
        p.talk.connect()
        assertEquals(listOf("me: Queued yesterday. (queued)"), p.chat())
        p.alpha.down = false
        p.alpha.failWith = 422
        p.talk.poll(); p.talk.catchUp()
        assertEquals(emptyList<String>(), p.chat())
    }

    @Test fun `the current message follows what is read - on connect and on each new reply`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        assertEquals(null, p.talk.current)
        p.alpha.post("walk", "First news.")
        p.talk.poll(); p.talk.catchUp()
        assertEquals("First news.", p.talk.current?.body)
        val before = p.changes
        p.alpha.post("walk", "Second news.")
        p.talk.poll(); p.talk.catchUp()
        assertEquals("Second news.", p.talk.current?.body)
        assertEquals(listOf("lead-bot: First news.", "lead-bot: Second news."), p.chat())
        assertTrue(p.changes > before)
    }

    @Test fun `scrolled to the top, earlier pages load back to the thread's start - shown, never read aloud`() = runBlocking<Unit> {
        val p = Phone(walkOn()) // pages of 2 in the fake
        val written = mutableListOf<String>()
        for (i in 1..9) {
            p.alpha.post("walk", "Update $i."); written += "lead-bot: Update $i."
            if (i % 3 == 0) mine(p.alpha, "Reply $i.").also { written += "me: Reply $i." }
            p.alpha.post("walk", "Feed $i.", author = null, handle = null, kind = "digest")
        }
        // A page of nothing but digests: the load goes past it to a post.
        repeat(4) { p.alpha.post("walk", "Feed late.", author = null, handle = null, kind = "digest") }
        p.alpha.post("walk", "Latest.", author = "mb_bob", handle = "bob"); written += "bob: Latest."
        p.talk.connect()
        assertEquals(listOf("From bob. Latest."), p.ears.take())
        assertEquals(listOf("bob: Latest."), p.chat())
        assertEquals(History.MORE, p.talk.history)
        var loads = 0
        while (p.talk.history == History.MORE) {
            val before = p.chat()
            p.talk.loadEarlier()
            loads++
            // Each load shows earlier posts above what was there, never nothing.
            assertTrue(p.chat().size > before.size && p.chat().takeLast(before.size) == before)
        }
        assertEquals(History.START, p.talk.history)
        assertEquals(written, p.chat())
        assertEquals("lead-bot: Update 1.", p.chat().first())
        assertTrue(loads in 2 until written.size)
        // Nothing older was read aloud, queued to be read, or made current; at the start, a load reads nothing.
        val requests = p.alpha.requests
        p.talk.loadEarlier()
        assertEquals(requests, p.alpha.requests)
        p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take())
        assertEquals("Latest.", p.talk.current?.body)
        // The next read still reads only what is new.
        p.alpha.post("walk", "Newer.")
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("♪", "Newer."), p.ears.take())
        assertEquals(written + "lead-bot: Newer.", p.chat())
    }

    @Test fun `loading earlier messages waits for the first read, and a failure is shown, not said, then retried`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "First.")
        p.alpha.post("walk", "Second.")
        p.alpha.post("walk", "Third.")
        p.talk.loadEarlier() // before connecting: nothing to load from yet
        assertEquals(History.UNREAD, p.talk.history)
        assertEquals(0, p.alpha.requests)
        p.talk.connect()
        p.ears.take()
        assertEquals(listOf("lead-bot: Second.", "lead-bot: Third."), p.chat())
        p.alpha.down = true
        p.talk.loadEarlier()
        assertEquals(History.FAILED, p.talk.history)
        p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take())
        p.alpha.down = false
        p.talk.loadEarlier()
        assertEquals(History.START, p.talk.history)
        assertEquals(listOf("lead-bot: First.", "lead-bot: Second.", "lead-bot: Third."), p.chat())
        assertEquals(emptyList<String>(), p.ears.take())
    }

    @Test fun `play-pause or previous during something said acts on it - it isn't swallowed`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Hi.")
        p.talk.connect()
        p.ears.take()
        p.ears.ends += Spoken.PREV // during "Sent."
        p.ears.recordings += Recording.Said("Again.")
        p.talk.key(Key.TAP)
        assertEquals(listOf("🎙", "Sent.", "Hi."), p.ears.take())
        val q = Phone(walkOn())
        q.ears.ends += Spoken.TAP // during "Connected to Walk app. Press play to talk."
        q.ears.recordings += Recording.Said("Hello lead.")
        q.talk.connect()
        assertEquals(listOf("Connected to Walk app. Press play to talk.", "🎙", "Sent."), q.ears.take())
        assertEquals(listOf("walk" to "Hello lead.\n\n$SPOKEN_TAG"), q.alpha.leadPosts)
    }

    // ---- what it is doing: the phase and the banner ----------------------------------------------------------

    @Test fun `the phase goes connecting, reading, waiting, then listening, sending, reading the outcome, waiting`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Hello.")
        assertEquals(Phase.CONNECTING, p.talk.phase)
        assertEquals("Connecting to the Walk app lead…", p.talk.banner("Walk app lead"))
        var whileRead: Pair<Phase, String>? = null
        p.ears.whileSpeaking = { whileRead = p.talk.phase to p.talk.banner("Walk app lead") }
        p.talk.connect()
        assertEquals(Phase.READING to "Reading — Walk app lead", whileRead)
        assertEquals(listOf(Phase.READING, Phase.WAITING), p.takePhases())
        assertEquals("Waiting for reply", p.talk.banner("Walk app lead"))
        p.ears.take()
        // A spoken reply: listening while recording, sending while it is posted, then "Sent." is read.
        var whileRecording: String? = null
        p.ears.whileRecording = { whileRecording = p.talk.banner("Walk app lead") }
        var whilePosting: Phase? = null
        p.alpha.hold = { whilePosting = p.talk.phase }
        p.ears.recordings += Recording.Said("Reply.")
        p.talk.key(Key.TAP)
        assertEquals("Listening — tap Send or play/pause to send", whileRecording)
        assertEquals(Phase.SENDING, whilePosting)
        assertEquals(listOf(Phase.LISTENING, Phase.SENDING, Phase.READING, Phase.WAITING), p.takePhases())
        assertEquals(listOf("🎙", "Sent."), p.ears.take())
        // A new message: reading from its chime to its end, then waiting.
        p.alpha.post("walk", "News.")
        p.talk.poll()
        assertEquals(emptyList<Phase>(), p.takePhases())
        p.talk.catchUp()
        assertEquals(listOf(Phase.READING, Phase.WAITING), p.takePhases())
        // Nothing heard, cancelled: listening, then reading what is said, never sending.
        p.ears.recordings += listOf(Recording.Empty, Recording.Cancelled)
        p.talk.key(Key.TAP)
        p.talk.key(Key.TAP)
        assertEquals(listOf(Phase.LISTENING, Phase.READING, Phase.WAITING, Phase.LISTENING, Phase.READING, Phase.WAITING), p.takePhases())
    }

    @Test fun `offline the banner says so, with what is queued, and once it is back it waits again`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.down = true
        p.talk.connect()
        assertEquals(listOf(Phase.READING, Phase.WAITING), p.takePhases()) // the trouble was read
        assertEquals("Offline — retrying", p.talk.banner("Walk app lead"))
        assertTrue(p.talk.send("Typed while offline."))
        assertEquals(listOf(Phase.SENDING, Phase.WAITING), p.takePhases())
        assertEquals("Offline — retrying · 1 queued", p.talk.banner("Walk app lead"))
        p.alpha.down = false
        p.talk.poll(); p.talk.catchUp()
        assertEquals("Waiting for reply", p.talk.banner("Walk app lead"))
        assertEquals(false, p.talk.offline)
        // A post whose answer is lost waits in the outbox though the thread reads fine.
        p.alpha.loseNextAnswer = true
        p.talk.send("Did that go?")
        assertEquals("Waiting for reply · 1 queued (offline)", p.talk.banner("Walk app lead"))
        // A trouble that isn't the network's is shown as it is said.
        p.alpha.forbidden += "th_walk"
        p.talk.poll()
        assertEquals("I can't read the Walk app lead's thread.", p.talk.banner("Walk app lead"))
    }

    // ---- typed replies ------------------------------------------------------------------------------------

    @Test fun `a typed reply is posted as written, with its Idempotency-Key, and nothing is said`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Can you hear me?")
        p.talk.connect()
        p.ears.take()
        assertTrue(p.talk.send("  Typing: I'm on the bus.\nTwo lines.  "))
        assertEquals(listOf("walk" to "Typing: I'm on the bus.\nTwo lines."), p.alpha.leadPosts) // no spoken tag
        assertEquals(listOf<String?>("phone-reply-clip_1"), p.alpha.idempotencyKeys)
        assertEquals(emptyList<String>(), p.ears.take())
        assertEquals(listOf("lead-bot: Can you hear me?", "me: Typing: I'm on the bus.\nTwo lines."), p.chat())
        assertEquals(Delivery.SENT, p.talk.conversation.last().delivery)
        assertEquals(0, p.fleet.store.state.outbox.size)
        // Its echo in the thread isn't read to me, nor shown twice.
        p.talk.poll(); p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take())
        assertEquals(2, p.chat().size)
        assertEquals(Phase.WAITING, p.talk.phase)
    }

    @Test fun `blank typed text is ignored`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        val before = p.changes
        assertEquals(false, p.talk.send(""))
        assertEquals(false, p.talk.send(" \n\t "))
        assertEquals(emptyList<Pair<String, String>>(), p.alpha.leadPosts)
        assertEquals(0, p.fleet.store.state.outbox.size)
        assertEquals(before, p.changes)
        // No clip was used up: the next reply is the first.
        p.talk.send("Now something.")
        assertEquals(listOf<String?>("phone-reply-clip_1"), p.alpha.idempotencyKeys)
    }

    @Test fun `offline a typed reply is queued at once, then goes as written - silently - when the server is back`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.alpha.down = true
        var shown: List<String>? = null
        p.alpha.hold = { shown = p.chat() } // what the screen showed while it was out
        assertTrue(p.talk.send("From the tunnel."))
        assertEquals(listOf("me: From the tunnel. (queued)"), shown)
        assertEquals(listOf("me: From the tunnel. (queued)"), p.chat())
        assertEquals(listOf(false), p.fleet.store.state.outbox.map { it.spoken })
        assertEquals(emptyList<String>(), p.ears.take()) // not "I can't reach alpha"
        p.alpha.down = false
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("walk" to "From the tunnel."), p.alpha.leadPosts)
        assertEquals(listOf<String?>("phone-reply-clip_1"), p.alpha.idempotencyKeys)
        assertEquals(listOf("me: From the tunnel."), p.chat())
        assertEquals(emptyList<String>(), p.ears.take()) // not "One queued reply was sent"
    }

    @Test fun `a refused typed reply is shown, not said, and the next one clears it`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.alpha.failWith = 422
        p.talk.send("Into the void.")
        assertEquals("alpha refused that reply (\"Into the void.\"): HTTP 422", p.talk.note)
        assertEquals(emptyList<String>(), p.chat())
        assertEquals(emptyList<String>(), p.ears.take())
        p.alpha.failWith = null
        p.talk.send("Again.")
        assertEquals(null, p.talk.note)
        // Queued offline, then refused at a later read: shown as well.
        p.alpha.down = true
        p.talk.send("Later.")
        p.alpha.down = false
        p.alpha.failWith = 422
        p.talk.poll(); p.talk.catchUp()
        assertEquals("alpha refused a queued reply (\"Later.\"): HTTP 422", p.talk.note)
        assertEquals(listOf("alpha said: HTTP 422"), p.ears.take()) // the read failing, not the reply
    }

    @Test fun `a typed reply's flush tells what it did to spoken replies queued earlier - never the typed one`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.alpha.down = true
        p.ears.recordings += Recording.Said("Dictated offline.")
        p.talk.key(Key.TAP)
        p.ears.take()
        p.alpha.down = false
        assertTrue(p.talk.send("Typed after."))
        assertEquals(listOf("walk" to "Dictated offline.\n\n$SPOKEN_TAG", "walk" to "Typed after."), p.alpha.leadPosts)
        assertEquals(emptyList<String>(), p.ears.take()) // kept for the next read
        p.talk.catchUp()
        assertEquals(listOf("One queued reply was sent."), p.ears.take())
        assertEquals(null, p.talk.note)
        assertEquals(listOf("me: Dictated offline.", "me: Typed after."), p.chat())
    }

    @Test fun `a typed reply's flush refusing a spoken reply queued earlier says so, and shows its own refusal`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.alpha.down = true
        p.ears.recordings += Recording.Said("Dictated offline.")
        p.talk.key(Key.TAP)
        p.ears.take()
        p.alpha.down = false
        p.alpha.failWith = 422
        p.talk.send("Typed after.")
        assertEquals("alpha refused that reply (\"Typed after.\"): HTTP 422", p.talk.note)
        p.talk.catchUp()
        assertEquals(listOf("alpha refused a queued reply: HTTP 422"), p.ears.take())
        assertEquals(emptyList<Pair<String, String>>(), p.alpha.leadPosts)
        assertEquals(emptyList<String>(), p.chat())
    }

    @Test fun `typing while a message is read sends it, and the reading goes on`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.alpha.post("walk", "A long update.")
        p.alpha.post("walk", "And another.")
        p.talk.poll()
        p.ears.take()
        var phase: Phase? = null
        p.ears.whileSpeaking = { text ->
            if (text == "A long update.") {
                p.talk.send("Typed mid-read.")
                phase = p.talk.phase
            }
        }
        p.talk.catchUp()
        assertEquals(Phase.READING, phase) // back to reading once it was sent
        assertEquals(listOf("♪", "A long update.", "♪", "And another."), p.ears.take())
        assertEquals(listOf("walk" to "Typed mid-read."), p.alpha.leadPosts)
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("lead-bot: A long update.", "lead-bot: And another.", "me: Typed mid-read."), p.chat())
        assertEquals(emptyList<String>(), p.ears.take())
    }

    @Test fun `typed replies and reads at the same time - each reply posted and shown once`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.pageSize = 200 // as Mue pages: a read sees every message since the last
        p.talk.connect()
        p.ears.take()
        runBlocking(Dispatchers.Default) {
            (1..20).flatMap { i ->
                listOf(launch { p.talk.send("Typed $i.") }, launch { p.talk.poll() }, launch { p.alpha.post("walk", "Lead $i.") })
            }.joinAll()
        }
        p.talk.poll()
        val typed = (1..20).map { "Typed $it." }
        assertEquals(typed.toSet(), p.alpha.leadPosts.map { it.second }.toSet())
        assertEquals(20, p.alpha.leadPosts.size)
        val mine = p.talk.conversation.filter { it.mine }
        assertEquals(typed.sorted(), mine.map { it.body }.sorted())
        assertTrue(mine.all { it.delivery == Delivery.SENT && it.id.startsWith("ms_") })
        assertEquals(p.talk.conversation.map { it.id }.distinct().sorted(), p.talk.conversation.map { it.id })
        assertEquals(40, p.talk.conversation.size)
        assertEquals(0, p.fleet.store.state.outbox.size)
    }

    // ---- earbud keys during the chime ---------------------------------------------------------------------

    @Test fun `play-pause during the chime answers that message at once`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Hello.")
        p.talk.connect()
        p.ears.take()
        p.alpha.post("walk", "Ready to ship?")
        p.alpha.post("walk", "Also: lunch?")
        p.talk.poll()
        p.ears.chimeKeys += Key.TAP
        p.ears.recordings += Recording.Said("Yes, ship it.")
        p.talk.catchUp()
        assertEquals(listOf("♪", "🎙", "Sent.", "♪", "Also: lunch?"), p.ears.take())
        assertEquals(listOf("walk" to "Yes, ship it.\n\n$SPOKEN_TAG"), p.alpha.leadPosts)
    }

    @Test fun `next during the chime skips that message - it is the current one, and previous reads it`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.alpha.post("walk", "Skip me.")
        p.talk.poll()
        p.ears.chimeKeys += Key.NEXT
        p.talk.catchUp()
        assertEquals(listOf("♪"), p.ears.take())
        assertEquals("Skip me.", p.talk.current?.body)
        p.talk.key(Key.PREV)
        assertEquals(listOf("Skip me."), p.ears.take())
    }

    @Test fun `previous during the chime reads the current message again, then the new one`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Earlier.")
        p.talk.connect()
        p.ears.take()
        p.alpha.post("walk", "Newer.")
        p.talk.poll()
        p.ears.chimeKeys += Key.PREV
        p.talk.catchUp()
        assertEquals(listOf("♪", "Earlier.", "♪", "Newer."), p.ears.take())
        // With nothing read before, previous reads the new one.
        val q = Phone(walkOn())
        q.talk.connect()
        q.alpha.post("walk", "First ever.")
        q.talk.poll()
        q.ears.take()
        q.ears.chimeKeys += Key.PREV
        q.talk.catchUp()
        assertEquals(listOf("♪", "First ever."), q.ears.take())
    }

    // ---- read aloud off ----------------------------------------------------------------------------------

    @Test fun `read aloud off - new replies are shown and current, never chimed or read, and typed replies still go`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.alpha.post("walk", "Latest before I went quiet.")
        p.talk.readAloud = false
        p.talk.connect()
        // Nothing said on connect: not the latest message, not the ready line; it is the current one, for Re-read.
        assertEquals(emptyList<String>(), p.ears.take())
        assertEquals("Latest before I went quiet.", p.talk.current?.body)
        assertEquals(Phase.WAITING, p.talk.phase)
        p.alpha.post("walk", "One.")
        p.alpha.post("walk", "Two.")
        p.talk.poll(); p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take()) // no chime, no speech
        assertEquals(0, p.talk.queued)
        assertEquals("Two.", p.talk.current?.body)
        assertEquals(listOf("lead-bot: Latest before I went quiet.", "lead-bot: One.", "lead-bot: Two."), p.chat())
        assertEquals(Phase.WAITING, p.talk.phase)
        // A typed reply goes as ever.
        assertTrue(p.talk.send("In a meeting, reading only."))
        assertEquals(listOf("walk" to "In a meeting, reading only."), p.alpha.leadPosts)
        assertEquals(emptyList<String>(), p.ears.take())
        // Re-read is asked for: it reads the newest.
        p.talk.key(Key.PREV)
        assertEquals(listOf("Two."), p.ears.take())
    }

    @Test fun `read aloud off - notices are not said, the trouble still shows`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.talk.readAloud = false
        p.alpha.down = true
        p.talk.poll(); p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take())
        assertEquals("I can't reach alpha. I'll keep trying.", p.talk.trouble)
        assertTrue(p.talk.offline)
        p.alpha.down = false
        p.talk.poll(); p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take()) // not "alpha is back." either
        assertEquals(null, p.talk.trouble)
    }

    @Test fun `turning read aloud off while a message is read stops it at once and drops the ones waiting`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.alpha.post("walk", "A long update.")
        p.alpha.post("walk", "Another one.")
        p.alpha.post("walk", "And a third.")
        p.talk.poll()
        assertEquals(3, p.talk.queued)
        p.ears.whileSpeaking = { if (it == "A long update.") p.talk.readAloud = false }
        p.talk.catchUp()
        assertEquals(listOf("♪", "A long update."), p.ears.take()) // stopped, and the others not chimed or read
        assertEquals(1, p.ears.hushes)
        assertEquals(0, p.talk.queued)
        assertEquals("And a third.", p.talk.current?.body)
        assertEquals(Phase.WAITING, p.talk.phase)
        // Off again changes nothing: no second hush.
        p.talk.readAloud = false
        assertEquals(1, p.ears.hushes)
    }

    @Test fun `turning read aloud off during the chime stops it - the message is not read`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.alpha.post("walk", "Quiet please.")
        p.talk.poll()
        p.ears.whileChiming = { p.talk.readAloud = false }
        p.talk.catchUp()
        assertEquals(listOf("♪"), p.ears.take())
        assertEquals(1, p.ears.hushes)
        assertEquals("Quiet please.", p.talk.current?.body)
        // With more waiting, the newest stays the current one (what Re-read reads), not the one chimed.
        p.talk.readAloud = true
        p.alpha.post("walk", "Chimed.")
        p.alpha.post("walk", "Newest.")
        p.talk.poll()
        p.talk.catchUp()
        assertEquals(listOf("♪"), p.ears.take())
        assertEquals(2, p.ears.hushes)
        assertEquals("Newest.", p.talk.current?.body)
        p.talk.key(Key.PREV)
        assertEquals(listOf("Newest."), p.ears.take())
    }

    @Test fun `turning read aloud off never stops a recording`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.ears.recordings += Recording.Said("Still sending this.")
        p.ears.whileRecording = { p.talk.readAloud = false }
        p.talk.key(Key.TAP)
        // The reply goes on to its end and is sent; its outcome, asked for, is still said.
        assertEquals(listOf("walk" to "Still sending this.\n\n$SPOKEN_TAG"), p.alpha.leadPosts)
        assertEquals(listOf("🎙", "Sent."), p.ears.take())
    }

    @Test fun `read aloud back on - the next replies are chimed and read again`() = runBlocking<Unit> {
        val p = Phone(walkOn())
        p.talk.connect()
        p.ears.take()
        p.talk.readAloud = false
        p.alpha.post("walk", "Missed aloud.")
        p.talk.poll(); p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take())
        p.talk.readAloud = true
        // What came while it was off isn't read late; the next reply is.
        p.talk.catchUp()
        assertEquals(emptyList<String>(), p.ears.take())
        p.alpha.post("walk", "Heard again.")
        p.talk.poll(); p.talk.catchUp()
        assertEquals(listOf("♪", "Heard again."), p.ears.take())
        p.talk.key(Key.PREV)
        assertEquals(listOf("Heard again."), p.ears.take())
    }

    // ---- what is gone ------------------------------------------------------------------------------------

    /**
     * Needs me and threads came back to the screen only (touch, never read aloud): the old spoken Needs me (the yes gate,
     * the news queue) stays gone, the voice side of the app never reads asks, exits or Needs me, and the screens that
     * show them never reach the voice, nor the read-aloud switch: they stay silent with it on or off.
     */
    @Test fun `Needs me and threads stay off the voice`() {
        val core = File("src/main/kotlin/com/usemue/phone/walk/core")
        val app = File("../walk/src/main/java/com/usemue/phone/walk")
        assertTrue(core.isDirectory && app.isDirectory)
        fun hits(files: List<File>, words: List<String>) = files.flatMap { f ->
            f.readLines().mapIndexedNotNull { i, line -> words.firstOrNull { line.lowercase().contains(it) }?.let { "${f.path}:${i + 1}: $it" } }
        }
        val all = (core.walkTopDown() + app.walkTopDown()).filter { it.isFile }.toList()
        assertEquals(emptyList<String>(), hits(all, listOf("yesgate", "yes gate", "newsqueue")))
        val voice = listOf("Walk.kt", "Talk.kt", "Speech.kt", "Outbox.kt", "ReadAloud.kt").map { File(core, it) } +
            listOf("WalkService.kt", "Voice.kt").map { File(app, it) }
        assertEquals(emptyList<String>(), hits(voice, listOf("needs-me", "needsme", "/v1/asks", "/exit", "threadview", "askof")))
        val screens = listOf("NeedsMe.kt", "ThreadView.kt", "Links.kt").map { File(core, it) } + File(app, "ThreadScreen.kt")
        assertTrue(screens.all { it.isFile })
        assertEquals(emptyList<String>(), hits(screens, listOf("texttospeech", "voice", "speak", "walkservice", "speech", "key.", "readaloud")))
    }
}
