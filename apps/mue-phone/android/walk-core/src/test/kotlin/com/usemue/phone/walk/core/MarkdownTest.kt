package com.usemue.phone.walk.core

import org.junit.Assert.assertEquals
import org.junit.Test

class MarkdownTest {
    /** The text, then each span as `STYLE:what it covers` (with `=url` for a link). */
    private fun show(markdown: String): List<String> {
        val r = inline(markdown)
        return listOf(r.text) + r.spans.map { "${it.style}:${r.text.substring(it.start, it.end)}" + (it.url?.let { u -> "=$u" } ?: "") }
    }

    @Test fun `bold, italic and inline code`() {
        assertEquals(listOf("the build is green.", "BOLD:the build is green."), show("**the build is green.**"))
        assertEquals(listOf("an italic word", "ITALIC:italic"), show("an *italic* word"))
        assertEquals(listOf("run mue ready now", "CODE:mue ready"), show("run `mue ready` now"))
    }

    @Test fun `links with a label, and bare links`() {
        assertEquals(listOf("see the PR now", "LINK:the PR=https://github.com/x/y/pull/1"), show("see [the PR](https://github.com/x/y/pull/1) now"))
        assertEquals(listOf("at https://mue.example.com/t/th_1.", "LINK:https://mue.example.com/t/th_1=https://mue.example.com/t/th_1"), show("at https://mue.example.com/t/th_1."))
        assertEquals(listOf("(https://a.b/c)", "LINK:https://a.b/c=https://a.b/c"), show("(https://a.b/c)"))
        assertEquals(listOf("https://en.wikipedia.org/wiki/A_(b)", "LINK:https://en.wikipedia.org/wiki/A_(b)=https://en.wikipedia.org/wiki/A_(b)"), show("https://en.wikipedia.org/wiki/A_(b)"))
        // A labelled address keeps its own balanced parentheses, as a bare one does.
        assertEquals(listOf("x", "LINK:x=https://a.com/x(y)"), show("[x](https://a.com/x(y))"))
        assertEquals(listOf("see x.", "LINK:x=https://a.com/x(y)"), show("see [x](https://a.com/x(y))."))
        // Spaces or tabs may come around a labelled address, as CommonMark allows.
        assertEquals(listOf("x", "LINK:x=https://a.b"), show("[x]( https://a.b)"))
        assertEquals(listOf("x", "LINK:x=https://a.b"), show("[x](https://a.b )"))
        assertEquals(listOf("see x.", "LINK:x=https://a.com/x(y)"), show("see [x](\t https://a.com/x(y)\t )."))
    }

    @Test fun `only https addresses are links`() {
        assertEquals(listOf("see [the PR](http://a.b/c) now"), show("see [the PR](http://a.b/c) now"))
        assertEquals(listOf("at http://a.b/c."), show("at http://a.b/c."))
        assertEquals(listOf("(http://a.b)"), show("(http://a.b)"))
    }

    @Test(timeout = 1_000) fun `a long hostile message is shown quickly`() {
        val n = 200_000
        // Closing brackets after a bare link, each dropped from it in turn.
        val parens = inline("https://a.b" + ")".repeat(n))
        assertEquals(listOf(Span(0, 11, Style.LINK, "https://a.b")), parens.spans)
        // Labels opened and never closed, opened with nothing after, and addresses nested deep.
        assertEquals("[".repeat(n), inline("[".repeat(n)).text)
        assertEquals("[".repeat(n) + "](https://a.b", inline("[".repeat(n) + "](https://a.b").text)
        val nested = "[a](".repeat(n / 4) + "x" + ")".repeat(n / 4)
        assertEquals(nested, inline(nested).text)
        assertEquals("[".repeat(n - 1), inline("[".repeat(n) + "](https://a.b)").text)
        // Long runs of spaces around addresses.
        val spaced = "[a](" + " ".repeat(n / 2) + "https://a.b" + " ".repeat(n / 2)
        assertEquals(spaced, inline(spaced).text)
        val spacedNested = "[a]( ".repeat(n / 8) + "https://a.b" + " )".repeat(n / 8)
        assertEquals(listOf("https://a.b"), inline(spacedNested).spans.map { it.url })
    }

