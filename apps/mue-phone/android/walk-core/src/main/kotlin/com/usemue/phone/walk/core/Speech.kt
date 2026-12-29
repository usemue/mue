package com.usemue.phone.walk.core

// Text for the ear. Mue posts are Markdown written for a screen, by agents that cite IDs, hashes, links and paths. Each
// pass below turns one kind of screen text into what a person would say instead, or into nothing: "a Mue thread", not
// a link's address or a thread ID spelled out letter by letter. Every pattern is anchored or bounded, so a long post is
// still cleaned at once, and no group repeats (Java's regex recurses once per repeat of a group: a long run overflows).

/** The tag on every spoken post, so a lead knows it may be misheard and asks back (as apps/mue-voice). */
const val SPOKEN_TAG = "_(Spoken by phone and transcribed; it may be misheard.)_"

private val M = setOf(RegexOption.MULTILINE)
private val I = setOf(RegexOption.IGNORE_CASE)

/** Put after a heading or a list item: a sentence ends there, once the line is clean (see [ends]). */
private const val END = '\u0001'
/** Put before the article of a noun said for an ID, link or file, so "the th_…" reads "the Mue thread" (see [articles]). */
private const val ART = '\u0002'

// ---- noise ---------------------------------------------------------------------------------------------------------

/** Mue's ID prefixes (apps/mue/src/domain/ids.ts); an ID is one with its ULID, a clip ID or a bare UUID. */
private const val PREFIXES = "th|ch|cl|mb|pj|tk|rq|qn|ss|et|ov|doc|hk|cf|cd|ms|ks|sg|fl|hs|ft"
private const val UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
/** A ULID as Mue writes it: 26 lowercase Crockford characters, so "doc_generation" or "ms_timestamps" is no ID. */
private const val ULID = "[0-9a-hjkmnp-tv-z]{26}"
private const val ID = "\\b(?:($PREFIXES)_$ULID|(clip)_(?:$UUID|$ULID)|$UUID)\\b"
private val IDS = Regex(ID)
private val NOUNS = mapOf(
    "th" to "a Mue thread", "fl" to "an attached file", "qn" to "a question", "cd" to "a config draft",
    "cf" to "a config revision", "cl" to "a run", "ms" to "a message", "ch" to "a channel", "pj" to "a project",
    "mb" to "a member", "doc" to "a document", "clip" to "a clip",
)

/** What a person says for an ID: "a Mue thread", "a question", "an item". */
private fun noun(id: MatchResult) = ART + (NOUNS[id.groupValues[1].ifEmpty { id.groupValues[2] }] ?: "an item")

/** Every ID as its noun, but one right after the word its noun ends in goes: "Thread th_…" is "Thread", not "Thread a Mue thread". */
private fun ids(s: String) = IDS.replace(s) { id ->
    val said = noun(id)
    val before = s.substring(maxOf(0, id.range.first - 32), id.range.first)
    val named = (before.endsWith(' ') || before.endsWith('\n')) && before.dropLast(1).takeLastWhile { it.isLetter() }.equals(said.substringAfterLast(' '), true)
    if (named) "" else said
}

/** A git hash: 7 to 64 lowercase hex characters with a digit and a letter, so no English word is one. */
private const val SHA = "\\b(?=[0-9a-f]{0,63}[0-9])(?=[0-9a-f]{0,63}[a-f])[0-9a-f]{7,64}\\b"
private const val COLOUR = "(?:#|\\b0x)(?=[0-9a-fA-F]{0,7}[a-fA-F])(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6})\\b"
/** A config revision: "@r5", or "r929" with at least two digits ("r2" alone is a name). */
private const val REVISION = "(?:@r\\d{1,7}|\\br\\d{2,7})\\b"
/** A `mue` command given an ID: "mue file fl_…". */
private const val COMMAND = "\\bmue [a-z][a-z-]{0,30} (?:$ID)"

/** Words a parenthetical made only of noise leaves behind: then all of it goes. */
private val FILLER = setOf("or", "and", "see", "at", "in", "on", "via", "from", "by", "commit", "id", "ids", "also")
private val NOISE = listOf(
    Regex("(?:\\bor )?$COMMAND[^,;]*"),
    IDS,
    Regex("(?: ?@ ?|\\bat |\\bcommit )?$SHA"),
    Regex(REVISION),
    Regex(COLOUR),
)

