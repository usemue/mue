package com.usemue.phone.walk

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.text.TextUtils
import android.text.method.LinkMovementMethod
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Space
import android.widget.TextView
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.core.view.doOnPreDraw
import androidx.core.widget.doAfterTextChanged
import com.usemue.phone.walk.core.ChatMessage
import com.usemue.phone.walk.core.ChatRow
import com.usemue.phone.walk.core.ClusterPos
import com.usemue.phone.walk.core.Ask
import com.usemue.phone.walk.core.Delivery
import com.usemue.phone.walk.core.History
import com.usemue.phone.walk.core.Key
import com.usemue.phone.walk.core.Mue
import com.usemue.phone.walk.core.MueError
import com.usemue.phone.walk.core.MueUnreachable
import com.usemue.phone.walk.core.NeedsMeItem
import com.usemue.phone.walk.core.PairStep
import com.usemue.phone.walk.core.Phase
import com.usemue.phone.walk.core.Preview
import com.usemue.phone.walk.core.Project
import com.usemue.phone.walk.core.Selection
import com.usemue.phone.walk.core.ThreadRef
import com.usemue.phone.walk.core.ago
import com.usemue.phone.walk.core.askKind
import com.usemue.phone.walk.core.askTitle
import com.usemue.phone.walk.core.chatLayout
import com.usemue.phone.walk.core.chatList
import com.usemue.phone.walk.core.choose
import com.usemue.phone.walk.core.discardedSay
import com.usemue.phone.walk.core.leadKey
import com.usemue.phone.walk.core.leadProjects
import com.usemue.phone.walk.core.needsMeList
import com.usemue.phone.walk.core.pairStep
import com.usemue.phone.walk.core.sameLead
import com.usemue.phone.walk.core.statusLine
import com.usemue.phone.walk.core.takeDiscarded
import java.net.URI
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlin.concurrent.thread

/**
 * The app, drawn like a messenger, in three screens:
 * - **Chats**: every lead on every usable paired server, the one talked to last on top (with what the walk is doing
 *   while it talks to it). Tapping one opens its chat, and starts the walk or moves it to that lead.
 * - **Chat**: the conversation with the lead the walk talks to. A header (back, the lead, what the walk is doing,
 *   the read-aloud switch, re-read, end the walk), the chat as bubbles, and a composer: type a reply, or the mic for a
 *   spoken one, which turns it into the recording bar (cancel, listening, send).
 * - **Servers & pairing**: the paired servers, and pairing a new one (paste a URL and a cli-login ticket, or open a
 *   `muewalk://pair?server=…&ticket=…` QR code with the camera). It opens by itself when nothing usable is paired.
 * - **Thread** (`ThreadScreen`): a Mue thread, opened from Needs me (under the leads on Chats) or a thread link in a
 *   chat; touch only, never read aloud.
 * Back goes from a chat to Chats (the walk goes on), from pairing to Chats, and from a thread to the thread under it,
 * then to where it was opened from.
 */
class MainActivity : Activity() {
    private enum class Screen { CHATS, CHAT, SERVERS, THREAD }

    private lateinit var app: WalkApp
    private lateinit var look: Look
    private var screen = Screen.CHATS
    /** The walk was running at the last render: when it stops, an open chat goes back to Chats. */
    private var wasRunning = false
    /** A lead was tapped and the walk is starting: its chat is open before the service runs. */
    private var starting = false
    private var top = 0
    private var bottom = 0
    private var ime = 0

    // ---- Chats ----
    private lateinit var chatsScreen: LinearLayout
    private lateinit var chatsHeader: LinearLayout
    private lateinit var chips: HorizontalScrollView
    private lateinit var chipRow: LinearLayout
    private lateinit var chatRows: LinearLayout
    /** The server the list is narrowed to (a pairing ID), or null for all. */
    private var filter: String? = null
    /** Each server's leads, once read (by pairing ID), or why they couldn't be. */
    private val leads = mutableMapOf<String, Result<List<Project>>>()
    private val loading = mutableSetOf<String>()
    /** Each server's asks waiting on the member (Needs me, under the leads), once read (by pairing ID), or why not. */
    private val needs = mutableMapOf<String, Result<List<Ask>>>()
    private val needsLoading = mutableSetOf<String>()
    /** Each server's live previews the member may open, once read (by pairing ID), or why not. */
    private val previews = mutableMapOf<String, Result<List<Preview>>>()
    private val previewsLoading = mutableSetOf<String>()

    // ---- Thread ----
    private lateinit var threadScreen: ThreadScreen
    /** Where the Thread screen was opened from: Back from its last thread goes there. */
    private var threadReturn = Screen.CHATS

    // ---- Chat ----
    private lateinit var chatScreen: LinearLayout
    private lateinit var chatHeader: LinearLayout
    private lateinit var headerAvatar: FrameLayout
    private lateinit var headerTitle: TextView
    private lateinit var headerStatus: TextView
    private lateinit var rereadButton: ImageButton
    /** Read aloud on (a blue speaker) or off (a red one, struck through): the phone's switch, for every lead. */
    private lateinit var readAloudButton: ImageButton
    /** Under the header while a message is read aloud: Skip, in one tap. */
    private lateinit var readingStrip: LinearLayout
    private lateinit var transcript: ScrollView
    private lateinit var chatColumn: LinearLayout
    /** Above the chat: earlier messages loading, left to load, or the conversation's start. */
    private lateinit var earlierNote: TextView
    private lateinit var bubbles: LinearLayout
    /** Over the chat, scrolled up: back to the latest message. */
    private lateinit var jump: ImageButton
    private lateinit var composer: LinearLayout
    /** Above the composer: a typed reply the server refused, until dismissed. */
    private lateinit var noteBar: LinearLayout
    private lateinit var noteText: TextView
    private var dismissedNote: String? = null
    private lateinit var typingRow: LinearLayout
    /** A reply to type, when speaking aloud won't do; sent silently. Kept while a spoken reply is recorded. */
    private lateinit var replyBox: EditText
    /** The lead (its `leadKey`) whose draft `replyBox` holds, and the drafts left in the other leads' chats. */
    private var draftLead: Pair<String, String>? = null
    private val drafts = HashMap<Pair<String, String>, String>()
    /** Send when there is text, else the mic (a spoken reply). */
    private lateinit var action: ImageButton
    private lateinit var listeningRow: LinearLayout
    /** The conversation, current message, reading and history last drawn: drawn again only when they change. */
    private var drawn: List<ChatMessage>? = null
    private var drawnCurrent: String? = null
    private var drawnReading = false
    private var drawnHistory: History? = null
    private var drawnServers: List<Pair<String, String>>? = null
    /** Each message's row, by message ID; its tag is what it was drawn from (`RowKey`). */
    private val rowViews = HashMap<String, View>()

