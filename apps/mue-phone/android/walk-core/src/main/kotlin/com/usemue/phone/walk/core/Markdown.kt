package com.usemue.phone.walk.core

// The inline Markdown a chat bubble shows: **bold**, *italic*, `code`, [label](https://…), bare https:// links and
// bare Mue thread IDs (th_…, as the web links them). In code, links and thread IDs are still tappable (a lead writes
// `th_…` in backticks). Everything else stays as written: a marker that isn't closed is shown as typed, so no text is
// ever lost.

enum class Style { BOLD, ITALIC, CODE, LINK, THREAD }

/** A styled stretch of `Inline.text`, from `start` to `end` (exclusive); `url` for a link, the thread's ID for THREAD. */
data class Span(val start: Int, val end: Int, val style: Style, val url: String? = null)

/** A message's text with its markers taken out, and the spans they marked. */
data class Inline(val text: String, val spans: List<Span>)

fun inline(markdown: String): Inline {
    val out = StringBuilder()
    val spans = mutableListOf<Span>()
    parse(markdown, out, spans)
    return Inline(out.toString(), spans)
}

// Only https: a cleartext address is shown as text, never made tappable.
private fun isLink(url: String) = url.startsWith("https://")

/** Characters a bare link doesn't end with: they close the sentence around it. */
private const val TRAILING = ".,;:!?'\""

private fun isBlank(ch: Char) = ch == ' ' || ch == '\t'

/** A word character, as a regular expression's `\b` sees it: ASCII letters, digits and `_`. */
private fun isWord(ch: Char) = ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9' || ch == '_'

/** The length of a Mue thread ID: `th_` and a lower-case ULID (26 characters). */
private const val THREAD_ID_LENGTH = 29

/** A whole-word Mue thread ID starts at `i` in `s` (the web's `\b(th_[0-9a-z]{26})\b`). */
private fun threadIdAt(s: String, i: Int): Boolean {
    if (!s.startsWith("th_", i) || (i > 0 && isWord(s[i - 1]))) return false
    val end = i + THREAD_ID_LENGTH
    if (end > s.length || (end < s.length && isWord(s[end]))) return false
    for (k in i + 3 until end) if (s[k] !in 'a'..'z' && s[k] !in '0'..'9') return false
    return true
}

/**
 * For each `(` in `s`, the `)` that closes it, parentheses balanced, within the same run of non-space characters
 * (a link's address has no spaces) or after only spaces and tabs past its end; -1 when nothing closes it. The last
 * space before a run counts as opening it, so an address after spaces has its `)` too. Found in one pass, so no message
 * is slow to show.
 */
private fun closers(s: String): IntArray {
    val at = IntArray(s.length) { -1 }
    val open = ArrayDeque<Int>()
    for ((k, ch) in s.withIndex()) when {
        ch.isWhitespace() -> {
            // A run ends: if a `)` follows past only spaces and tabs, it closes the run's innermost open paren.
            if (open.isNotEmpty()) {
                var j = k
                while (j < s.length && isBlank(s[j])) j++
                if (j < s.length && s[j] == ')') at[open.last()] = j
            }
            open.clear()
            if (k + 1 < s.length && !s[k + 1].isWhitespace()) open.addLast(k)
        }
        ch == '(' -> open.addLast(k)
        ch == ')' && open.isNotEmpty() -> at[open.removeLast()] = k
    }
    return at
}

