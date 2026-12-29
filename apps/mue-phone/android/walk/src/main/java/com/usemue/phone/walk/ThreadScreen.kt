package com.usemue.phone.walk

import android.app.Activity
import android.app.AlertDialog
import android.graphics.Typeface
import android.text.InputType
import android.text.method.LinkMovementMethod
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.view.doOnPreDraw
import androidx.core.widget.doAfterTextChanged
import com.usemue.phone.walk.core.Ask
import com.usemue.phone.walk.core.AskForm
import com.usemue.phone.walk.core.Draft
import com.usemue.phone.walk.core.ExitForm
import com.usemue.phone.walk.core.ExitSpec
import com.usemue.phone.walk.core.ThreadMessage
import com.usemue.phone.walk.core.ThreadRef
import com.usemue.phone.walk.core.ThreadView
import com.usemue.phone.walk.core.ago
import com.usemue.phone.walk.core.answerProblem
import com.usemue.phone.walk.core.askKind
import com.usemue.phone.walk.core.askTitle
import com.usemue.phone.walk.core.change
import com.usemue.phone.walk.core.exitBody
import com.usemue.phone.walk.core.exitProblems
import com.usemue.phone.walk.core.lineDiff
import java.time.Instant
import java.util.UUID

/** What the Thread screen shows: a thread on a pairing, or an ask with no thread (a configuration draft to approve). */
sealed class Target {
    abstract val pairing: String

    data class OfThread(val ref: ThreadRef) : Target() {
        override val pairing get() = ref.pairing
    }

    data class OfAsk(override val pairing: String, val ask: Ask) : Target()
}

/**
 * The in-app Thread screen, as the web's thread page: a header (back, the title, the channel, the state, ↻), the
 * messages (thread links in them open here, on top of this one: Back comes back), the open asks to answer, the exits
 * the member may take, and a reply bar. An ask with no thread (a configuration draft) shows alone, with the draft's
 * changes. Touch only: nothing here is read aloud.
 *
 * What the member types (answers, exit inputs, a reply) is kept here, by thread and ask, not in the views: the screen is
 * drawn again after each load, and leaving a thread and coming back keeps it.
 */
