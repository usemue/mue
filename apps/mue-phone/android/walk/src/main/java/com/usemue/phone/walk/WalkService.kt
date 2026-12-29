package com.usemue.phone.walk

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.KeyEvent
import androidx.core.content.IntentCompat
import com.usemue.phone.walk.core.ChatMessage
import com.usemue.phone.walk.core.Key
import com.usemue.phone.walk.core.History
import com.usemue.phone.walk.core.LeadTalk
import com.usemue.phone.walk.core.Message
import com.usemue.phone.walk.core.Outbox
import com.usemue.phone.walk.core.Phase
import com.usemue.phone.walk.core.Recording
import com.usemue.phone.walk.core.Selection
import com.usemue.phone.walk.core.ServerProject
import com.usemue.phone.walk.core.Servers
import com.usemue.phone.walk.core.Spoken
import com.usemue.phone.walk.core.TalkAudio
import com.usemue.phone.walk.core.dictate
import com.usemue.phone.walk.core.discardedSay
import com.usemue.phone.walk.core.sameLead
import com.usemue.phone.walk.core.speakable
import com.usemue.phone.walk.core.takeDiscarded
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The walk: a foreground service (media + microphone) that keeps a slow voice conversation with the one lead picked in
 * the app (the store's last selection), with the screen off. Earbud keys: play/pause = reply (again = send), next =
 * skip (or cancel the reply), previous = read the message again. A reply typed in the app goes too (`send`), silently.
 * The app's read-aloud switch goes to the talk: turned off, what is said or chimed stops at once (`hush`).
 * The logic lives in walk-core (`LeadTalk`); this is the audio, the keys and the timer that reads the lead thread.
 */
class WalkService : Service() {
    private val scope = CoroutineScope(
        SupervisorJob() + Dispatchers.Main.immediate +
            CoroutineExceptionHandler { _, e -> Log.w(WalkApp.TAG, "walk error: ${e.javaClass.simpleName}") },
    )
    private lateinit var app: WalkApp
    private lateinit var audio: AudioManager
    private lateinit var session: MediaSession
    private lateinit var speaker: Speaker
    private lateinit var ears: Ears
    private lateinit var mic: MicRoute
    private lateinit var silence: SilentTrack
    private lateinit var chime: Chime
    private val keys = Channel<Key>(Channel.CONFLATED)
    private val wake = Channel<Unit>(Channel.CONFLATED)
    /** Read aloud went off: stop what is said or chimed now. Its own channel, so a recording (which reads `keys`) goes on. */
    private val hush = Channel<Unit>(Channel.CONFLATED)
    /** The read-aloud switch, to the live talk (both on the main thread). */
    private val readAloud: (Boolean) -> Unit = { on -> talk?.readAloud = on }
    private var talking: Job? = null
    private var talk: LeadTalk? = null
    private var focus: AudioFocusRequest? = null
    private var lastKeyAt = 0L
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var mirrorPosted = false
    private val net = object : ConnectivityManager.NetworkCallback() {
        // Back in signal: read the lead thread (and send what is queued) now, not at the next tick.
        override fun onAvailable(network: Network) {
            scope.launch {
                talk?.let { guarded { it.poll() } }
                wake.trySend(Unit)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        app = application as WalkApp
        audio = getSystemService(AudioManager::class.java)
        speaker = Speaker(this)
        ears = Ears(this)
        mic = MicRoute(audio)
        silence = SilentTrack()
        chime = Chime()
        session = MediaSession(this, "mue-walk").apply {
            setCallback(callback, Handler(Looper.getMainLooper()))
            setMetadata(MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, "Mue walk").build())
            val actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
                PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS or PlaybackState.ACTION_STOP
            setPlaybackState(PlaybackState.Builder().setActions(actions).setState(PlaybackState.STATE_PLAYING, 0, 1f).build())
            isActive = true
        }
        running = true
        typed = { to, text ->
            val t = talk
            // Only to the lead the screen shows: never to a talk still running for the lead switched away from.
            if (t == null || !sameLead(talkingTo, to) || text.isBlank()) false
            else {
                // Main.immediate: the reply is in the outbox before launch returns, so the app can clear its box.
                // Then a read: what its flush did to spoken replies queued earlier is said.
                scope.launch { t.send(text); wake.trySend(Unit) }
                true
            }
        }
        goForeground()
        requestFocus()
        silence.play()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(net)
        app.readAloud.watchers += readAloud
        changed()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> stopSelf()
            ACTION_KEY -> intent.getStringExtra(EXTRA_KEY)?.let { k -> Key.entries.firstOrNull { it.name == k } }?.let { onKey(it, "app") }
            ACTION_EARLIER -> scope.launch { talk?.loadEarlier() }
            else -> {
                // Started (or switched to another lead) from the app: talk to the lead it picked.
                goForeground()
                connect()
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        typed = null
        talkingTo = null
        status = ""
        phase = Phase.CONNECTING
        trouble = null
        note = null
        conversation = emptyList()
        history = History.UNREAD
        current = null
        app.readAloud.watchers -= readAloud
        scope.cancel()
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(net) }
        audio.clearCommunicationDevice()
        audio.mode = AudioManager.MODE_NORMAL
        focus?.let { audio.abandonAudioFocusRequest(it) }
        speaker.shutdown()
        silence.release()
        session.release()
        changed()
        super.onDestroy()
    }

    // ---- keys -----------------------------------------------------------------------------------------

    /**
     * A key, from `source` (logged with the time, so a stray event, such as a Bluetooth reconnect or a controller,
     * shows in logcat as what ended a recording).
     */
    private fun onKey(k: Key, source: String) {
        // One earbud tap can arrive as two events (PLAY then PAUSE, say): take the first.
        val t = SystemClock.elapsedRealtime()
        val taken = t - lastKeyAt >= 400
        Log.i(WalkApp.TAG, "key $k from $source at $t${if (taken) "" else " (dropped: a second event of one tap)"}")
        if (!taken) return
        lastKeyAt = t
        keys.trySend(k)
    }

    private val callback = object : MediaSession.Callback() {
        override fun onMediaButtonEvent(intent: Intent): Boolean {
            val ev = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
                ?: return super.onMediaButtonEvent(intent)
            val key = when (ev.keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> Key.TAP
                KeyEvent.KEYCODE_MEDIA_NEXT -> Key.NEXT
                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> Key.PREV
                else -> return super.onMediaButtonEvent(intent)
            }
            if (ev.action == KeyEvent.ACTION_DOWN && ev.repeatCount == 0) onKey(key, "media button ${KeyEvent.keyCodeToString(ev.keyCode)} device ${ev.deviceId}")
            return true
        }

        // The notification's buttons and other controllers.
        override fun onPlay() = onKey(Key.TAP, "controller play")
        override fun onPause() = onKey(Key.TAP, "controller pause")
        override fun onSkipToNext() = onKey(Key.NEXT, "controller next")
        override fun onSkipToPrevious() = onKey(Key.PREV, "controller previous")
        override fun onStop() = stopSelf()
    }

    private fun drainKeys() { while (keys.tryReceive().isSuccess) Unit }

    private fun drainHush() { while (hush.tryReceive().isSuccess) Unit }

    // ---- speaking and recording -----------------------------------------------------------------------

    /** Speak `text` until its end, a key or a hush (as next), which stop it. Keys and hushes from before are dropped. */
    private suspend fun speak(text: String): Spoken {
        drainKeys()
        drainHush()
        val done = speaker.speak(text)
        return select {
            done.onAwait { if (it) Spoken.DONE else Spoken.FAILED }
            hush.onReceive {
                speaker.stop()
                Spoken.NEXT
            }
            keys.onReceive {
                speaker.stop()
                when (it) {
                    Key.TAP -> Spoken.TAP
                    Key.NEXT -> Spoken.NEXT
                    Key.PREV -> Spoken.PREV
                }
            }
        }
    }

    private suspend fun say(text: String) { speak(text) }

    /**
     * A reply: the earbud mic (SCO) when there is one, a beep once it is ready, then the recognizer, stretch after
     * stretch, until play/pause (send) or next (cancel); then back to A2DP.
     */
    private suspend fun record(): Recording {
        if (!ears.available) return Recording.Failed("Speech recognition isn't available on this phone.")
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return Recording.Failed("The app needs the microphone permission. Open it to allow it.")
        }
        silence.pause()
        try {
            val earbud = mic.open()
            cue(earbud != null)
            drainKeys()
            return dictate { left -> ears.segment(keys, left) }
        } finally {
            mic.close()
            silence.play()
        }
    }

    /** The chime, until its end (null) or a key pressed meanwhile, which stops it and is returned (a hush: as next). */
    private suspend fun ring(): Key? = coroutineScope {
        drainHush()
        val playing = async { chime.play() }
        select<Key?> {
            playing.onAwait { null }
            hush.onReceive {
                playing.cancel()
                Key.NEXT
            }
            keys.onReceive {
                playing.cancel()
                it
            }
        }
    }

    /** The earbuds, as the conversation uses them (walk-core's LeadTalk). */
    private val earbuds = object : TalkAudio {
        override suspend fun speak(text: String) = this@WalkService.speak(text)
        override suspend fun chime() = ring()
        override suspend fun record() = this@WalkService.record()
        override fun hush() { hush.trySend(Unit) }
    }

    // ---- the conversation -----------------------------------------------------------------------------

    private fun connect() {
        // At once, before the old talk is awaited: nothing typed or shown goes to (or comes from) the lead switched away from.
        talk = null
        talkingTo = null
        conversation = emptyList()
        history = History.UNREAD
        current = null
        phase = Phase.CONNECTING
        trouble = null
        note = null
        changed()
        val old = talking
        talking = scope.launch {
            old?.cancelAndJoin()
            speaker.stop()
            drainKeys()
            converse()
        }
    }

    private suspend fun converse() {
        if (!speaker.awaitReady()) {
            Log.w(WalkApp.TAG, "text-to-speech is not available")
            stopSelf()
            return
        }
        val chosen = synchronized(app.store.state) { app.store.state.last }
        val server = chosen?.let { c -> app.pairings.servers().firstOrNull { it.id == c.pairing } }
        if (chosen == null || server == null) {
            say("Pick a lead in the app first.")
            stopSelf()
            return
        }
        // Only the chosen pairing: its lead thread is the only one read, and only its queued replies are sent.
        val servers = Servers({ app.pairings.servers().filter { it.id == chosen.pairing } }, app.store) { s ->
            if (app.pairings.markUnpaired(s)) Log.i(WalkApp.TAG, "server unpaired (401)")
        }
        val t = LeadTalk(servers, ServerProject(server.name, chosen.project, chosen.pairing), earbuds, Outbox(servers)) { "clip_" + UUID.randomUUID() }
        t.readAloud = app.readAloud.on
        // The screen (the chat, its header and composer) and the notification: on connect, on each reply sent or queued, on
        // each read that brings something new, as earlier messages load, and as the phase changes. Told once per turn of
        // the main thread, so a phase held only between two lines (waiting, from one read to the next) never shows.
        // Only the current talk's (a load still out from the lead switched away from is ignored), and not once stopped.
        t.onChange = {
            if (!mirrorPosted) {
                mirrorPosted = true
                main.post {
                    mirrorPosted = false
                    if (running && talk === t) mirror(t)
                }
            }
        }
        talk = t
        talkingTo = chosen
        lead = "${speakable(chosen.project.title)} lead" + if (app.pairings.servers().size > 1) " on ${server.name}" else ""
        session.setMetadata(MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, "Mue walk: $lead").build())
        mirror(t)
        app.store.takeDiscarded().takeIf { it > 0 }?.let { say(discardedSay(it)) }
        coroutineScope {
            launch {
                while (true) {
                    delay(t.nextPollMs)
                    guarded { t.poll() }
                    wake.trySend(Unit)
                }
            }
            guarded { t.connect() }
            while (true) {
                guarded { t.catchUp() }
                val k = select<Key?> {
                    keys.onReceive { it }
                    wake.onReceive { null }
                }
                if (k != null) guarded { t.key(k) }
            }
        }
    }

    /** A failure is said, never fatal to the walk; nothing sensitive goes to the log. */
    private suspend fun guarded(block: suspend () -> Unit) {
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w(WalkApp.TAG, "walk step failed: ${e.javaClass.simpleName}")
            say("Something went wrong. Try again.")
        }
    }

    /** The talk's state, for the screen and the notification. */
    private fun mirror(t: LeadTalk) {
        conversation = t.conversation
        history = t.history
        current = t.current
        phase = t.phase
        trouble = t.trouble
        note = t.note
        setStatus(t.banner(lead))
        changed()
    }

    // ---- foreground -----------------------------------------------------------------------------------

    private fun setStatus(s: String) {
        if (s == status) return
        status = s
        // Only the notification changes: calling startForeground again from the background could be refused.
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification())
    }

    private fun goForeground() {
        val canMic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or (if (canMic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        startForeground(NOTIFICATION_ID, notification(), type)
    }

    private fun notification(): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, Intent(this, WalkService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, WalkApp.CH_WALK)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Mue walk")
            .setContentText(status.ifEmpty { "Starting" })
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Stop", stop).build())
            .setStyle(Notification.MediaStyle().setMediaSession(session.sessionToken))
            .build()
    }

    private fun requestFocus() {
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .build()
        audio.requestAudioFocus(req)
        focus = req
    }

    companion object {
        const val ACTION_STOP = "com.usemue.phone.walk.STOP"
        const val ACTION_CONNECT = "com.usemue.phone.walk.CONNECT"
        const val ACTION_KEY = "com.usemue.phone.walk.KEY"
        const val ACTION_EARLIER = "com.usemue.phone.walk.EARLIER"
        const val EXTRA_KEY = "key"
        const val NOTIFICATION_ID = 1

        @Volatile var running = false
            private set
        /** What the walk is doing, as the notification says it (LeadTalk's `banner`), and the chat header under `statusLine`; empty when it isn't running. */
        @Volatile var status = ""
            private set
        /** What the walk is doing (LeadTalk's `phase`): the header's status and its colour, the reading strip and the recording bar. */
        @Volatile var phase = Phase.CONNECTING
            private set
        /** The trouble reading the lead thread (LeadTalk's `trouble`), null while reads work. */
        @Volatile var trouble: String? = null
            private set
        /** A typed reply refused (LeadTalk's `note`), shown above the composer. */
        @Volatile var note: String? = null
            private set
        /** The lead the live talk is with (the store's last selection when it started); null while not talking or switching. */
        @Volatile var talkingTo: Selection? = null
            private set
        /** The lead talked to ("Mue development lead", with its server when several are paired). */
        @Volatile var lead = ""
            private set
        /** The conversation with the lead, as written (LeadTalk's): the screen's transcript; empty when not talking. */
        @Volatile var conversation: List<ChatMessage> = emptyList()
            private set
        /** How far back `conversation` goes (LeadTalk's `history`): the screen loads earlier messages while there are more. */
        @Volatile var history = History.UNREAD
            private set
        /** The message read last (LeadTalk's `current`), the one Re-read reads again; null before the lead said anything. */
        @Volatile var current: Message? = null
            private set
        /** Told on the main thread whenever `running`, `talkingTo`, `status`, `phase`, `trouble`, `note`, `conversation`, `history` or `current` changes (the app's screen). */
        val watchers = CopyOnWriteArrayList<() -> Unit>()
        private fun changed() = watchers.forEach { it() }

        /** Talk to the lead last picked (the store's), starting the walk or switching it to that lead. */
        fun connect(context: Context) = context.startForegroundService(Intent(context, WalkService::class.java).setAction(ACTION_CONNECT))
        /** An on-screen button standing in for an earbud key. */
        fun press(context: Context, key: Key) {
            if (running) context.startService(Intent(context, WalkService::class.java).setAction(ACTION_KEY).putExtra(EXTRA_KEY, key.name))
        }
        /** The chat was scrolled to its top: load the earlier messages (shown, not read aloud). */
        fun earlier(context: Context) {
            if (running) context.startService(Intent(context, WalkService::class.java).setAction(ACTION_EARLIER))
        }
        fun stop(context: Context) = context.stopService(Intent(context, WalkService::class.java))

        private var typed: ((Selection, String) -> Boolean)? = null
        /**
         * A typed reply to `to`, the lead the screen shows (main thread): true once it is in the outbox, so the box can
         * be cleared; false when it is blank, or the walk isn't talking to `to` (yet) (the text stays in the box).
         */
        fun send(to: Selection, text: String): Boolean = typed?.invoke(to, text) ?: false
    }
}