    @Test fun `markers left open, or not links, stay as written`() {
        assertEquals(listOf("**not closed"), show("**not closed"))
        assertEquals(listOf("*not closed"), show("*not closed"))
        assertEquals(listOf("`not closed"), show("`not closed"))
        assertEquals(listOf("2 * 3 * 4"), show("2 * 3 * 4"))
        assertEquals(listOf("** spaced **"), show("** spaced **"))
        assertEquals(listOf("****"), show("****"))
        assertEquals(listOf("``"), show("``"))
        assertEquals(listOf("[label](javascript:alert(1))"), show("[label](javascript:alert(1))"))
        // An address has no space inside it, nor a line break before it, and its own parentheses must be balanced.
        assertEquals(listOf("[x](https://a .b)", "LINK:https://a=https://a"), show("[x](https://a .b)"))
        assertEquals(listOf("[x](\nhttps://a.b)", "LINK:https://a.b=https://a.b"), show("[x](\nhttps://a.b)"))
        assertEquals(listOf("[x](https://a(b )", "LINK:https://a(b=https://a(b"), show("[x](https://a(b )"))
        // A label left open: the brackets stay as typed, and the address is still a link.
        assertEquals(listOf("[label](https://a.b", "LINK:https://a.b=https://a.b"), show("[label](https://a.b"))
        assertEquals(listOf("[label] (https://a.b)", "LINK:https://a.b=https://a.b"), show("[label] (https://a.b)"))
        assertEquals(listOf("https://"), show("https://"))
        assertEquals(listOf("xhttps://a.b"), show("xhttps://a.b"))
        assertEquals(listOf(""), show(""))
    }

    @Test fun `spans mix and nest`() {
        assertEquals(
            listOf("bold, italic, code and a link", "BOLD:bold", "ITALIC:italic", "CODE:code", "LINK:a link=https://x.y"),
            show("**bold**, *italic*, `code` and [a link](https://x.y)"),
        )
        assertEquals(listOf("a bold link", "LINK:a bold link=https://x.y", "BOLD:bold"), show("[a **bold** link](https://x.y)"))
        assertEquals(listOf("say *this* literally", "CODE:say *this* literally"), show("`say *this* literally`"))
        // Italic around bold doesn't pair up: the bold still shows, and no character is lost.
        assertEquals(listOf("*a b c*", "BOLD:b"), show("*a **b** c*"))
    }

    @Test fun `bare thread IDs are thread links, as on the web`() {
        val id = "th_01jq7zk3v9w2x4y6b8c0d1e2f3"
        assertEquals(listOf("see $id.", "THREAD:$id=$id"), show("see $id."))
        assertEquals(listOf("($id)", "THREAD:$id=$id"), show("($id)"))
        assertEquals(listOf(id, "THREAD:$id=$id"), show(id))
        assertEquals(listOf("$id, $id", "THREAD:$id=$id", "THREAD:$id=$id"), show("$id, $id"))
        assertEquals(listOf("in bold $id", "BOLD:in bold $id", "THREAD:$id=$id"), show("**in bold $id**"))
        // Not a whole word, the wrong length or case: plain text.
        assertEquals(listOf("x$id"), show("x$id"))
        assertEquals(listOf("_$id"), show("_$id"))
        assertEquals(listOf("${id}a"), show("${id}a"))
        assertEquals(listOf("${id}_"), show("${id}_"))
        assertEquals(listOf(id.dropLast(1)), show(id.dropLast(1)))
        assertEquals(listOf(id.uppercase()), show(id.uppercase()))
        assertEquals(listOf("th_01JQ7ZK3V9W2X4Y6B8C0D1E2F3"), show("th_01JQ7ZK3V9W2X4Y6B8C0D1E2F3"))
        // In a link's label it stays as written; a thread page's address is one link.
        assertEquals(listOf("open $id", "LINK:open $id=https://a.b"), show("[open $id](https://a.b)"))
        val url = "https://mue.example.com/t/$id"
        assertEquals(listOf(url, "LINK:$url=$url"), show(url))
    }