class ThreadScreen(
    private val activity: Activity,
    private val look: Look,
    private val app: WalkApp,
    /** The stack is empty: go back to where the screen was opened from. */
    private val leave: () -> Unit,
    /** Something was answered or taken: what Needs me lists may have changed. */
    private val changed: () -> Unit,
) {
    /** What one target showed when last read: the thread (or the draft), the member's ID, and why it couldn't be read. */
    private class Loaded(var view: ThreadView? = null, var draft: Draft? = null, var me: String? = null, var error: String? = null)

    private val stack = ArrayList<Target>()
    private val loaded = HashMap<Target, Loaded>()
    private val loading = HashSet<Target>()
    /** The asks answered from here (a thread-less one can't be read again), and a note after each action. */
    private val answered = HashSet<String>()
    private var notice: Pair<String, Boolean>? = null // text, is it an error

    // What the member typed: replies by thread, answers by ask, exits by thread and exit, and the exit picked.
    private val replies = HashMap<String, String>()
    private val answers = HashMap<String, String>()
    private val forms = HashMap<Pair<String, String>, ExitForm>()
    private val picked = HashMap<String, String>()
    private val problems = HashMap<String, List<String>>() // by ask ID or thread ID: what the last try was refused for
    private var busy = false
    /** The target last drawn, and whether it was drawn with content (then a new draw keeps the scroll). */
    private var drawnTarget: Target? = null
    private var drawnLoaded = false

    private val title = look.text(16f, bold = true).apply { single() }
    private val subtitle = look.text(12f, look.muted).apply { single() }
    private val stateChip = look.text(11f, look.onAccent, bold = true).apply { setPadding(look.dp(8), look.dp(2), look.dp(8), look.dp(2)) }
    private val header: LinearLayout
    private val noticeText = look.text(13f).apply { setPadding(look.dp(16), look.dp(8), look.dp(16), look.dp(8)) }
    private val scroll: ScrollView
    private val column = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
    private val replyBox: EditText
    private val replyBar: LinearLayout
    private var bottomInset = 0
    val view: LinearLayout

    init {
        header = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(look.bar)
            addView(LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(look.dp(4), 0, look.dp(4), 0)
                addView(look.icon(R.drawable.ic_back, look.accent, "Back") { pop() }, square(40))
                addView(LinearLayout(activity).apply {
                    orientation = LinearLayout.VERTICAL
                    addView(title)
                    addView(subtitle)
                }, LinearLayout.LayoutParams(0, WRAP, 1f).apply { leftMargin = look.dp(8) })
                addView(stateChip, LinearLayout.LayoutParams(WRAP, WRAP).apply { leftMargin = look.dp(6) })
                addView(look.icon(R.drawable.ic_refresh, look.accent, "Refresh") { refresh() }, square(40))
            }, LinearLayout.LayoutParams(MATCH, look.dp(52)))
            addView(look.line(), LinearLayout.LayoutParams(MATCH, 1))
        }
        noticeText.setOnClickListener { notice = null; draw() }
        scroll = ScrollView(activity).apply {
            isVerticalScrollBarEnabled = false
            clipToPadding = false
            addView(column)
        }
        replyBox = EditText(activity).apply {
            hint = "Reply on this thread"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            maxLines = 4
            textSize = 15f
            setTextColor(look.ink)
            setHintTextColor(look.muted)
            minHeight = look.dp(40)
            background = look.round(look.field, 22)
            setPadding(look.dp(14), look.dp(8), look.dp(14), look.dp(8))
            doAfterTextChanged { e -> (stack.lastOrNull() as? Target.OfThread)?.let { replies[it.ref.id] = e?.toString().orEmpty() } }
        }
        replyBar = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(look.bar)
            addView(look.line(), LinearLayout.LayoutParams(MATCH, 1))
            addView(LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.BOTTOM
                setPadding(look.dp(12), look.dp(8), look.dp(12), look.dp(8))
                addView(replyBox, LinearLayout.LayoutParams(0, WRAP, 1f))
                addView(look.icon(R.drawable.ic_send, look.onAccent, "Send the reply", fill = look.accent) { sendReply() }, square(40).apply { leftMargin = look.dp(8) })
            })
        }
        view = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(look.canvas)
            addView(header)
            addView(noticeText)
            addView(scroll, LinearLayout.LayoutParams(MATCH, 0, 1f))
            addView(replyBar)
        }
    }

    val isEmpty get() = stack.isEmpty()

    /** Open `t` on top of what is shown (a thread link inside a thread: Back comes back to it). */
    fun open(t: Target) {
        if (stack.lastOrNull() == t) return refresh()
        stack += t
        notice = null
        show()
    }

    /** Back: the thread below, or leave the screen. */
    fun pop() {
        stack.removeLastOrNull()
        notice = null
        if (stack.isEmpty()) leave() else show()
    }

    /** Leave it entirely (the screen went away): the next open starts a new stack, and opens where a first open does. */
    fun clear() {
        stack.clear()
        drawnTarget = null
    }

    /** The threads open, to restore after the activity is made again (an ask alone can't be read again: not kept). */
    fun saved(): ArrayList<String> = ArrayList(stack.filterIsInstance<Target.OfThread>().map { "${it.ref.pairing} ${it.ref.id}" })

    fun restore(saved: List<String>) {
        stack.clear()
        saved.mapNotNullTo(stack) { s -> s.split(' ').takeIf { it.size == 2 }?.let { Target.OfThread(ThreadRef(it[0], it[1])) } }
    }

    fun insets(top: Int, bottom: Int, ime: Int) {
        header.setPadding(0, top, 0, 0)
        bottomInset = maxOf(bottom, ime)
        replyBar.setPadding(0, 0, 0, bottomInset)
        column.setPadding(0, 0, 0, look.dp(16) + if (replyBar.visibility == View.VISIBLE) 0 else bottomInset)
    }

    /** Show the top target: what was read last at once, and read it again. */
    fun show() {
        draw()
        stack.lastOrNull()?.let(::load)
    }

    private fun refresh() {
        stack.lastOrNull()?.let(::load)
    }

    // ---- reading --------------------------------------------------------------------------------------

    private fun load(t: Target) {
        if (!loading.add(t)) return
        draw()
        app.call(t.pairing, { s ->
            val me = s.me().id
            when (t) {
                is Target.OfThread -> Loaded(view = s.mue.thread(t.ref.id), me = me)
                is Target.OfAsk -> Loaded(draft = t.ask.draft?.let { s.mue.draft(it) }, me = me)
            }
        }) { r ->
            loading.remove(t)
            val old = loaded[t]
            r.onSuccess { fresh ->
                // The earlier pages already read stay, under the latest one.
                val before = old?.view
                val now = fresh.view
                if (before != null && now != null && now.messages.isNotEmpty()) {
                    val earlier = before.messages.filter { it.id < now.messages.first().id }
                    if (earlier.isNotEmpty()) fresh.view = now.copy(messages = earlier + now.messages, older = before.older)
                }
                loaded[t] = fresh
            }.onFailure { e -> loaded.getOrPut(t) { Loaded() }.error = why(e) }
            if (stack.lastOrNull() == t) draw()
        }
    }

    private fun loadEarlier(t: Target.OfThread, older: String) {
        if (!loading.add(t)) return
        draw()
        app.call(t.pairing, { s -> s.mue.thread(t.ref.id, before = older) }) { r ->
            loading.remove(t)
            val l = loaded[t]
            val v = l?.view
            r.onSuccess { page -> if (v != null) l.view = v.copy(messages = page.messages.filter { m -> v.messages.none { it.id == m.id } } + v.messages, older = page.older) }
                .onFailure { e -> notice = "Couldn't load earlier messages: ${why(e)}" to true }
            if (stack.lastOrNull() == t) draw(keepBottom = false)
        }
    }

    // ---- drawing --------------------------------------------------------------------------------------

    private fun serverName(pairing: String) = app.pairings.list().firstOrNull { it.id == pairing }?.name ?: "?"

    private fun servers() = app.pairings.list().filter { !it.unpaired }.map { it.id to it.url }

    private fun draw(keepBottom: Boolean = true) {
        val t = stack.lastOrNull() ?: return
        val l = loaded[t]
        val v = l?.view
        // Header.
        when (t) {
            is Target.OfThread -> {
                title.text = v?.title?.ifEmpty { null } ?: t.ref.id
                subtitle.text = listOfNotNull(serverName(t.pairing).takeIf { app.pairings.list().size > 1 }, v?.channelPath).joinToString(" · ")
                stateChip.text = v?.state.orEmpty()
                stateChip.background = look.round(stateColor(v?.state), 10)
                stateChip.visibility = if (v == null) View.GONE else View.VISIBLE
            }
            is Target.OfAsk -> {
                title.text = l?.draft?.title?.ifEmpty { null } ?: askTitle(t.ask)
                subtitle.text = listOfNotNull(serverName(t.pairing), t.ask.channelPath).joinToString(" · ")
                stateChip.text = askKind(t.ask.pattern)
                stateChip.background = look.round(look.kindColor(t.ask.pattern), 10)
                stateChip.visibility = View.VISIBLE
            }
        }
        noticeText.text = notice?.first.orEmpty()
        noticeText.setTextColor(if (notice?.second == true) look.danger else look.accent)
        noticeText.setBackgroundColor(if (notice?.second == true) 0x1AE41E3F else look.accentWash)
        noticeText.visibility = if (notice == null) View.GONE else View.VISIBLE

        val sameTarget = drawnTarget == t && drawnLoaded
        val atBottom = !scroll.canScrollVertically(1)
        val y = scroll.scrollY
        column.removeAllViews()
        val error = l?.error
        when {
            // A thread-less ask is known already: it shows at once, its draft once read.
            t is Target.OfAsk -> {
                if (error != null) note("$error\nTap to try again.") { load(t) }
                drawAsk(t, l?.draft)
            }
            t is Target.OfThread && v != null -> {
                if (error != null) note("$error\nTap to try again.") { load(t) }
                drawThread(t, v, l?.me)
            }
            t is Target.OfThread && error != null -> note("$error\nTap to try again.") { load(t) }
            else -> note(if (t in loading) "Loading…" else "")
        }
        val reply = t is Target.OfThread && v?.canReply == true
        replyBar.visibility = if (reply) View.VISIBLE else View.GONE
        if (t is Target.OfThread && replyBox.text.toString() != replies[t.ref.id].orEmpty()) {
            replyBox.setText(replies[t.ref.id].orEmpty())
        }
        column.setPadding(0, 0, 0, look.dp(16) + if (reply) 0 else bottomInset)
        val drawnNow = v != null || t is Target.OfAsk
        val first = !sameTarget && drawnNow
        drawnTarget = t
        drawnLoaded = drawnNow
        // A thread opens on its latest messages (its asks and exits are under them); a draft on its top. Drawn again,
        // it stays where it was (a thread at the bottom if it was there; a draft, read after it opened, keeps its top).
        scroll.doOnPreDraw {
            when {
                first -> scroll.scrollTo(0, if (t is Target.OfThread) column.height else 0)
                sameTarget && atBottom && keepBottom && t is Target.OfThread -> scroll.scrollTo(0, column.height)
                else -> scroll.scrollTo(0, y)
            }
        }
    }

    private fun drawThread(t: Target.OfThread, v: ThreadView, me: String?) {
        val older = v.older
        if (older != null) note(if (t in loading) "Loading…" else "Load earlier messages", center = true) { loadEarlier(t, older) }
        else if (v.messages.isNotEmpty()) note("Start of the thread", center = true)
        val now = Instant.now()
        for (m in v.messages) column.addView(message(m, mine = me != null && m.authorId == me, t.pairing, now))

        if (v.asks.isNotEmpty()) {
            section(if (v.asks.size == 1) "Open ask" else "Open asks (${v.asks.size})")
            for (q in v.asks) column.addView(askCard(q, t.pairing), cardParams())
        }
        if (v.canSettle && v.exits.isNotEmpty()) {
            section("Take an exit")
            column.addView(exitCard(t, v), cardParams())
        }
    }

    private fun drawAsk(t: Target.OfAsk, draft: Draft?) {
        column.addView(askCard(t.ask, t.pairing), cardParams().apply { topMargin = look.dp(12) })
        val id = t.ask.draft ?: return
        section("Configuration draft")
        if (draft == null) return note(if (t in loading) "Loading the draft…" else "Couldn't read draft $id.")
        column.addView(card().apply {
            addView(look.text(15f, bold = true).apply { text = draft.title.ifEmpty { "Untitled draft" } })
            addView(look.text(12f, look.muted).apply { text = "$id · ${draft.status} · ${draft.files.size} file${if (draft.files.size == 1) "" else "s"}" })
            for (f in draft.files) {
                addView(look.text(13f, bold = true).apply { text = "${f.path} — ${f.change()}"; setPadding(0, look.dp(10), 0, look.dp(4)) })
                if (f.redacted) continue
                val lines = lineDiff(f.before, f.after)
                if (lines.isEmpty()) continue
                addView(HorizontalScrollView(activity).apply {
                    addView(look.text(12f).apply {
                        typeface = Typeface.MONOSPACE
                        text = lines.joinToString("\n")
                        setTextIsSelectable(true)
                        setPadding(look.dp(8), look.dp(6), look.dp(8), look.dp(6))
                        background = look.round(look.canvas, 8)
                    })
                })
            }
        }, cardParams())
    }

    /** A message: a bubble (mine on the right, in the accent), or a centred line for the thread's events and exits. */
    private fun message(m: ThreadMessage, mine: Boolean, pairing: String, now: Instant): View {
        val body = look.styled(m.body, pairing, servers()) { open(Target.OfThread(it)) }
        val meta = listOf(if (mine) "You" else "@${m.author}", ago(m.createdAt, now)).filter { it.isNotEmpty() }.joinToString(" · ")
        if (m.kind == "event" || m.kind == "exit") {
            return LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(look.dp(24), look.dp(10), look.dp(24), look.dp(4))
                addView(look.text(13f, look.muted).apply { text = body; gravity = Gravity.CENTER_HORIZONTAL; links() }, LinearLayout.LayoutParams(MATCH, WRAP))
                addView(look.text(11f, look.muted).apply { text = meta; gravity = Gravity.CENTER_HORIZONTAL }, LinearLayout.LayoutParams(MATCH, WRAP))
            }
        }
        return LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = if (mine) Gravity.END else Gravity.START
            setPadding(look.dp(12), look.dp(8), look.dp(12), 0)
            addView(look.text(11f, look.muted).apply { text = meta; setPadding(look.dp(8), 0, look.dp(8), look.dp(2)) })
            addView(look.text(15f, if (mine) look.onAccent else look.ink).apply {
                text = body
                setPadding(look.dp(12), look.dp(8), look.dp(12), look.dp(8))
                maxWidth = (activity.resources.displayMetrics.widthPixels * 0.85f).toInt()
                setLinkTextColor(if (mine) look.onAccent else look.accent)
                links()
                background = look.round(if (mine) look.accent else look.incoming, 18)
            })
        }
    }

    // ---- asks -----------------------------------------------------------------------------------------

    /**
     * An open ask, as the web's AskCard: its kind and text; options sent at once on a tap (Approve and Reject for an
     * approval); a free answer when it has no options or is a question; Dismiss for an update. Read-only when the member
     * may not answer it.
     */
    private fun askCard(q: Ask, pairing: String): View = card().apply {
        addView(LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(look.badge(askKind(q.pattern), look.kindColor(q.pattern)))
            q.toHandle?.let { addView(look.text(12f, look.muted).apply { text = "  for @$it"; single() }) }
        })
        addView(look.text(15f).apply {
            text = look.styled(q.body, pairing, servers()) { open(Target.OfThread(it)) }
            setPadding(0, look.dp(8), 0, look.dp(4))
            links()
        })
        when {
            q.id in answered -> addView(look.text(13f, look.muted).apply { text = "Answered." })
            !q.canAnswer -> addView(look.text(13f, look.muted).apply {
                text = "Asked of ${q.toHandle?.let { "@$it" } ?: "someone else"}: you can't answer it here." +
                    if (q.options.isNotEmpty()) " Options: ${q.options.joinToString(" · ")}." else ""
            })
            q.pattern == "fyi" -> addView(button("Dismiss", look.canvas, look.ink) { answer(q, pairing, "seen") }, LinearLayout.LayoutParams(WRAP, look.dp(40)).apply { topMargin = look.dp(6) })
            else -> {
                if (q.options.isNotEmpty()) addView(LinearLayout(activity).apply {
                    orientation = LinearLayout.VERTICAL
                    for (o in q.options) {
                        val approval = q.pattern == "approval" && (o == "approve" || o == "reject")
                        // A question's answers weigh the same (on the card's own colour, like the inputs); approvals keep their polarity.
                        val fill = if (approval && o == "approve") look.accent else if (approval) look.danger else look.canvas
                        val label = if (approval) o.replaceFirstChar { it.uppercase() } else o
                        addView(button(label, fill, if (fill == look.canvas) look.ink else look.onAccent) { pickOption(q, pairing, o) },
                            LinearLayout.LayoutParams(MATCH, WRAP).apply { topMargin = look.dp(6) })
                    }
                })
                if (q.options.isEmpty() || q.pattern == "question") {
                    val box = input(if (q.pattern == "review" || q.pattern == "approval") "Write your review…" else if (q.options.isEmpty()) "Write an answer…" else "Or write your own answer…", multi = true)
                    box.setText(answers[q.id].orEmpty())
                    box.doAfterTextChanged { answers[q.id] = it?.toString().orEmpty() }
                    addView(box, LinearLayout.LayoutParams(MATCH, WRAP).apply { topMargin = look.dp(10) })
                    addView(button("Submit", look.accent, look.onAccent) { answer(q, pairing, answers[q.id].orEmpty()) },
                        LinearLayout.LayoutParams(WRAP, look.dp(40)).apply { topMargin = look.dp(8); gravity = Gravity.END })
                }
            }
        }
        problems[q.id]?.let { addView(problemText(it)) }
    }

    /** A tapped option goes at once, as on the web; merging a configuration draft is confirmed first. */
    private fun pickOption(q: Ask, pairing: String, o: String) {
        if (q.draft == null || o != "approve") return answer(q, pairing, o)
        AlertDialog.Builder(activity)
            .setMessage("Approve and merge this configuration change? It applies to the live configuration.")
            .setPositiveButton("Approve") { _, _ -> answer(q, pairing, o) }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun answer(q: Ask, pairing: String, text: String) {
        if (busy) return
        answerProblem(q, text)?.let { problems[q.id] = listOf(it); return draw() }
        problems.remove(q.id)
        busy = true
        val key = UUID.randomUUID().toString()
        // An option goes exactly as offered; a written answer trimmed.
        val sent = if (text in q.options) text else text.trim()
        app.call(pairing, { s -> s.mue.answer(q.id, sent, key) }) { r ->
            busy = false
            r.onSuccess {
                answered += q.id
                answers.remove(q.id)
                notice = (if (q.pattern == "fyi") "Update dismissed." else if (q.draft != null && text == "approve") "Approved: the change is merged." else "Response sent.") to false
                changed()
                stack.lastOrNull()?.let(::load)
            }.onFailure { e -> problems[q.id] = listOf(why(e)) }
            draw()
        }
    }

    // ---- exits ----------------------------------------------------------------------------------------

    /** The exits the member may take: pick one, fill what it needs (checked before it goes), then take it, once confirmed. */
    private fun exitCard(t: Target.OfThread, v: ThreadView): View = card().apply {
        val id = t.ref.id
        val chosen = v.exits.firstOrNull { it.name == picked[id] }
        addView(HorizontalScrollView(activity).apply {
            isHorizontalScrollBarEnabled = false
            addView(LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                for (x in v.exits) {
                    val on = x == chosen
                    addView(look.text(14f, if (on) look.onAccent else look.ink, bold = on).apply {
                        text = x.name
                        setPadding(look.dp(14), look.dp(7), look.dp(14), look.dp(7))
                        background = look.pressable(look.round(if (on) look.accent else look.canvas, 18))
                        setOnClickListener {
                            picked[id] = x.name
                            problems.remove(id)
                            draw()
                        }
                    }, LinearLayout.LayoutParams(WRAP, WRAP).apply { rightMargin = look.dp(8) })
                }
            })
        })
        if (chosen == null) {
            addView(look.text(13f, look.muted).apply { text = "Pick an exit to finish this step."; setPadding(0, look.dp(8), 0, 0) })
            return@apply
        }
        chosen.description?.let { addView(look.text(13f, look.muted).apply { text = it; setPadding(0, look.dp(8), 0, 0) }) }
        val key = id to chosen.name
        fun form() = forms[key] ?: ExitForm()
        fun field(label: String, hint: String, value: String, multi: Boolean, type: Int = 0, set: (String) -> Unit) {
            addView(look.text(12f, look.muted, bold = true).apply { text = label; setPadding(look.dp(4), look.dp(12), 0, look.dp(4)) })
            addView(input(hint, multi, type).apply {
                setText(value)
                doAfterTextChanged { set(it?.toString().orEmpty()) }
            }, LinearLayout.LayoutParams(MATCH, WRAP))
        }
        if (chosen.kind != "fail" || chosen.summaryRequired) {
            field(if (chosen.summaryRequired) "Summary" else "Summary (optional)", "What was done", form().summary, multi = true) { forms[key] = form().copy(summary = it) }
        }
        if (chosen.kind == "fail") {
            field(if (chosen.reasonRequired) "Reason" else "Reason (optional)", "Why it can't go on", form().reason, multi = true) { forms[key] = form().copy(reason = it) }
        }
        for (f in chosen.fields) {
            val label = "${f.name} · ${f.type}" + if (f.required) "" else " (optional)"
            if (f.type == "enum" && f.values.isNotEmpty()) {
                addView(look.text(12f, look.muted, bold = true).apply { text = label; setPadding(look.dp(4), look.dp(12), 0, look.dp(4)) })
                addView(HorizontalScrollView(activity).apply {
                    isHorizontalScrollBarEnabled = false
                    addView(LinearLayout(activity).apply {
                        for (value in f.values) {
                            val on = form().fields[f.name] == value
                            addView(look.text(14f, if (on) look.onAccent else look.ink, bold = on).apply {
                                text = value
                                setPadding(look.dp(12), look.dp(6), look.dp(12), look.dp(6))
                                background = look.pressable(look.round(if (on) look.accent else look.canvas, 16))
                                setOnClickListener {
                                    forms[key] = form().copy(fields = form().fields + (f.name to if (on) "" else value))
                                    draw()
                                }
                            }, LinearLayout.LayoutParams(WRAP, WRAP).apply { rightMargin = look.dp(8) })
                        }
                    })
                })
                continue
            }
            val type = if (f.type == "number") InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL or InputType.TYPE_NUMBER_FLAG_SIGNED else 0
            field(label, f.type, form().fields[f.name].orEmpty(), multi = f.type == "markdown", type = type) { forms[key] = form().copy(fields = form().fields + (f.name to it)) }
        }
        fun optionsLabel(pattern: String?) = if (pattern == "question") "Options (optional, up to 5, comma-separated)" else "Options (2 to 5, comma-separated)"
        for (b in chosen.bodies) {
            val label = "Body for ${b.key} → ${b.channel}" + if (b.required) "" else " (optional)"
            field(label, if (b.many) "One per successor, separated by a line of ---" else "What the next step should do", form().bodies[b.key].orEmpty(), multi = true) {
                forms[key] = form().copy(bodies = form().bodies + (b.key to it))
            }
            // The successor starts waiting on this ask.
            if (b.waiting) {
                fun ask() = form().asks[b.key] ?: AskForm()
                field("Question for ${b.key}" + (b.askPattern?.let { " ($it)" } ?: ""), "What to ask", ask().body, multi = true) {
                    forms[key] = form().copy(asks = form().asks + (b.key to ask().copy(body = it)))
                }
                field(optionsLabel(b.askPattern), "yes, no", ask().options, multi = false) {
                    forms[key] = form().copy(asks = form().asks + (b.key to ask().copy(options = it)))
                }
            }
        }
        chosen.askPattern?.let { pattern ->
            field("Question (${pattern})", "What to ask", form().askBody, multi = true) { forms[key] = form().copy(askBody = it) }
            field(optionsLabel(pattern), "yes, no", form().askOptions, multi = false) {
                forms[key] = form().copy(askOptions = it)
            }
        }
        chosen.learning?.let { learning ->
            field(if (learning == "required") "Learning" else "Learning (optional)", "What was learned: the first line is its title", form().learning, multi = true) {
                forms[key] = form().copy(learning = it)
            }
        }
        problems[id]?.let { addView(problemText(it)) }
        addView(button("Take ${chosen.name}", if (chosen.kind == "fail") look.danger else look.accent, look.onAccent) { takeExit(t, chosen) },
            LinearLayout.LayoutParams(MATCH, look.dp(44)).apply { topMargin = look.dp(14) })
    }

    private fun takeExit(t: Target.OfThread, x: ExitSpec) {
        if (busy) return
        val id = t.ref.id
        val f = forms[id to x.name] ?: ExitForm()
        val wrong = exitProblems(x, f)
        if (wrong.isNotEmpty()) {
            problems[id] = wrong
            return draw()
        }
        problems.remove(id)
        draw()
        AlertDialog.Builder(activity)
            .setMessage("Take the exit ${x.name} on this thread?")
            .setPositiveButton("Take it") { _, _ ->
                busy = true
                val key = UUID.randomUUID().toString()
                app.call(t.pairing, { s -> s.mue.exit(id, exitBody(x, f), key) }) { r ->
                    busy = false
                    r.onSuccess { state ->
                        forms.remove(id to x.name)
                        picked.remove(id)
                        notice = "Took ${x.name}" + (state?.let { ": the thread is $it now." } ?: ".") to false
                        changed()
                        load(t)
                    }.onFailure { e -> problems[id] = why(e).lines() }
                    draw()
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    // ---- the reply bar --------------------------------------------------------------------------------

    private fun sendReply() {
        val t = stack.lastOrNull() as? Target.OfThread ?: return
        val text = replies[t.ref.id].orEmpty().trim()
        if (text.isEmpty() || busy) return
        busy = true
        val key = UUID.randomUUID().toString()
        app.call(t.pairing, { s -> s.mue.reply(t.ref.id, text, key) }) { r ->
            busy = false
            r.onSuccess {
                replies.remove(t.ref.id)
                if (stack.lastOrNull() == t) replyBox.setText("")
                notice = null
                load(t)
            }.onFailure { e -> notice = "Your reply wasn't sent: ${why(e)}" to true }
            draw()
        }
    }

    // ---- pieces ---------------------------------------------------------------------------------------

    private fun stateColor(state: String?) = when (state) {
        "ready" -> look.accent
        "claimed" -> 0xFF7B1FA2.toInt()
        "waiting", "blocked" -> look.amber
        "settled" -> 0xFF31A24C.toInt()
        "failed" -> look.danger
        else -> 0xFF8A8D91.toInt()
    }

    private fun section(text: String) = column.addView(look.text(13f, look.muted, bold = true).apply {
        this.text = text
        setPadding(look.dp(16), look.dp(20), look.dp(16), look.dp(6))
    })

    private fun note(text: String, center: Boolean = false, onClick: (() -> Unit)? = null) = column.addView(look.text(13f, look.muted).apply {
        this.text = text
        if (center) gravity = Gravity.CENTER_HORIZONTAL
        setPadding(look.dp(16), look.dp(12), look.dp(16), look.dp(12))
        if (onClick != null) {
            background = look.touch()
            setOnClickListener { onClick() }
        }
    }, LinearLayout.LayoutParams(MATCH, WRAP))

    private fun card() = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        background = look.round(look.field, 14)
        setPadding(look.dp(14), look.dp(12), look.dp(14), look.dp(14))
    }

    private fun cardParams() = LinearLayout.LayoutParams(MATCH, WRAP).apply { setMargins(look.dp(12), look.dp(4), look.dp(12), look.dp(8)) }

    private fun button(text: String, fill: Int, ink: Int, onClick: () -> Unit) = look.text(15f, ink, bold = true).apply {
        this.text = text
        gravity = Gravity.CENTER
        minHeight = look.dp(40)
        setPadding(look.dp(16), look.dp(8), look.dp(16), look.dp(8))
        background = look.pressable(look.round(fill, 20))
        setOnClickListener { onClick() }
    }

    private fun input(hint: String, multi: Boolean, type: Int = 0) = EditText(activity).apply {
        this.hint = hint
        inputType = (if (type != 0) type else InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES) or
            if (multi) InputType.TYPE_TEXT_FLAG_MULTI_LINE else 0
        if (multi) { minLines = 2; maxLines = 8 } else isSingleLine = true
        textSize = 15f
        setTextColor(look.ink)
        setHintTextColor(look.muted)
        background = look.round(look.canvas, 14)
        setPadding(look.dp(12), look.dp(8), look.dp(12), look.dp(8))
    }

    private fun problemText(lines: List<String>) = look.text(13f, look.danger).apply {
        text = lines.joinToString("\n")
        setTextIsSelectable(true)
        setPadding(look.dp(4), look.dp(8), 0, 0)
    }

    private fun TextView.links() {
        setTextIsSelectable(true)
        movementMethod = LinkMovementMethod.getInstance()
    }

    private fun square(size: Int) = LinearLayout.LayoutParams(look.dp(size), look.dp(size))

    private companion object {
        const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
        const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT
    }
}

/** The colour of an ask's kind badge: Review purple, Update grey, Question blue. */
fun Look.kindColor(pattern: String): Int = when (askKind(pattern)) {
    "Review" -> 0xFF7B1FA2.toInt()
    "Update" -> 0xFF8A8D91.toInt()
    else -> accent
}

/** A small filled label: an ask's kind. */
fun Look.badge(label: String, color: Int) = text(11f, onAccent, bold = true).apply {
    text = label
    setPadding(dp(8), dp(2), dp(8), dp(2))
    background = round(color, 8)
}