    // ---- Servers & pairing ----
    private lateinit var serversScreen: LinearLayout
    private lateinit var serversHeader: LinearLayout
    private lateinit var serversBack: View
    private lateinit var serversBody: LinearLayout
    private lateinit var list: LinearLayout
    private lateinit var url: EditText
    private lateinit var ticket: EditText
    private lateinit var name: EditText
    private lateinit var pairButton: TextView

    private val refresh: () -> Unit = { runOnUiThread { render() } }
    private val back = OnBackInvokedCallback { goBack() }
    private var backHeld = false

    /**
     * What a message's row was drawn from: its layout, whether it is being read aloud now, the lead it is with, and the
     * paired servers (pairing ID and URL) its thread links open on.
     */
    private data class RowKey(val row: ChatRow, val reading: Boolean, val lead: Selection?, val servers: List<Pair<String, String>>)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = application as WalkApp
        look = Look(this)
        savedInstanceState?.let { s ->
            s.getString("screen")?.let { n -> Screen.entries.firstOrNull { it.name == n } }?.let { screen = it }
            filter = s.getString("filter")
            s.getString("threadReturn")?.let { n -> Screen.entries.firstOrNull { it.name == n } }?.let { threadReturn = it }
        }
        buildChats()
        buildChat()
        buildServers()
        threadScreen = ThreadScreen(this, look, app, leave = { open(threadReturn) }, changed = { needs.clear() })
        savedInstanceState?.getStringArrayList("threads")?.let { threadScreen.restore(it) }
        val root = FrameLayout(this).apply {
            setBackgroundColor(look.canvas)
            addView(chatsScreen, FrameLayout.LayoutParams(MATCH, MATCH))
            addView(chatScreen, FrameLayout.LayoutParams(MATCH, MATCH))
            addView(serversScreen, FrameLayout.LayoutParams(MATCH, MATCH))
            addView(threadScreen.view, FrameLayout.LayoutParams(MATCH, MATCH))
        }
        // Edge to edge: the headers run under the status bar, and the composer under the navigation bar (or above the
        // keyboard), each in its own colour.
        root.setOnApplyWindowInsetsListener { v, insets ->
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            top = bars.top
            bottom = bars.bottom
            ime = insets.getInsets(WindowInsets.Type.ime()).bottom
            v.setPadding(bars.left, 0, bars.right, 0)
            applyInsets()
            WindowInsets.CONSUMED
        }
        setContentView(root)
        // From Android 15 the app is edge to edge anyway (targetSdk 35+); before, it asks for it.
        if (Build.VERSION.SDK_INT < 35) {
            @Suppress("DEPRECATION")
            window.setDecorFitsSystemWindows(false)
            @Suppress("DEPRECATION")
            window.statusBarColor = Color.TRANSPARENT
            @Suppress("DEPRECATION")
            window.navigationBarColor = Color.TRANSPARENT
            @Suppress("DEPRECATION")
            window.isStatusBarContrastEnforced = false
        }
        window.isNavigationBarContrastEnforced = false
        val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        window.insetsController?.setSystemBarsAppearance(if (look.dark) 0 else light, light)
        fill(intent)
        askPermissions()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("screen", screen.name)
        outState.putString("filter", filter)
        outState.putString("threadReturn", threadReturn.name)
        outState.putStringArrayList("threads", threadScreen.saved())
    }

    private fun applyInsets() {
        chatsHeader.setPadding(0, top, 0, 0)
        chatRows.setPadding(0, 0, 0, bottom + look.dp(8))
        chatHeader.setPadding(0, top, 0, 0)
        composer.setPadding(0, 0, 0, maxOf(bottom, ime))
        serversHeader.setPadding(0, top, 0, 0)
        serversBody.setPadding(look.dp(16), look.dp(8), look.dp(16), look.dp(24) + maxOf(bottom, ime))
        threadScreen.insets(top, bottom, ime)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        fill(intent)
        render()
    }

    override fun onResume() {
        super.onResume()
        app.pairings.listeners += refresh
        WalkService.watchers += refresh
        leads.clear() // read again: leads change between walks
        needs.clear()
        previews.clear()
        render()
        if (screen == Screen.THREAD) threadScreen.show()
        // Queued replies dropped while the app was closed (a pairing gone, an older state file): said once.
        app.store.takeDiscarded().takeIf { it > 0 }?.let { message(discardedSay(it)) }
    }

    override fun onPause() {
        app.pairings.listeners -= refresh
        WalkService.watchers -= refresh
        super.onPause()
    }

    /** A pairing QR code opened from the camera: fill the form, and let the member check it before pairing (see `pairStep`). */
    private fun fill(intent: Intent?) {
        val uri: Uri = intent?.data ?: return
        if (uri.scheme != "muewalk" || uri.host != "pair") return
        uri.getQueryParameter("server")?.let { url.setText(it) }
        uri.getQueryParameter("ticket")?.let { ticket.setText(it) }
        uri.getQueryParameter("name")?.let { name.setText(it) }
        screen = Screen.SERVERS
        setIntent(Intent(this, MainActivity::class.java))
    }

    /** The paired servers that can be talked to now: not signed out. */
    private fun usable() = app.pairings.list().filter { !it.unpaired }

    private fun last(): Selection? = synchronized(app.store.state) { app.store.state.last }

    /** The walk's live talk is with the lead shown (not still the one switched away from): only then do the controls act. */
    private fun bound() = sameLead(WalkService.talkingTo, last())

    // ---- navigation -----------------------------------------------------------------------------------

    private fun render() {
        val running = WalkService.running
        val usable = usable()
        if (running) starting = false
        // The walk stopped (from the notification, say): its chat closes.
        if (screen == Screen.CHAT && !running && (wasRunning || !starting)) screen = Screen.CHATS
        wasRunning = running
        // A thread screen with nothing left to show (only an ask was open when the app was made again): back to Chats.
        if (screen == Screen.THREAD && threadScreen.isEmpty) screen = Screen.CHATS
        if (screen == Screen.CHATS && usable.isEmpty()) screen = Screen.SERVERS
        chatsScreen.visibility = if (screen == Screen.CHATS) View.VISIBLE else View.GONE
        chatScreen.visibility = if (screen == Screen.CHAT) View.VISIBLE else View.GONE
        serversScreen.visibility = if (screen == Screen.SERVERS) View.VISIBLE else View.GONE
        threadScreen.view.visibility = if (screen == Screen.THREAD) View.VISIBLE else View.GONE
        when (screen) {
            Screen.CHATS -> renderChats(usable)
            Screen.CHAT -> renderChat()
            Screen.SERVERS -> renderServers(usable)
            Screen.THREAD -> Unit // it draws itself as its reads come back
        }
        syncBack(usable)
    }

    private fun open(s: Screen) {
        // A chat opens on its latest message; back from a thread opened in it, it is where it was.
        if (s == Screen.CHAT && screen != Screen.CHAT && screen != Screen.THREAD) drawn = null
        if (s != Screen.CHAT) hideKeyboard()
        if (s != Screen.THREAD) threadScreen.clear()
        screen = s
        render()
    }

    /** Open a thread (or an ask with no thread) in the app: over the thread shown, or as a new screen remembering where from. */
    private fun openThread(t: Target) {
        hideKeyboard()
        if (screen != Screen.THREAD) {
            threadScreen.clear()
            threadReturn = screen
            screen = Screen.THREAD
        }
        threadScreen.open(t)
        render()
    }

    private fun hideKeyboard() {
        currentFocus?.let { v ->
            getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(v.windowToken, 0)
            v.clearFocus()
        }
    }

    private fun canGoBack(usable: List<Pairing> = usable()) =
        screen == Screen.CHAT || screen == Screen.THREAD || (screen == Screen.SERVERS && usable.isNotEmpty())

    private fun goBack() = if (screen == Screen.THREAD) threadScreen.pop() else open(Screen.CHATS)

    /** Back is the app's while there is somewhere to go back to; on Chats it is the system's (it leaves the app). */
    private fun syncBack(usable: List<Pairing>) {
        if (Build.VERSION.SDK_INT < 33) return
        val want = canGoBack(usable)
        if (want == backHeld) return
        if (want) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, back)
        else onBackInvokedDispatcher.unregisterOnBackInvokedCallback(back)
        backHeld = want
    }

    /** Android 12 (API 31, 32): the back callback above needs API 33. */
    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (canGoBack()) goBack() else super.onBackPressed()
    }

    // ---- Chats ----------------------------------------------------------------------------------------

    private fun buildChats() {
        chatsHeader = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(look.bar) }
        chatsHeader.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(look.dp(16), 0, look.dp(12), 0)
            addView(look.text(24f, bold = true).apply { text = "Chats" }, LinearLayout.LayoutParams(0, WRAP, 1f))
            addView(look.icon(R.drawable.ic_settings, look.ink, "Servers and pairing", fill = look.field) { open(Screen.SERVERS) }, square(36))
        }, LinearLayout.LayoutParams(MATCH, look.dp(56)))
        chipRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(look.dp(16), look.dp(2), look.dp(16), look.dp(8)) }
        chips = HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; addView(chipRow) }
        chatsHeader.addView(chips)
        chatRows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        chatsScreen = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(chatsHeader)
            addView(ScrollView(this@MainActivity).apply { clipToPadding = false; addView(chatRows) }, LinearLayout.LayoutParams(MATCH, 0, 1f))
        }
    }

    /** Every lead of every usable server (the chips narrow it to one), read in parallel; tapping one opens its chat. */
    private fun renderChats(usable: List<Pairing>) {
        val several = usable.size > 1
        if (filter != null && usable.none { it.id == filter }) filter = null
        chips.visibility = if (several) View.VISIBLE else View.GONE
        chipRow.removeAllViews()
        if (several) {
            fun chip(label: String, id: String?) = chipRow.addView(look.text(14f, if (filter == id) look.onAccent else look.ink, bold = filter == id).apply {
                text = label
                setPadding(look.dp(14), look.dp(7), look.dp(14), look.dp(7))
                background = look.pressable(look.round(if (filter == id) look.accent else look.field, 18))
                setOnClickListener { filter = id; render() }
            }, LinearLayout.LayoutParams(WRAP, WRAP).apply { rightMargin = look.dp(8) })
            chip("All", null)
            for (p in usable) chip(p.name, p.id)
        }

        chatRows.removeAllViews()
        for (p in usable) if (leads[p.id] == null) load(p)
        val read = leads.filterValues { it.isSuccess }.mapValues { it.value.getOrThrow() }
        val last = last()
        val running = WalkService.running
        for (s in chatList(usable.map { it.id }, read, last)) {
            if (filter != null && s.pairing != filter) continue
            val server = usable.first { it.id == s.pairing }
            val isLast = sameLead(last, s)
            chatRows.addView(leadRow(s, server, isLast, active = running && isLast, several = several))
        }
        // The servers still being read, or that couldn't be: a note each (a tap tries again).
        for (p in usable) {
            if (filter != null && p.id != filter) continue
            val r = leads[p.id]
            val where = if (several) " on ${p.name}" else ""
            when {
                r == null -> note("Reading the leads$where…")
                r.isFailure -> note("Couldn't read the leads$where. ${why(r.exceptionOrNull()!!)}\nTap to try again.") {
                    leads.remove(p.id)
                    render()
                }
                r.getOrThrow().isEmpty() -> note("No project$where has a lead you can talk to.")
            }
        }
        renderPreviews(usable, several)
        renderNeedsMe(usable, several)
        chatRows.addView(look.text(12f, look.muted).apply {
            text = "On the walk, with the screen off: play/pause to reply, play/pause again to send (next cancels). " +
                "Next skips the message being read; previous reads it again. A chime comes before each new message."
            setPadding(look.dp(16), look.dp(20), look.dp(16), look.dp(8))
        })
    }

    /**
     * Live previews, under the leads while there are any: agents' running apps, on every usable server (the chips narrow
     * it to one). Tapping one opens Mue's link to it in the phone's browser. A server that can't be reached is said by
     * the other sections.
     */
    private fun renderPreviews(usable: List<Pairing>, several: Boolean) {
        val shown = usable.filter { filter == null || it.id == filter }
        for (p in usable) if (previews[p.id] == null) loadPreviews(p)
        val rows = shown.flatMap { p -> previews[p.id]?.getOrNull().orEmpty().map { p to it } }
        val refused = shown.filter { previews[it.id]?.exceptionOrNull() is MueError }
        if (rows.isEmpty() && refused.isEmpty()) return
        heading("Previews", rows.size)
        for ((server, p) in rows) chatRows.addView(previewRow(p, server.name.takeIf { several }))
        for (p in refused) note("Couldn't read the previews${if (several) " on ${p.name}" else ""}. ${why(previews[p.id]!!.exceptionOrNull()!!)}\nTap to try again.") {
            previews.remove(p.id)
            render()
        }
    }

    /** A live preview: its name, and under it where it is, whose it is and how long it stays. */
    private fun previewRow(p: Preview, server: String?): View = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(look.dp(16), look.dp(10), look.dp(16), look.dp(10))
        background = look.touch()
        addView(LinearLayout(this@MainActivity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(look.text(15f, bold = true).apply { text = p.name; single() }, LinearLayout.LayoutParams(0, WRAP, 1f))
            addView(look.text(14f, look.accent, bold = true).apply { text = "Open" }, LinearLayout.LayoutParams(WRAP, WRAP).apply { leftMargin = look.dp(8) })
        })
        // How long until it ends: `ago`, seen from then.
        val left = runCatching { ago(Instant.now().toString(), Instant.parse(p.idleExpiresAt)) }.getOrNull()
        addView(look.text(13f, look.muted).apply {
            text = listOfNotNull(server, "@${p.agent}", left?.let { "ends in $it if unused" }).joinToString(" · ")
            single()
            setPadding(0, look.dp(2), 0, 0)
        })
        setOnClickListener {
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(p.url))) }.onFailure { message("No browser to open it with.") }
        }
    }

    /** Read a server's previews off the main thread, then show them. */
    private fun loadPreviews(p: Pairing) {
        if (!previewsLoading.add(p.id)) return
        app.call(p.id, { it.mue.previews() }) { r ->
            previewsLoading.remove(p.id)
            previews[p.id] = r
            render()
        }
    }

    /**
     * Needs me, under the leads: the asks waiting on the member on every usable server (the chips narrow it to one),
     * newest first, read in parallel. Tapping one opens its thread, or the ask alone when it has none (a configuration
     * draft to approve). Shown only: never read aloud.
     */
    private fun renderNeedsMe(usable: List<Pairing>, several: Boolean) {
        val shown = usable.filter { filter == null || it.id == filter }
        for (p in usable) if (needs[p.id] == null) loadNeeds(p)
        val read = needs.filterValues { it.isSuccess }.mapValues { it.value.getOrThrow() }
        val items = needsMeList(shown.map { it.id to it.name }, read)
        heading("Needs me", items.size)
        val now = Instant.now()
        for (i in items) chatRows.addView(needsRow(i, several, now))
        for (p in shown) {
            val r = needs[p.id]
            val where = if (several) " on ${p.name}" else ""
            when {
                r == null -> note("Reading what needs you$where…")
                r.isFailure -> note("Couldn't read Needs me$where. ${why(r.exceptionOrNull()!!)}\nTap to try again.") {
                    needs.remove(p.id)
                    render()
                }
            }
        }
        if (items.isEmpty() && shown.all { needs[it.id]?.isSuccess == true }) note("Nothing needs you right now.")
    }

    /** An ask in Needs me: its kind, its title, how long ago, and where (the server when several are paired, the channel). */
    private fun needsRow(i: NeedsMeItem, several: Boolean, now: Instant): View = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(look.dp(16), look.dp(10), look.dp(16), look.dp(10))
        background = look.touch()
        addView(LinearLayout(this@MainActivity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(look.badge(askKind(i.ask.pattern), look.kindColor(i.ask.pattern)))
            addView(look.text(15f, bold = true).apply { text = askTitle(i.ask); single() }, LinearLayout.LayoutParams(0, WRAP, 1f).apply { leftMargin = look.dp(8) })
            addView(look.text(12f, look.muted).apply { text = ago(i.ask.createdAt, now) }, LinearLayout.LayoutParams(WRAP, WRAP).apply { leftMargin = look.dp(8) })
        })
        addView(look.text(13f, look.muted).apply {
            text = listOfNotNull(i.server.takeIf { several }, i.ask.channelPath ?: if (i.ask.draft != null) "Configuration" else null).joinToString(" · ")
            single()
            setPadding(0, look.dp(2), 0, 0)
        })
        val thread = i.ask.thread
        setOnClickListener { openThread(if (thread != null) Target.OfThread(ThreadRef(i.pairing, thread)) else Target.OfAsk(i.pairing, i.ask)) }
    }

    /** Read a server's Needs me off the main thread, then show it (each server in its own thread: all at once). */
    private fun loadNeeds(p: Pairing) {
        if (!needsLoading.add(p.id)) return
        app.call(p.id, { it.mue.needsMe() }) { r ->
            needsLoading.remove(p.id)
            needs[p.id] = r
            render()
        }
    }

    /** A section's title in the list, with how many rows it has. */
    private fun heading(title: String, count: Int) = chatRows.addView(LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(look.dp(16), look.dp(20), look.dp(16), look.dp(4))
        addView(look.text(17f, bold = true).apply { text = title })
        if (count > 0) addView(look.text(13f, look.muted).apply { text = "  $count" })
    })

    private fun note(text: String, onClick: (() -> Unit)? = null) = chatRows.addView(look.text(13f, look.muted).apply {
        this.text = text
        setPadding(look.dp(16), look.dp(12), look.dp(16), look.dp(12))
        if (onClick != null) {
            background = look.touch()
            setOnClickListener { onClick() }
        }
    })

    /** A lead in the list: its avatar (with the phase dot while the walk talks to it), its title, and under it what the walk is doing, or where it is. */
    private fun leadRow(s: Selection, server: Pairing, isLast: Boolean, active: Boolean, several: Boolean): View {
        // The walk's state is this lead's only once its talk is with it: until then (switching to it), connecting.
        val live = active && sameLead(WalkService.talkingTo, s)
        val color = if (live) look.phase(WalkService.phase, WalkService.trouble != null) else look.phase(Phase.CONNECTING, false)
        val subtitle = when {
            active -> if (live) statusLine(WalkService.phase, WalkService.status) else statusLine(Phase.CONNECTING, "")
            isLast -> "Last chat" + if (several) " · ${server.name}" else ""
            several -> server.name
            else -> s.project.slug
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = look.dp(68)
            setPadding(look.dp(16), look.dp(8), look.dp(16), look.dp(8))
            background = look.touch()
            addView(look.avatar(s.project.title, s.project.slug, 48, dot = if (active) color else null), LinearLayout.LayoutParams(look.dp(48), look.dp(48)))
            addView(LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.VERTICAL
                addView(look.text(16f, bold = true).apply { text = s.project.title; single() })
                addView(look.text(13f, if (active) color else look.muted).apply { text = subtitle; single() })
            }, LinearLayout.LayoutParams(0, WRAP, 1f).apply { leftMargin = look.dp(12) })
            // The walk already talks to it: its chat opens as it is, nothing reconnects.
            setOnClickListener { if (active) open(Screen.CHAT) else connect(s) }
        }
    }

    /** Read a server's leads off the main thread, then show them (each server in its own thread: all at once). */
    private fun load(p: Pairing) {
        if (!loading.add(p.id)) return
        app.call(p.id, { leadProjects(it.mue.projects(), it.me()) }) { r ->
            loading.remove(p.id)
            leads[p.id] = r
            render()
        }
    }

    /** Talk to this lead: remembered for the next walk, then the walk starts (or switches to it) and its chat opens. */
    private fun connect(s: Selection) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            askPermissions()
            return
        }
        app.store.choose(s)
        starting = true
        WalkService.connect(this)
        open(Screen.CHAT)
    }

    // ---- Chat -----------------------------------------------------------------------------------------

    private fun buildChat() {
        headerAvatar = FrameLayout(this).apply { clipChildren = false }
        headerTitle = look.text(16f, bold = true).apply { single() }
        headerStatus = look.text(12f, look.muted).apply { single() }
        rereadButton = look.icon(R.drawable.ic_replay, look.accent, "Read the last message again") { press(Key.PREV) }
        readAloudButton = look.icon(R.drawable.ic_read_aloud_on, look.accent, "Read aloud on") {
            app.readAloud.toggle()
            renderReadAloud()
        }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(look.dp(4), 0, look.dp(4), 0)
            addView(look.icon(R.drawable.ic_back, look.accent, "Back to chats") { goBack() }, square(40))
            addView(headerAvatar, LinearLayout.LayoutParams(look.dp(36), look.dp(36)).apply { leftMargin = look.dp(2) })
            addView(LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.VERTICAL
                addView(headerTitle)
                addView(headerStatus)
            }, LinearLayout.LayoutParams(0, WRAP, 1f).apply { leftMargin = look.dp(10) })
            addView(readAloudButton, square(40))
            addView(rereadButton, square(40))
            addView(look.icon(R.drawable.ic_end, look.accent, "End the walk") {
                WalkService.stop(this@MainActivity)
                starting = false
                open(Screen.CHATS)
            }, square(40))
        }
        chatHeader = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(look.bar)
            addView(row, LinearLayout.LayoutParams(MATCH, look.dp(52)))
            addView(look.line(), LinearLayout.LayoutParams(MATCH, 1))
        }

        readingStrip = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(look.accentWash)
            setPadding(look.dp(16), look.dp(4), look.dp(12), look.dp(4))
            addView(look.text(13f, look.accent).apply { text = "Reading aloud…" }, LinearLayout.LayoutParams(0, WRAP, 1f))
            addView(look.text(13f, look.onAccent, bold = true).apply {
                text = "Skip"
                setPadding(look.dp(14), look.dp(4), look.dp(14), look.dp(4))
                background = look.pressable(look.round(look.accent, 14))
                setOnClickListener { press(Key.NEXT) }
            })
        }

        earlierNote = look.text(12f, look.muted).apply {
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(0, look.dp(12), 0, look.dp(4))
            setOnClickListener { if (bound() && (WalkService.history == History.FAILED || WalkService.history == History.MORE)) WalkService.earlier(this@MainActivity) }
        }
        bubbles = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, 0, 0, look.dp(10)) }
        // A short chat sits at the bottom, over the composer, as in a messenger.
        chatColumn = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.BOTTOM; addView(earlierNote); addView(bubbles) }
        transcript = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            isFillViewport = true
            addView(chatColumn)
            setOnScrollChangeListener { _, _, _, _, _ ->
                earlierAtTop()
                updateJump()
            }
            // Shorter (the keyboard opened): the bottom of what was in view stays in view.
            addOnLayoutChangeListener { _, _, top, _, bottom, _, oldTop, _, oldBottom ->
                val shrunk = (oldBottom - oldTop) - (bottom - top)
                if (shrunk > 0 && oldBottom > oldTop) post { scrollBy(0, shrunk) }
            }
        }
        jump = look.icon(R.drawable.ic_down, look.accent, "Jump to the latest message", fill = look.bar) {
            transcript.smoothScrollTo(0, chatColumn.height)
        }.apply {
            elevation = look.dpf(4f)
            visibility = View.GONE
        }
        val chatArea = FrameLayout(this).apply {
            addView(transcript, FrameLayout.LayoutParams(MATCH, MATCH))
            addView(jump, FrameLayout.LayoutParams(look.dp(40), look.dp(40), Gravity.BOTTOM or Gravity.END).apply { setMargins(0, 0, look.dp(16), look.dp(12)) })
        }

        noteText = look.text(13f, look.danger).apply {
            maxLines = 3
            ellipsize = TextUtils.TruncateAt.END
            setTextIsSelectable(true)
        }
        noteBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(look.dp(16), look.dp(6), look.dp(4), look.dp(2))
            addView(noteText, LinearLayout.LayoutParams(0, WRAP, 1f))
            addView(look.icon(R.drawable.ic_close, look.muted, "Dismiss") {
                dismissedNote = WalkService.note
                renderChat()
            }, square(36))
        }
        replyBox = EditText(this).apply {
            hint = "Message"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            minLines = 1
            maxLines = 4
            textSize = 15f
            setTextColor(look.ink)
            setHintTextColor(look.muted)
            minHeight = look.dp(40)
            gravity = Gravity.CENTER_VERTICAL
            isVerticalScrollBarEnabled = true
            background = look.round(look.field, 22)
            setPadding(look.dp(14), look.dp(8), look.dp(14), look.dp(8))
            textCursorDrawable = cursor()
            doAfterTextChanged { renderAction() }
        }
        action = look.icon(R.drawable.ic_mic, look.onAccent, "Speak a reply", fill = look.accent) {
            val lead = last()
            if (replyBox.text.isNullOrBlank()) press(Key.TAP)
            else if (lead != null && WalkService.send(lead, replyBox.text.toString())) replyBox.setText("")
        }
        typingRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.BOTTOM
            addView(replyBox, LinearLayout.LayoutParams(0, WRAP, 1f))
            addView(action, square(40).apply { leftMargin = look.dp(8) })
        }
        val pill = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            background = look.round(look.danger, 22)
            setPadding(look.dp(16), 0, look.dp(16), 0)
            addView(look.text(15f, look.onAccent, bold = true).apply { text = "●  Listening…"; includeFontPadding = false })
            addView(look.text(11f, look.onAccent).apply { text = "Listening · tap send or play/pause"; alpha = 0.85f; single() })
        }
        listeningRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(look.icon(R.drawable.ic_close, look.ink, "Cancel the reply", fill = look.field) { press(Key.NEXT) }, square(40))
            addView(pill, LinearLayout.LayoutParams(0, look.dp(44), 1f).apply { leftMargin = look.dp(8); rightMargin = look.dp(8) })
            addView(look.icon(R.drawable.ic_send, look.onAccent, "Send the reply", fill = look.accent) { press(Key.TAP) }, square(40))
        }
        composer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(look.bar)
            addView(look.line(), LinearLayout.LayoutParams(MATCH, 1))
            addView(noteBar)
            addView(FrameLayout(this@MainActivity).apply {
                setPadding(look.dp(12), look.dp(8), look.dp(12), look.dp(8))
                addView(typingRow, FrameLayout.LayoutParams(MATCH, WRAP))
                addView(listeningRow, FrameLayout.LayoutParams(MATCH, WRAP, Gravity.CENTER_VERTICAL))
            })
        }
        chatScreen = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(chatHeader)
            addView(readingStrip)
            addView(chatArea, LinearLayout.LayoutParams(MATCH, 0, 1f))
            addView(composer)
        }
    }

    /** The header (the lead, what the walk is doing), the reading strip, the composer for the phase, then the chat. */
    private fun renderChat() {
        val lead = last()
        // Until the walk's talk is with this lead (it is starting, or still switching from another), it is connecting:
        // nothing of the other lead's shows, and nothing here acts on it.
        val bound = sameLead(WalkService.talkingTo, lead)
        val phase = if (bound) WalkService.phase else Phase.CONNECTING
        val trouble = bound && WalkService.trouble != null
        val color = look.phase(phase, trouble)
        keepDraft(lead)
        headerTitle.text = lead?.project?.title.orEmpty()
        headerStatus.text = if (bound) statusLine(phase, WalkService.status) else statusLine(Phase.CONNECTING, "")
        headerStatus.setTextColor(if (phase == Phase.LISTENING || phase == Phase.READING || trouble) color else look.muted)
        headerAvatar.removeAllViews()
        if (lead != null) headerAvatar.addView(look.avatar(lead.project.title, lead.project.slug, 36, dot = color, ring = look.bar))
        rereadButton.visibility = if (bound && WalkService.current != null) View.VISIBLE else View.GONE
        renderReadAloud()
        readingStrip.visibility = if (phase == Phase.READING) View.VISIBLE else View.GONE

        // Listening: the recording bar over the text box, which keeps what was typed.
        val listening = phase == Phase.LISTENING
        if (listening && replyBox.hasFocus()) hideKeyboard()
        typingRow.visibility = if (listening) View.INVISIBLE else View.VISIBLE
        listeningRow.visibility = if (listening) View.VISIBLE else View.GONE
        val note = WalkService.note.takeIf { bound }
        if (note == null) dismissedNote = null
        noteText.text = note.orEmpty()
        noteBar.visibility = if (note == null || note == dismissedNote) View.GONE else View.VISIBLE
        renderAction()
        renderTranscript(bound, lead)
    }

    /** The read-aloud switch as it is: a blue speaker when on, a red one struck through when off. */
    private fun renderReadAloud() {
        val on = app.readAloud.on
        readAloudButton.setImageResource(if (on) R.drawable.ic_read_aloud_on else R.drawable.ic_read_aloud_off)
        readAloudButton.imageTintList = ColorStateList.valueOf(if (on) look.accent else look.danger)
        readAloudButton.contentDescription = if (on) "Read aloud on" else "Read aloud off"
    }

    /** Each lead's chat keeps its own draft: the box's text is put away when another lead's chat shows, and comes back with it. */
    private fun keepDraft(lead: Selection?) {
        val key = lead?.leadKey()
        if (key == draftLead) return
        draftLead?.let { old -> replyBox.text?.toString().orEmpty().let { if (it.isEmpty()) drafts.remove(old) else drafts[old] = it } }
        draftLead = key
        replyBox.setText(key?.let { drafts.remove(it) }.orEmpty())
    }

    /** The composer's round button: send with text in the box, else the mic; dimmed and inert until the walk talks to the lead shown. */
    private fun renderAction() {
        val typed = !replyBox.text.isNullOrBlank()
        action.setImageResource(if (typed) R.drawable.ic_send else R.drawable.ic_mic)
        action.contentDescription = if (typed) "Send" else "Speak a reply"
        val bound = bound()
        action.isEnabled = bound
        action.alpha = if (bound) 1f else 0.4f
    }

    /**
     * The conversation as a messenger shows it (see `chatLayout`). It follows the newest message when it was already
     * at the bottom, or when a reply of mine was just added; otherwise the message at the top of the view stays where
     * it is, also when earlier messages are added above it. Only the rows that changed are drawn again: a new message
     * can change the corners of the one before it, whose layout then changed too.
     */
    private fun renderTranscript(bound: Boolean, lead: Selection?) {
        val chat = if (bound) WalkService.conversation else emptyList()
        val currentId = WalkService.current?.id.takeIf { bound }
        val reading = bound && WalkService.phase == Phase.READING
        val history = if (bound) WalkService.history else History.UNREAD
        val servers = usable().map { it.id to it.url }
        val same = chat === drawn && currentId == drawnCurrent && reading == drawnReading && servers == drawnServers
        if (same && history == drawnHistory) return
        earlierNote.text = when (history) {
            History.UNREAD -> if (chat.isEmpty()) "Reading the conversation…" else ""
            History.MORE -> "Scroll up for earlier messages"
            History.LOADING -> "Loading earlier messages…"
            History.FAILED -> "Couldn't load earlier messages. Tap to try again."
            History.START -> if (chat.isEmpty()) "No messages yet." else "Start of the conversation"
        }
        earlierNote.visibility = if (earlierNote.text.isEmpty()) View.GONE else View.VISIBLE
        drawnHistory = history
        if (same) {
            transcript.post { earlierAtTop() } // a load that found only digests: still at the top
            return
        }
        val atBottom = drawn.isNullOrEmpty() || chatColumn.height - (transcript.height + transcript.scrollY) <= look.dp(48)
        val mineAdded = chat.lastOrNull()?.takeIf { it.mine }?.let { last -> drawn?.none { it.id == last.id } } == true
        // The row at the top of the view, and how far below the view's top it is.
        val anchor = (0 until bubbles.childCount).map(bubbles::getChildAt).firstOrNull { bubbles.top + it.bottom > transcript.scrollY }
        val anchorAt = anchor?.let { bubbles.top + it.top - transcript.scrollY } ?: 0
        val rows = chatLayout(chat, lead?.project?.lead, ZoneId.systemDefault(), LocalDate.now())
        val want = rows.map { r ->
            val key = RowKey(r, reading && r.message.id == currentId, lead, servers)
            rowViews[r.message.id]?.takeIf { it.tag == key } ?: messageRow(r, key).also { it.tag = key; rowViews[r.message.id] = it }
        }
        val keep = want.toHashSet()
        rowViews.values.retainAll(keep)
        for (i in bubbles.childCount - 1 downTo 0) if (bubbles.getChildAt(i) !in keep) bubbles.removeViewAt(i)
        want.forEachIndexed { i, v ->
            if (bubbles.getChildAt(i) !== v) {
                (v.parent as? ViewGroup)?.removeView(v)
                bubbles.addView(v, i)
            }
        }
        drawn = chat
        drawnCurrent = currentId
        drawnReading = reading
        drawnServers = servers
        // Once laid out (a chat just opened has no size before): to the bottom, or the top row back in its place.
        transcript.doOnPreDraw {
            if (atBottom || mineAdded) transcript.scrollTo(0, chatColumn.height)
            else if (anchor != null && anchor.parent === bubbles) transcript.scrollTo(0, bubbles.top + anchor.top - anchorAt)
            earlierAtTop()
            updateJump()
        }
        transcript.invalidate()
    }

    /** The chat shows its top and earlier messages are left: load them (a tap on the note loads them too, or retries a failure). */
    private fun earlierAtTop() {
        if (bound() && WalkService.history == History.MORE && !transcript.canScrollVertically(-1)) WalkService.earlier(this)
    }

    /** The jump button shows while the latest messages are out of view. */
    private fun updateJump() {
        val away = chatColumn.height - (transcript.height + transcript.scrollY) > look.dp(160)
        jump.visibility = if (away) View.VISIBLE else View.GONE
    }

    /**
     * One message's row: the time divider above it, the sender's name, the bubble (mine on the right in the accent,
     * everyone else's on the left after the avatar gutter), then what is under it (being read, sent or queued).
     */
    private fun messageRow(r: ChatRow, key: RowKey): View {
        val m = r.message
        val readingNow = key.reading
        val lead = key.lead
        val queued = m.delivery == Delivery.QUEUED
        val joined = r.pos == ClusterPos.MIDDLE || r.pos == ClusterPos.LAST
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(look.dp(10), if (r.divider != null) 0 else if (joined) look.dp(2) else look.dp(10), look.dp(12), 0)
        }
        r.divider?.let { d ->
            col.addView(look.text(12f, look.muted).apply {
                text = d
                gravity = Gravity.CENTER_HORIZONTAL
                setPadding(0, look.dp(16), 0, look.dp(8))
            }, LinearLayout.LayoutParams(MATCH, WRAP))
        }
        val gutter = look.dp(28 + 8)
        r.label?.let { l -> col.addView(look.text(11f, look.muted).apply { text = l; setPadding(gutter + look.dp(12), 0, 0, look.dp(2)) }) }

        val bubble = look.text(15f, if (m.mine) look.onAccent else look.ink).apply {
            text = look.styled(m.body, lead?.pairing, key.servers) { openThread(Target.OfThread(it)) }
            setPadding(look.dp(12), look.dp(8), look.dp(12), look.dp(8))
            maxWidth = (resources.displayMetrics.widthPixels * 0.75f).toInt()
            setLinkTextColor(if (m.mine) look.onAccent else look.accent)
            setTextIsSelectable(true)
            movementMethod = LinkMovementMethod.getInstance()
            background = GradientDrawable().apply {
                cornerRadii = corners(m.mine, r.pos)
                setColor(if (!m.mine) look.incoming else if (queued) look.queued else look.accent)
                if (queued) setStroke(look.dp(1), look.accent, look.dpf(5f), look.dpf(3f))
                if (readingNow) setStroke(look.dp(2), look.accent)
            }
        }
        val line = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = (if (m.mine) Gravity.END else Gravity.START) or Gravity.BOTTOM
            if (!m.mine) {
                // The lead's messages carry the project's avatar (as in the header); anyone else's, their own.
                val project = lead?.project?.takeIf { m.author == null || m.author == it.lead }
                val face = if (!r.avatar) Space(this@MainActivity)
                else if (project != null) look.avatar(project.title, project.slug, 28)
                else look.avatar(m.author.orEmpty(), m.author.orEmpty(), 28)
                addView(face, LinearLayout.LayoutParams(look.dp(28), look.dp(28)).apply { rightMargin = look.dp(8) })
            }
            addView(bubble, LinearLayout.LayoutParams(WRAP, WRAP).apply { if (m.mine) leftMargin = look.dp(56) else rightMargin = look.dp(48) })
        }
        col.addView(line, LinearLayout.LayoutParams(MATCH, WRAP))
        if (readingNow) col.addView(look.text(11f, look.accent).apply { text = "Now reading"; setPadding(gutter + look.dp(4), look.dp(3), 0, 0) })
        r.receipt?.let { t ->
            col.addView(look.text(11f, look.muted).apply {
                text = t
                gravity = Gravity.END
                setPadding(0, look.dp(3), look.dp(4), 0)
            }, LinearLayout.LayoutParams(MATCH, WRAP))
        }
        return col
    }

    /** A bubble's corners: 18dp, except 4dp on the sender's side where it touches the bubble above or below it. */
    private fun corners(mine: Boolean, pos: ClusterPos): FloatArray {
        val big = look.dpf(18f)
        val small = look.dpf(4f)
        val above = if (pos == ClusterPos.MIDDLE || pos == ClusterPos.LAST) small else big
        val below = if (pos == ClusterPos.FIRST || pos == ClusterPos.MIDDLE) small else big
        // Top-left, top-right, bottom-right, bottom-left.
        val c = if (mine) floatArrayOf(big, above, below, big) else floatArrayOf(above, big, big, below)
        return floatArrayOf(c[0], c[0], c[1], c[1], c[2], c[2], c[3], c[3])
    }

    /** An on-screen key, only while the walk talks to the lead shown (a key for another lead's talk is dropped). */
    private fun press(k: Key) {
        if (bound()) WalkService.press(this, k)
    }

    // ---- Servers & pairing ----------------------------------------------------------------------------

    private fun buildServers() {
        serversBack = look.icon(R.drawable.ic_back, look.accent, "Back to chats") { goBack() }
        serversHeader = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(look.bar)
            addView(LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(look.dp(4), 0, look.dp(16), 0)
                addView(serversBack, square(40))
                addView(look.text(20f, bold = true).apply { text = "Servers & pairing"; setPadding(look.dp(12), 0, 0, 0) })
            }, LinearLayout.LayoutParams(MATCH, look.dp(56)))
            addView(look.line(), LinearLayout.LayoutParams(MATCH, 1))
        }
        fun section(text: String) = look.text(13f, look.muted, bold = true).apply {
            this.text = text
            setPadding(look.dp(4), look.dp(16), 0, look.dp(8))
        }
        fun field(hint: String, type: Int) = EditText(this).apply {
            this.hint = hint
            inputType = type
            isSingleLine = true
            textSize = 15f
            setTextColor(look.ink)
            setHintTextColor(look.muted)
            typeface = Typeface.DEFAULT // not the password variation's monospace
            background = look.round(look.canvas, 22)
            setPadding(look.dp(14), look.dp(10), look.dp(14), look.dp(10))
            textCursorDrawable = cursor()
        }
        list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        url = field("Server URL (https://…)", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        ticket = field("cli-login ticket", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        name = field("Short name to say aloud (from the URL if empty)", InputType.TYPE_CLASS_TEXT)
        pairButton = look.text(16f, look.onAccent, bold = true).apply {
            text = "Pair"
            gravity = Gravity.CENTER
            background = look.pressable(look.round(look.accent, 22))
            setOnClickListener { pair() }
        }
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = look.round(look.field, 14)
            setPadding(look.dp(14), look.dp(14), look.dp(14), look.dp(14))
            addView(look.text(13f, look.muted).apply {
                text = "On a computer: mue ticket cli-login <your handle>. Paste the server URL and the ticket here, or open a " +
                    "QR code of muewalk://pair?server=<URL>&ticket=<ticket> with the camera. The ticket works once, for 15 minutes."
            })
            for (f in listOf(url, ticket, name)) addView(f, LinearLayout.LayoutParams(MATCH, WRAP).apply { topMargin = look.dp(10) })
            addView(pairButton, LinearLayout.LayoutParams(MATCH, look.dp(44)).apply { topMargin = look.dp(14) })
        }
        serversBody = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(section("Paired servers"))
            addView(list)
            addView(section("Pair a server"))
            addView(card)
        }
        serversScreen = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(serversHeader)
            addView(ScrollView(this@MainActivity).apply { clipToPadding = false; addView(serversBody) }, LinearLayout.LayoutParams(MATCH, 0, 1f))
        }
    }

    /** The paired servers as cards (signed out ones marked), each with Forget; then the pairing form. */
    private fun renderServers(usable: List<Pairing>) {
        serversBack.visibility = if (usable.isNotEmpty()) View.VISIBLE else View.GONE
        list.removeAllViews()
        val all = app.pairings.list()
        if (all.isEmpty()) list.addView(look.text(15f, look.muted).apply { text = "No server paired yet."; setPadding(look.dp(4), 0, 0, 0) })
        for (p in all) {
            list.addView(LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                background = look.round(look.field, 14)
                setPadding(look.dp(14), look.dp(10), look.dp(4), look.dp(10))
                addView(LinearLayout(this@MainActivity).apply {
                    orientation = LinearLayout.VERTICAL
                    addView(look.text(16f, bold = true).apply { text = p.name; single() })
                    addView(look.text(13f, look.muted).apply { text = p.url; single() })
                    if (p.unpaired) addView(look.text(12f, look.onAccent, bold = true).apply {
                        text = "Signed out: pair it again"
                        background = look.round(look.amber, 10)
                        setPadding(look.dp(8), look.dp(2), look.dp(8), look.dp(2))
                    }, LinearLayout.LayoutParams(WRAP, WRAP).apply { topMargin = look.dp(4) })
                }, LinearLayout.LayoutParams(0, WRAP, 1f))
                addView(look.text(15f, look.danger, bold = true).apply {
                    text = "Forget"
                    setPadding(look.dp(12), look.dp(8), look.dp(12), look.dp(8))
                    background = look.pressable(look.round(look.field, 16))
                    setOnClickListener { forget(p) }
                })
            }, LinearLayout.LayoutParams(MATCH, WRAP).apply { bottomMargin = look.dp(8) })
        }
    }

    /** Forget a pairing, and with it its queued replies (never sent anywhere else): the member hears how many. */
    private fun forget(p: Pairing) {
        val queued = synchronized(app.store.state) { app.store.state.queuedFor(p.id) }
        val lost = when (queued) {
            0 -> ""
            1 -> " Its one queued reply will be discarded, not sent."
            else -> " Its $queued queued replies will be discarded, not sent."
        }
        AlertDialog.Builder(this)
            .setMessage("Forget ${p.name} on this phone?$lost Its session stays valid until you revoke it on that server's Sessions page.")
            .setPositiveButton("Forget") { _, _ ->
                app.pairings.remove(p.id)
                val dropped = app.dropGone()
                leads.remove(p.id)
                previews.remove(p.id)
                needs.remove(p.id)
                if (dropped != queued) message(if (dropped == 1) "One queued reply was discarded." else "$dropped queued replies were discarded.")
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun pair() {
        val base = url.text.toString().trim().trimEnd('/')
        val t = ticket.text.toString().trim()
        val n = name.text.toString().trim().lowercase().ifEmpty { Pairings.defaultName(base) }
        val host = runCatching { URI(base) }.getOrNull()
        val problem = when {
            host?.scheme != "https" || host.host.isNullOrEmpty() -> "The server URL must start with https://"
            t.isEmpty() -> "Paste the cli-login ticket."
            !Pairings.NAME.matches(n) -> "The short name can have lower-case letters, digits and dashes."
            else -> null
        }
        if (problem != null) return message(problem)
        val held = app.pairings.list().firstOrNull { it.name == n }
        val queued = held?.let { p -> synchronized(app.store.state) { app.store.state.queuedFor(p.id) } } ?: 0
        when (val step = pairStep(n, base, held?.url, queued)) {
            PairStep.Add -> pair(base, t, n)
            is PairStep.Refuse -> message(step.why)
            is PairStep.Ask -> AlertDialog.Builder(this)
                .setMessage(step.question)
                // What was asked about, not what the form holds by then: another link can fill it under the dialog.
                .setPositiveButton("Replace") { _, _ -> pair(base, t, n) }
                .setNegativeButton("Cancel", null)
                .show()
        }
    }

    private fun pair(base: String, t: String, n: String) {
        pairButton.isEnabled = false
        pairButton.alpha = 0.5f
        thread {
            val result = try {
                val token = Mue.exchange(base, t, "phone walk (${Build.MODEL})")
                val me = Mue(base, token).me()
                // Pairing the same name again as another member (or after a Forget) is a new pairing: the replies
                // queued for the one it replaces are dropped, never sent as the new member.
                val dropped = app.pairings.add(n, base, me.id, token)?.let { app.dropGone() } ?: 0
                "Paired with $n as @${me.handle}." + when (dropped) {
                    0 -> ""
                    1 -> " One reply queued for the pairing it replaced was discarded."
                    else -> " $dropped replies queued for the pairing it replaced were discarded."
                }
            } catch (e: MueError) {
                if (e.status == 401) "That ticket was used, expired or is not a cli-login ticket. Make a new one." else "The server said: ${e.message}"
            } catch (e: MueUnreachable) {
                "Couldn't reach $base."
            } catch (e: Exception) {
                "Pairing failed (${e.javaClass.simpleName})."
            }
            runOnUiThread {
                pairButton.isEnabled = true
                pairButton.alpha = 1f
                if (result.startsWith("Paired")) {
                    ticket.setText("")
                    name.setText("")
                    url.setText("")
                    leads.clear()
                    previews.clear()
                    needs.clear()
                    hideKeyboard()
                    screen = Screen.CHATS // its leads, one tap away
                }
                message(result)
                render()
            }
        }
    }

    private fun message(text: String) {
        AlertDialog.Builder(this).setMessage(text).setPositiveButton("OK", null).show()
    }

    private fun askPermissions() {
        val want = listOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.POST_NOTIFICATIONS)
            .filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (want.isNotEmpty()) requestPermissions(want.toTypedArray(), 1)
    }

    private fun cursor() = GradientDrawable().apply {
        setColor(look.accent)
        setSize(look.dp(2), 1)
    }

    private fun square(size: Int) = LinearLayout.LayoutParams(look.dp(size), look.dp(size))

    private companion object {
        const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
        const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT
    }
}