private fun parse(s: String, out: StringBuilder, spans: MutableList<Span>) {
    var i = 0
    // The next `](` at or after the `[` being looked at (-1: none left), and for it, where its address starts (past
    // spaces and tabs), the `)` ending it when that address is a link (else -1) and the last line break before it:
    // worked out once for every `[` before it, so a message full of brackets is still read in one pass.
    var close = 0
    var linkStart = -1
    var linkEnd = -1
    var lineBreak = -1
    var scanned = 0
    var closing: IntArray? = null
    while (i < s.length) {
        val c = s[i]
        when {
            c == '`' -> {
                val end = s.indexOf('`', i + 1)
                if (end > i + 1) {
                    val start = out.length
                    out.append(s, i + 1, end)
                    spans += Span(start, out.length, Style.CODE)
                    codeLinks(s.substring(i + 1, end), start, spans)
                    i = end + 1
                    continue
                }
            }
            s.startsWith("**", i) -> {
                val end = s.indexOf("**", i + 2)
                if (end > i + 2 && !s[i + 2].isWhitespace() && !s[end - 1].isWhitespace()) {
                    styled(s.substring(i + 2, end), Style.BOLD, out, spans)
                    i = end + 2
                    continue
                }
                out.append("**")
                i += 2
                continue
            }
            c == '*' -> {
                val end = s.indexOf('*', i + 1)
                if (end > i + 1 && !s[i + 1].isWhitespace() && !s[end - 1].isWhitespace()) {
                    styled(s.substring(i + 1, end), Style.ITALIC, out, spans)
                    i = end + 1
                    continue
                }
            }
            c == '[' -> {
                if (close != -1 && close < i + 1) {
                    close = s.indexOf("](", i + 1)
                    if (close != -1) {
                        linkStart = close + 2
                        while (linkStart < s.length && isBlank(s[linkStart])) linkStart++
                        val end = (closing ?: closers(s).also { closing = it })[linkStart - 1]
                        linkEnd = if (end > 0 && s.startsWith("https://", linkStart)) end else -1
                        // Each `](` is further on: look for line breaks only past the last one looked at.
                        for (k in scanned until close) if (s[k] == '\n') lineBreak = k
                        scanned = close
                    }
                }
                if (close > i + 1 && linkEnd > 0 && lineBreak < i) {
                    styled(s.substring(i + 1, close), Style.LINK, out, spans, s.substring(linkStart, linkEnd).trimEnd(' ', '\t'))
                    i = linkEnd + 1
                    continue
                }
            }
            c == 't' && threadIdAt(s, i) -> {
                val start = out.length
                out.append(s, i, i + THREAD_ID_LENGTH)
                spans += Span(start, out.length, Style.THREAD, s.substring(i, i + THREAD_ID_LENGTH))
                i += THREAD_ID_LENGTH
                continue
            }
            (c == 'h') && bareLinkAt(s, i) -> {
                val end = bareLinkEnd(s, i)
                if (end > i + "https://".length) {
                    val url = s.substring(i, end)
                    val start = out.length
                    out.append(url)
                    spans += Span(start, out.length, Style.LINK, url)
                    i = end
                    continue
                }
            }
        }
        out.append(c)
        i++
    }
}

/** A bare link starts at `i` in `s`: `https://` at the start, or after a space or `(`. */
private fun bareLinkAt(s: String, i: Int) = (i == 0 || s[i - 1].isWhitespace() || s[i - 1] == '(') && isLink(s.substring(i, minOf(s.length, i + 8)))

/** Where the bare link at `i` in `s` ends: at the next space, less a closing bracket or punctuation that belongs to the sentence. */
private fun bareLinkEnd(s: String, i: Int): Int {
    var end = i
    var opens = 0
    var closes = 0
    while (end < s.length && !s[end].isWhitespace()) {
        if (s[end] == '(') opens++ else if (s[end] == ')') closes++
        end++
    }
    while (end > i && (s[end - 1] in TRAILING || (s[end - 1] == ')' && opens < closes))) {
        if (s[end - 1] == ')') closes--
        end--
    }
    return end
}

/** The bare links and thread IDs in a code span's text `code` (shown from `at`), found as outside code; nothing else in it is read. */
private fun codeLinks(code: String, at: Int, spans: MutableList<Span>) {
    var k = 0
    while (k < code.length) {
        if (code[k] == 'h' && bareLinkAt(code, k)) {
            val end = bareLinkEnd(code, k)
            if (end > k + "https://".length) {
                spans += Span(at + k, at + end, Style.LINK, code.substring(k, end))
                k = end
                continue
            }
        }
        if (code[k] == 't' && threadIdAt(code, k)) {
            spans += Span(at + k, at + k + THREAD_ID_LENGTH, Style.THREAD, code.substring(k, k + THREAD_ID_LENGTH))
            k += THREAD_ID_LENGTH
            continue
        }
        k++
    }
}

/** `text` parsed in turn (a bold word inside a link, say), wrapped in one more span; inside a link, links and thread IDs stay text. */
private fun styled(text: String, style: Style, out: StringBuilder, spans: MutableList<Span>, url: String? = null) {
    val start = out.length
    val at = spans.size
    parse(text, out, spans)
    if (style == Style.LINK) spans.subList(at, spans.size).let { inner -> inner.filter { it.style != Style.THREAD && it.style != Style.LINK }.let { kept -> inner.clear(); inner.addAll(kept) } }
    spans.add(at, Span(start, out.length, style, url))
}