private val LINK_ONLY = Regex(" ?$ART[A-Za-z ]{1,40}")

/**
 * "(th_…)", "(or mue file fl_…)" and a link said twice ("thread th_… (https://…/t/th_…)") go; "(th_…, 7.7 MB)" keeps
 * "(7.7 MB)". One that goes right before a word leaves a space: "foo (th_…)bar" is "foo bar".
 */
private fun parenthetical(m: MatchResult): String {
    val inside = m.groupValues[1]
    val gone = if (m.groupValues[2].isEmpty()) "" else " "
    if (LINK_ONLY.matches(inside)) return gone
    val quiet = NOISE.fold(inside) { s, r -> r.replace(s, "") }
    if (quiet == inside) return m.value
    val words = quiet.split(Regex("[^\\p{L}\\p{N}]+")).filter { it.isNotEmpty() && it.lowercase() !in FILLER }
    val kept = quiet.trim(' ', ',', ';', ':', '·', '—', '–', '-', '>', '→', '⟶', '↔')
    return if (words.isEmpty()) gone else m.value.substringBefore('(') + "(" + kept + ")"
}

// ---- links ---------------------------------------------------------------------------------------------------------

private val THREAD_URL = Regex("^(?:https?://[^/\\s]+)?/t/th_", I)
private val PLAYGROUND_URL = Regex("^https?://mue-playground[^/\\s]*\\.vercel\\.app", I)
private val GITHUB_URL = Regex("^https?://(?:www\\.)?github\\.com/[^/\\s]+/[^/\\s]+/(pull|issues|commit)/(\\w+)", I)

/** What a person says for a link: where it goes, never its address. */
private fun link(url: String): String {
    val github = GITHUB_URL.find(url)?.groupValues
    return when {
        THREAD_URL.containsMatchIn(url) -> "${ART}a Mue thread"
        PLAYGROUND_URL.containsMatchIn(url) -> "${ART}a playground preview"
        github?.get(1) == "pull" -> "PR ${github[2]}"
        github?.get(1) == "issues" -> "issue ${github[2]}"
        github != null -> "${ART}a GitHub commit"
        else -> "${ART}a link"
    }
}

private val URL_LIKE = Regex("^(?:https?://|www\\.)\\S+$", I)
private val ID_ONLY = Regex("^$ID$")

/** A Markdown link: its label, unless the label is an address or an ID. */
private fun labelled(m: MatchResult): String {
    val label = m.groupValues[1].replace("`", "").trim()
    val id = ID_ONLY.find(label)
    return when {
        URL_LIKE.matches(label) -> link(m.groupValues[2].trim().ifEmpty { label })
        id != null -> noun(id)
        else -> m.groupValues[1]
    }
}

/** A bare address: what it is, with the sentence's own punctuation after it kept. */
private fun bare(m: MatchResult): String {
    val text = m.value
    val opened = text.count { it == '(' }
    var closed = text.count { it == ')' }
    var end = text.length
    // One pass back from the end: a ")" that closes a "(" in the address is the address's own.
    while (end > 0 && text[end - 1] in ".,;:!?)]'\"*_") {
        if (text[end - 1] == ')') {
            if (opened >= closed) break
            closed--
        }
        end--
    }
    return link(text.substring(0, end)) + text.substring(end)
}

// ---- files and paths -----------------------------------------------------------------------------------------------

private fun words(s: String) = s.replace(Regex("[-_]+"), " ").trim()

/** "mue-walk-11f1a160.apk" → "the Mue walk APK". */
private fun apk(m: MatchResult) = ART + "the " + words(m.groupValues[1]).replace(Regex("\\bmue\\b"), "Mue") + " APK"

