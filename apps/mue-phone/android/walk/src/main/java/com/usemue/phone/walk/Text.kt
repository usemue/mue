package com.usemue.phone.walk

import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.BackgroundColorSpan
import android.text.style.ClickableSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.text.style.URLSpan
import android.view.View
import com.usemue.phone.walk.core.Style
import com.usemue.phone.walk.core.ThreadRef
import com.usemue.phone.walk.core.inline
import com.usemue.phone.walk.core.threadAt

/**
 * A message's inline Markdown as styled text (see `inline`): bold, italic, code and links. A Mue thread opens in the
 * app (`open`): a bare `th_…` on `pairing` (the server the message is on), a thread page on whichever paired server
 * `servers` (pairing ID and URL) has that address. Any other link opens outside the app.
 */
fun Look.styled(body: String, pairing: String?, servers: List<Pair<String, String>>, open: (ThreadRef) -> Unit): CharSequence {
    val r = inline(body)
    val text = SpannableStringBuilder(r.text)
    fun inApp(ref: ThreadRef) = object : ClickableSpan() {
        override fun onClick(widget: View) = open(ref)
    }
    for (s in r.spans) {
        val spans = when (s.style) {
            Style.BOLD -> listOf(StyleSpan(Typeface.BOLD))
            Style.ITALIC -> listOf(StyleSpan(Typeface.ITALIC))
            Style.CODE -> listOf(TypefaceSpan("monospace"), BackgroundColorSpan(codeTint))
            Style.LINK -> listOf(threadAt(s.url!!, servers)?.let(::inApp) ?: URLSpan(s.url))
            Style.THREAD -> if (pairing != null) listOf(inApp(ThreadRef(pairing, s.url!!))) else emptyList()
        }
        for (span in spans) text.setSpan(span, s.start, s.end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    return text
}