    @Test fun `thread IDs and links in code are still tappable`() {
        val id = "th_01jq7zk3v9w2x4y6b8c0d1e2f3"
        val url = "https://mue.example.com/t/$id"
        // The ways a lead writes a thread: in backticks, in brackets, in bold, inside a command, as a backticked page.
        assertEquals(listOf(id, "CODE:$id", "THREAD:$id=$id"), show("`$id`"))
        assertEquals(listOf("see ($id).", "CODE:$id", "THREAD:$id=$id"), show("see (`$id`)."))
        assertEquals(listOf(id, "BOLD:$id", "CODE:$id", "THREAD:$id=$id"), show("**`$id`**"))
        assertEquals(listOf("run mue thread $id now", "CODE:mue thread $id", "THREAD:$id=$id"), show("run `mue thread $id` now"))
        assertEquals(listOf("$id and $id", "CODE:$id and $id", "THREAD:$id=$id", "THREAD:$id=$id"), show("`$id and $id`"))
        assertEquals(listOf(url, "CODE:$url", "LINK:$url=$url"), show("`$url`"))
        assertEquals(listOf("open $url.", "CODE:open $url.", "LINK:$url=$url"), show("`open $url.`"))
        assertEquals(listOf("($url)", "CODE:($url)", "LINK:$url=$url"), show("`($url)`"))
        assertEquals(listOf("https://a.b/c", "CODE:https://a.b/c", "LINK:https://a.b/c=https://a.b/c"), show("`https://a.b/c`"))
        // Code with no thread or https link in it stays plain code; its markers stay as written.
        assertEquals(listOf("mue ready", "CODE:mue ready"), show("`mue ready`"))
        assertEquals(listOf("**$id**", "CODE:**$id**", "THREAD:$id=$id"), show("`**$id**`"))
        assertEquals(listOf("[x](https://a.b)", "CODE:[x](https://a.b)", "LINK:https://a.b=https://a.b"), show("`[x](https://a.b)`"))
        assertEquals(listOf("xhttps://a.b", "CODE:xhttps://a.b"), show("`xhttps://a.b`"))
        assertEquals(listOf("http://a.b", "CODE:http://a.b"), show("`http://a.b`"))
        assertEquals(listOf("https://", "CODE:https://"), show("`https://`"))
        assertEquals(listOf("x$id ${id}a ${id.dropLast(1)}", "CODE:x$id ${id}a ${id.dropLast(1)}"), show("`x$id ${id}a ${id.dropLast(1)}`"))
        // In a link's label, code is text: the label's own address is the one link.
        assertEquals(listOf(id, "LINK:$id=https://a.b", "CODE:$id"), show("[`$id`](https://a.b)"))
        assertEquals(listOf(url, "LINK:$url=https://a.b", "CODE:$url"), show("[`$url`](https://a.b)"))
        assertEquals(listOf("https://c.d", "LINK:https://c.d=https://a.b"), show("[https://c.d](https://a.b)"))
    }

    @Test(timeout = 1_000) fun `a long code span is shown quickly`() {
        val n = 200_000
        val id = "th_01jq7zk3v9w2x4y6b8c0d1e2f3"
        assertEquals(1 + n / 30, inline("`" + "$id ".repeat(n / 30) + "`").spans.size)
        assertEquals(1, inline("`" + "th_".repeat(n / 3) + "`").spans.size)
        assertEquals(2, inline("`https://" + "a".repeat(n) + ")".repeat(n) + "`").spans.size)
        assertEquals(1 + n / 10, inline("`" + "https://a ".repeat(n / 10) + "`").spans.size)
    }

    @Test(timeout = 1_000) fun `a long run of near thread IDs is shown quickly`() {
        val n = 200_000
        val id = "th_01jq7zk3v9w2x4y6b8c0d1e2f3"
        assertEquals(n / 30, inline("$id ".repeat(n / 30)).spans.size)
        assertEquals(emptyList<Span>(), inline("th_".repeat(n / 3)).spans)
        assertEquals(emptyList<Span>(), inline("th_" + "0".repeat(n)).spans)
        val label = "[" + "$id ".repeat(n / 30) + "](https://a.b)"
        assertEquals(1, inline(label).spans.size)
    }
}