/** First folders of a path, so "mue/my-work" reads as a path and not as "mue or my work". */
private val ROOTS = setOf(
    "mue", "apps", "packages", "docs", "src", "scripts", "e2e", "android", "web", "server", "test", "tests", "lib",
    "var", "tmp", "home", "usr", "etc", "deploy", "playground", "iterate", "explore", "our-work", "my-work",
)
private val WORD = Regex("[A-Za-z][A-Za-z0-9]*")
private val NUMBER = Regex("\\d+(?:\\.\\d+)?")
private val EXTENSION = Regex("[^.]\\.[A-Za-z][A-Za-z0-9]{0,5}$")
private val DOTFILE = Regex("^\\.(?=[A-Za-z])")

/**
 * A word with slashes: "5/5" → "5 of 5", "PR/APK" → "PR or APK", "#mue/our-work/implement" → "mue our work implement",
 * "apps/mue/src/web/markdown.ts" → "markdown.ts".
 */
private fun path(m: MatchResult): String {
    val (lead, body, slash) = m.destructured
    // "./", "/.", "~/.." and "../.." name no folder a person would say: "../" is the parent folder, the rest is
    // nothing. Dots with no slash ("...") are punctuation, kept.
    if (body.trim('.', '/').isEmpty() && '/' in lead + body + slash) {
        return if (lead.isEmpty() && body == "..") "the parent folder" else ""
    }
    val all = body.trimEnd('.')
    val raw = all.split('/').filter { it.isNotEmpty() }
    if (raw.size < 2 && (lead.isEmpty() || lead == "#") && slash.isEmpty()) return DOTFILE.replace(m.value, "dot ")
    return said(lead, raw.filter { it.trim('.').isNotEmpty() }) + body.substring(all.length)
}

private fun said(lead: String, parts: List<String>): String {
    val last = parts.last()
    return when {
        lead.isEmpty() && parts.size == 2 && parts.all { NUMBER.matches(it) } -> "${parts[0]} of ${parts[1]}"
        lead.isEmpty() && parts.map { it.lowercase() } == listOf("and", "or") -> "and or"
        lead != "#" && EXTENSION.containsMatchIn(last) -> last
        lead.isEmpty() && parts.size > 1 && parts[0].lowercase() !in ROOTS && parts.all { WORD.matches(it) } ->
            parts.dropLast(1).joinToString(", ") + " or " + last
        else -> parts.joinToString(" ") { words(DOTFILE.replace(it, "dot ")) }
    }
}

// ---- sentences -----------------------------------------------------------------------------------------------------

private const val DETERMINERS = "a|an|the|this|these|those|its|your|my|our|their|his|her|each|every|another|any|no"
/** Words between a determiner and a noun that end its phrase instead: "this is th_…" is "this is a Mue thread". */
private const val NOT_ADJECTIVES = "is|are|was|were|be|been|has|have|had|will|would|can|could|should|may|might|must|do|does|did|" +
    "to|of|in|on|at|for|from|with|by|and|or|as|into|than|then|that|which|who"

/**
 * "the [a] Mue thread" → "the Mue thread", "the fresh [the] Mue walk APK" → "the fresh Mue walk APK", "a [an] attached
 * file" → "an attached file".
 */
private fun articles(s: String) = s
    .replace(Regex("\\b($DETERMINERS) ((?!(?:$NOT_ADJECTIVES) )[\\w-]{1,30} )?$ART(a|an|the) ", I)) { m ->
        val (theirs, between, mine) = m.destructured
        if (between.isEmpty() && theirs.lowercase() in setOf("a", "an") && mine != "the") "$mine " else "$theirs $between"
    }
    .replace(ART.toString(), "")

/** A heading or list item ends a sentence, unless it already does. */
private fun ends(s: String) = s
    .replace(Regex("([.!?:;…][\"')\\]]?)[ $END]*$END"), "$1")
    .replace(Regex("[ $END]*$END"), ".")

private fun polish(s: String) = s
    .replace(Regex("\\( ?[,;:.·-]{0,9} ?\\)|\\[ ?]"), "")
    .replace(Regex("~{2,}"), "")
    .replace("( ", "(")
    .replace(Regex(" +([.,;:!?)])"), "$1")
    .replace(Regex(",[ ,]*,"), ",")
    .replace(Regex("[,;:] ?([.!?])"), "$1")
    .replace(Regex("(?<!\\.)\\.\\.(?!\\.)"), ".")
    .replace(Regex("([.!?]) ?[,;:]"), "$1")
    .replace(Regex("^[ ,;:.!?]+"), "")
    .replace(Regex(" {2,}"), " ")
    .trim()

/** What "per" may come before in "5/day" or "100/s": a unit, so "PR 281/main" or "3/Feb" is no rate. */
private const val UNITS = "s|secs?|seconds?|mins?|minutes?|h|hrs?|hours?|days?|wk|weeks?|mo|months?|yr|years?|reqs?|" +
    "requests?|runs?|calls?|users?|seats?|tokens?"
private val UNIT = mapOf(
    "s" to "second", "sec" to "second", "secs" to "second", "min" to "minute", "mins" to "minute", "h" to "hour",
    "hr" to "hour", "hrs" to "hour", "wk" to "week", "mo" to "month", "yr" to "year", "req" to "request",
    "reqs" to "request",
)

/** Markdown → plain sentences a voice can read, as a person would say them. */
fun speakable(markdown: String): String = markdown
    .replace(Regex("[$END$ART]"), "")
    .replace(Regex("[ \\t\\u00a0]+"), " ")
    // Blocks: code and tables are left out; a heading or list item is a sentence.
    .replace(Regex("```[\\s\\S]*?(```|$)"), " (code left out) ")
    .replace(Regex("^ ?\\|.*\\| ?$", M), " ")
    .replace(Regex("^ ?#{1,6} (.*)$", M), "$1 $END")
    .replace(Regex("^ ?> ?", M), "")
    .replace(Regex("^ ?[-*_]{3,} ?$", M), "")
    .replace(Regex("^ ?(?:[-*+]|\\d{1,9}[.)]) (.*)$", M), "$1 $END")
    .replace(Regex("\\\\(?=[!-/:-@\\[-`{-~])"), "")
    .replace(Regex("<([A-Za-z][\\w -]{0,30})>"), "$1")
    .replace(Regex("<((?:https?://|www\\.)[^<>\\s]{1,2000})>", I), "$1")
    // Links: said for where they go.
    .replace(Regex("!\\[[^\\[\\]\\n]{0,500}]\\([^()\\n]{0,2000}\\)"), " ")
    .replace(Regex("\\[([^\\[\\]\\n]{1,500})]\\(([^()\\n]{0,2000})\\)"), ::labelled)
    .replace(Regex("`([^`\\n]*)`"), "$1")
    .replace("`", "")
    .replace(Regex("\\b(?:https?://|www\\.|mue\\.usemue\\.com/)[^\\s<>\"'`]+", I), ::bare)
    // Builds and files.
    .replace(Regex("(?:\\bversion |\\bv|\\b)(\\d{1,4}\\.\\d{1,4}\\.\\d{1,4})\\+[0-9a-f]{6,64}\\b"), "version $1")
    .replace(Regex("\\b(?=[\\w*…-]{0,110}\\.apk\\b)([a-z][a-z0-9-]{0,40}?)(?:-(?:[0-9a-f]{6,64}|\\*|…))?\\.apk\\b"), ::apk)
    .replace(Regex("(?<![\\w.~/-])(?:~?/)?(?:[\\w.-]{1,80}/){0,20}([\\w-]{1,80})\\.md\\b")) { "${ART}the ${words(it.groupValues[1])} doc" }
    .replace(Regex("\\b([\\w-]{1,80}\\.[A-Za-z]{1,6}):\\d{1,6}(?:-\\d{1,6})?\\b"), "$1")
    // IDs, hashes, revisions and colours: gone from a parenthetical, a noun (or nothing) in a sentence.
    .replace(Regex(" ?\\(([^()\\n]{1,400})\\)(?=(\\w?))"), ::parenthetical)
    .replace(Regex(COMMAND)) { it.value.substringBeforeLast(' ') }
    .let(::ids)
    .replace(Regex("\\bcommit $SHA"), "${ART}a commit")
    .replace(Regex("(?: ?@ ?| at | )?$SHA"), "")
    .replace(Regex("@r\\d{1,7}\\b"), "")
    .replace(Regex("\\br(\\d{2,7})\\b"), "revision $1")
    .replace(Regex(COLOUR), "")
    .replace(Regex("(?<![\\w.~/#-])[\\w.-]{1,80}/([\\w.-]{1,80})#(\\d{1,7})\\b")) { "${words(it.groupValues[1])} number ${it.groupValues[2]}" }
    .replace(Regex("/\\*{1,2}(?![\\w*])"), "/")
    .replace(Regex("(?<![\\w&#/])#\\d{1,7}(?:/#\\d{1,7}){1,20}\\b")) { m ->
        val numbers = m.value.split('/').map { it.drop(1) }
        numbers.dropLast(1).joinToString(", ") + " and " + numbers.last()
    }
    .replace(Regex("\\b24/7\\b"), "around the clock")
    .replace(Regex("\\bw/o\\b", I), "without")
    .replace(Regex("\\bi/o\\b", I), "I O")
    .replace(Regex("(?<![\\w.$/])(\\$?\\d[\\d,.]{0,15}%?)/($UNITS)\\b", I)) { m ->
        val unit = m.groupValues[2]
        "${m.groupValues[1]} per ${UNIT[unit.lowercase()] ?: unit}"
    }
    .replace(Regex("(?<=^|\\s)\\.\\.(?=\\s|$)"), "the parent folder")
    .replace(Regex("(?<![\\w.~/#-])(#|~?/)?([\\w.-]{1,80}(?:/[\\w.-]{1,80}){0,20})(/?)"), ::path)
    // Names: snake_case, @handles, --flags.
    .replace(Regex("(?<=[A-Za-z0-9])_(?=[A-Za-z0-9])"), " ")
    .replace(Regex("(?<![\\w.@])@([A-Za-z0-9][\\w-]{0,60})")) { words(it.groupValues[1]) }
    .replace(Regex("(?<![\\w-])--(?=[a-z])"), "")
    // Emphasis, and any marker left alone.
    .replace(Regex("(?<=\\d) \\* (?=\\d)"), " times ")
    .replace(Regex("(\\*\\*|__|\\*|_|~~)(?=\\S)([^\\n]{0,300}?\\S)\\1"), "$2")
    .replace(Regex("(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])"), "")
    .replace("*", "")
    // Symbols and shorthand.
    .replace(Regex("\\b(PRs?|issues?|pull requests?) #(\\d{1,7})\\b", I), "$1 $2")
    .replace(Regex("(?<![\\w&#])#(\\d{1,7})\\b"), "number $1")
    .replace(Regex(" ?(?:↔|<->) ?"), " and ")
    .replace(Regex(" ?(?:→|⟶|-{1,3}>|=>) ?"), " to ")
    .replace(Regex("(?<=\\d)–(?=\\d)"), " to ")
    .replace(Regex(" ?[—–·] ?| - | -- | / "), ", ")
    .replace(Regex(" ?×(?=[\"'”’])"), " times")
    .replace(Regex(" ?× ?"), " times ")
    .replace(Regex("\\b(\\d{1,6})x\\b"), "$1 times")
    .replace(Regex("~ ?(?=\\d)"), "about ")
    .replace(Regex("\\b1 ?mins?\\b"), "1 minute")
    .replace(Regex("\\b(\\d{1,6}) ?mins?\\b"), "$1 minutes")
    .replace(Regex("\\b(\\d{1,6}) ?ms\\b"), "$1 milliseconds")
    .replace(Regex("\\b1 ?s\\b"), "1 second")
    .replace(Regex("\\b(?!(?<=['’]|\\b(?i:early|late|mid)[- ]|\\b(?i:in) the )[1-9]0s\\b)(\\d{1,3}(?:\\.\\d{1,3})?) ?s\\b"), "$1 seconds")
    .replace(Regex("\\b1 ?h\\b"), "1 hour")
    .replace(Regex("\\b(\\d{1,3}) ?h\\b"), "$1 hours")
    .replace(Regex("\\bvs\\b\\.?"), "versus")
    // Paragraphs: one line each, each sentence ended.
    .split(Regex("\\n\\s*\\n"))
    .map { polish(articles(ends(it.replace(Regex("\\s+"), " ")))) }
    .filter { it.isNotEmpty() && it != "(code left out)" }
    .joinToString("\n\n")
