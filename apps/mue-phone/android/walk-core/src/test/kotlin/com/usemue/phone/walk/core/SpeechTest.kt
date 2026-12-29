package com.usemue.phone.walk.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** `speakable`: a lead's Markdown post as a person would read it aloud. */
class SpeechTest {
    private val thread = "th_01jq7zk3v9w2x4y6b8c0d1e2f3"
    private val file = "fl_01jr5hn8t0p6s2m4g7a9k3e1w5"

    private fun says(expected: String, markdown: String) = assertEquals(markdown, expected, speakable(markdown))

    // ---- links -------------------------------------------------------------------------------------------------------

    @Test fun `links are said for where they go, and the sentence keeps its punctuation`() {
        says("See a Mue thread.", "See https://mue.example.com/t/$thread.")
        says("Read it, then reply.", "Read it (https://mue.example.com/t/$thread), then reply.")
        says("Preview: a playground preview!", "Preview: https://mue-playground-git-tides-example.vercel.app/voice?state=a!")
        says("Merged PR 42, closing issue 12.", "Merged https://github.com/example/harbour/pull/42, closing https://github.com/example/harbour/issues/12.")
        says("Fixed in a GitHub commit.", "Fixed in https://github.com/example/harbour/commit/9f8e7d6c5b4a30.")
        says("More (see a link).", "More (see https://example.com/a_b?c=d).")
        says("the Mue thread is ready", "the https://mue.example.com/t/$thread is ready")
        says("Is it a link?", "Is it https://example.com?")
        says("see a link.", "see https://example.com/path_(x).")
        says("a link", "<https://x.y/z>")
    }

    @Test fun `a Markdown link says its label, unless the label is an address or an ID`() {
        says("the PR, a Mue thread and a Mue thread", "[the PR](https://github.com/x/y/pull/9), [https://mue.example.com/t/$thread](https://mue.example.com/t/$thread) and [`$thread`](/t/$thread)")
        says("PR 9 and a link", "[https://github.com/x/y/pull/9](https://github.com/x/y/pull/9) and [www.example.com](https://www.example.com)")
    }

    // ---- IDs ---------------------------------------------------------------------------------------------------------

    @Test fun `every Mue ID is a noun`() {
        val nouns = mapOf(
            "th" to "a Mue thread", "fl" to "an attached file", "qn" to "a question", "cd" to "a config draft",
            "cf" to "a config revision", "cl" to "a run", "ms" to "a message", "ch" to "a channel", "pj" to "a project",
            "mb" to "a member", "doc" to "a document",
        ) + listOf("tk", "rq", "ss", "et", "ov", "hk", "ks", "sg", "hs", "ft").associateWith { "an item" }
        assertEquals(21, nouns.size)
        for ((prefix, noun) in nouns) says("See $noun now.", "See ${prefix}_01jr5hn8t0p6s2m4g7a9k3e1w5 now.")
        says("See an item and a clip.", "See 0c3a59f4-7f2e-4d43-9a71-2f6b1c2d3e4f and clip_0c3a59f4-7f2e-4d43-9a71-2f6b1c2d3e4f.")
    }

    @Test fun `an ID after an article does not double it`() {
        says("the Mue thread failed; an attached file came in on a Mue thread", "the $thread failed; a $file came in on a $thread")
        says("this question", "this qn_01jr5hn8t0p6s2m4g7a9k3e1w5")
        says("This is a Mue thread.", "This is $thread.")
    }

    @Test fun `an ID on the next line after the word for it says nothing more`() {
        says("The thread failed.", "The thread\n$thread failed.")
    }

    @Test fun `an ID right after the word for it says nothing more`() {
        says("Thread is done, see the question.", "Thread $thread is done, see the question qn_01jr5hn8t0p6s2m4g7a9k3e1w5.")
        says("Config draft proposed to admins.", "3. **Config draft `cd_01jr5hn8t0p6s2m4g7a9k3e1w5` (`qn_01jr5hn8t0p6s2m4g7a9k3e1w5`)** proposed to admins.")
    }

    @Test fun `only a 26-character ULID after a prefix is an ID`() {
        says("doc generation, ms timestamps and ss configuration", "doc_generation, ms_timestamps and ss_configuration")
    }

    @Test fun `a parenthetical of IDs, hashes and commands goes, a mixed one keeps its words`() {
        says("Opus review is running.", "Opus review ($thread) is running.")
        says("grab it from a Mue thread.", "grab it from $thread (or `mue file $file`).")
        says("Done.", "Done (mue file $file) (r317) (#0084FF) (9f8e7d6c) (cl_01js2db6x8v4c0q7y9f3r5t1m6).")
        says("The APK (7.7 MB, 5 of 5 checks ok) is up (PR 42).", "The APK ($thread, 7.7 MB, 5/5 checks ok) is up (PR #42 @ 1a2b3c4d).")
        says("run mue thread to read it", "run `mue thread $thread` to read it")
        says("(rounds=1)", "(`rounds=1` → `$thread`)")
    }

    @Test fun `a dropped parenthetical inside emphasis leaves no marker`() {
        says("Opus review is running now.", "**Opus review ($thread)** is running now.")
        says("APK is ready.", "**APK (`mue file $file`)** is ready.")
        says("see now", "*see ($thread)* now")
    }

    // ---- builds, files and names -------------------------------------------------------------------------------------

    @Test fun `builds, hashes, colours and revisions`() {
        says("Built version 0.1.0 today, version 0.2.0 tomorrow", "Built 0.1.0+4d5e6f7a8b9 today, v0.2.0+4d5e6f7a8b9 tomorrow")
        says("Install the Mue walk APK, not the Mue phone probe APK.", "Install `mue-walk-1a2b3c4d.apk`, not mue-phone-probe-1a2b3c4d.apk.")
        says("It attaches the fresh Mue walk APK.", "It attaches the fresh `mue-walk-*.apk`.")
        says("PR 42 merged.", "PR 42 @ 1a2b3c4d merged at 9f8e7d6c.")
        says("Pushed a commit to main, the commit is green", "Pushed commit 9f8e7d6c5b4a30 to main, the commit 9f8e7d6c is green")
        says("The facade decided 1234567 deadbeef", "The facade decided 1234567 deadbeef")
        says("the blue accent. Blue.", "the blue (#0084FF) accent. Blue 0xFF0084FF.")
        says("updated it today, see revision 317", "updated it @r317 today (r318), see `r317`")
    }

    @Test fun `paths, channels and line numbers read as words`() {
        says("in markdown.ts.", "in `apps/mue/src/web/markdown.ts:4-13`.")
        says("into the tide table doc, then the README doc", "into `docs/trials/tide-table.md`, then README.md")
        says("under apps mue phone android walk", "under `apps/mue-phone/android/walk`")
        says("Ticketed into mue my work implement and mue explore mock.", "Ticketed into `#mue/my-work/implement` and `mue/explore/mock`.")
        says("skip apps mue with a slash, on my work", "skip `apps/mue/` with a slash, on `my-work/*`")
        says("closed harbour playground number 100", "closed `example/harbour-playground#100`")
        says("15G dot codex, and dot env", "15G ~/.codex, and .env")
    }

    @Test fun `a path of dots never throws`() {
        for (dots in listOf("./", "../", "/.", "~/..", ".../")) speakable(dots).let(::assertSayable)
        says("Run it from the repo root.", "Run it from the repo root (`./`).")
        says("Then cd the parent folder and retry.", "Then `cd ../` and retry.")
        says("cd then", "cd ../.. then")
        says("Use the parent folder for parent.", "Use `..` for parent.")
        says("so... then", "so... then")
    }

    @Test fun `snake_case, handles and flags`() {
        says("delegate task in limit hold with max concurrent", "`delegate_task` in limit_hold with max_concurrent")
        says("robin laptop and robin desk, mail a@b.co", "`@robin-laptop` and @robin-desk, mail a@b.co")
        says("pass project tide-table", "pass `--project tide-table`")
    }

    // ---- sentences ---------------------------------------------------------------------------------------------------

    @Test fun `headings and list items end a sentence`() {
        says("Status. first item. second item! third. fourth:\n\nAfter.", "# Status\n- first item\n- second item!\n1. third\n2) fourth:\n\nAfter.")
        says("Done. Text follows", "## Done\nText follows")
        says("real.", "- ($thread)\n- real")
        says("Fresh: a link. last (ok).", "Fresh:\n* https://x.y/z\n+ last (ok)")
    }

    @Test fun `emphasis leaves nothing behind`() {
        says("bold with code inside and italic and it and gone", "**bold with `code` inside** and _italic_ and *it* and ~~gone~~")
        says("unclosed and lone", "**unclosed and _lone")
        says("kept intact (all 24 states)", "**kept intact at `5c6d7e8f`** (all 24 states)")
        says("Hi\n\n(Spoken by phone and transcribed; it may be misheard.)", "Hi\n\n$SPOKEN_TAG")
    }

    @Test fun `symbols and shorthand`() {
        says("PR 42 and issue 12 and number 7", "PR #42 and issue #12 and #7")
        says("council to mock, A to B, web and phone", "`council` → `mock`, A -> B, web ↔ phone")
        says("fast, really, yes, done", "fast — really – yes · done")
        says("lines 4 to 13", "lines 4–13")
        says("3 times and 2 times, 5 times 3", "3× and 2x, 5 * 3")
        says("about 18 minutes in, 1 minute, 30 seconds, 1 second, 250 milliseconds, 2 hours", "~18 min in, 1 min, 30s, 1 s, 250ms, 2h")
        says("5 of 5 and 64 of 64", "5/5 and 64/64")
        says("PR or APK, Talk or Skip, keep or cut, Sonnet or Opus, unit, e2e or build, and or", "PR/APK, Talk/Skip, keep/cut, Sonnet/Opus, unit/e2e/build, and/or")
        says("signal versus noise, from other project", "signal vs noise, from \\<other project\\>")
        says("PRs 103, 104 and 106, and 7 and 8", "PRs #103/#104/#106, and #7/#8")
        says("around the clock, without it, I O, the '90s, the 5 seconds wait, r2 and \$5", "24/7, w/o it, i/o, the '90s, the 5s wait, r2 and $5")
        says("\$5 per month, 100 per day, 50% per day, 20 per second, 3 per hour", "\$5/month, 100/day, 50%/day, 20/s, 3/hr")
        says("PR 42 main, 3 Feb, 1 N", "PR 42/main, 3/Feb, 1/N")
        says("foo bar, \"3 times\" into", "foo ($thread)bar, \"3×\" into")
        says("A, B, 24 states times 4 sizes", "A / B, 24 states × 4 sizes")
    }

    @Test fun `a number of seconds is no decade`() {
        says("the 30 seconds timeout, after the 60 seconds wait", "the 30s timeout, after the 60s wait")
        says("10-20 seconds, the 5-30 seconds window", "10-20s, the 5-30s window")
        says("the '90s, the mid-90s, the late 80s, early-70s", "the '90s, the mid-90s, the late 80s, early-70s")
        says("Back in the 90s it took 5 seconds.", "Back in the 90s it took 5s.")
    }

    @Test fun `punctuation is tidied`() {
        says("Done.", "Done ().")
        says("Done.", "Done .")
        says("Done.", "Done..")
        says("Wait...", "Wait...")
        says("ok.", "ok,.")
    }

    @Test fun `code, tables and images are left out`() {
        says("Before (code left out)\n\nAfter", "Before\n```\ncode\n```\n\n| a | b |\n|---|---|\n\n![pic](https://x/y.png) After")
        says("Text", "```\nx\n```\n\nText")
        says("Start (code left out)", "Start\n```kotlin\nnever closed")
    }

    // ---- whole posts -------------------------------------------------------------------------------------------------

    /** Nothing a voice would spell out or read as a symbol. */
    private fun assertSayable(text: String) {
        val left = listOf(
            Regex("\\b(?:th|ch|cl|mb|pj|tk|rq|qn|ss|et|ov|doc|hk|cf|cd|ms|ks|sg|fl|hs|ft)_\\w"),
            Regex("https?://|www\\."),
            Regex("\\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\\b"),
            Regex("[`*_#\\\\<>→↔—\\u0001\\u0002]"),
            Regex("\\w/\\w"),
            Regex("\\.apk\\b"),
            Regex(" [.,;:!?]|\\.\\.(?!\\.)|\\(\\s*\\)"),
            Regex(" / |×"),
        ).flatMap { r -> r.findAll(text).map { it.value }.toList() }
        assertTrue("left in: $left\n$text", left.isEmpty())
    }

    @Test fun `a lead's posts read naturally`() {
        val spoken = POSTS.map(::speakable)
        spoken.forEach(::assertSayable)
        assertEquals(
            "Fresh tide table APK just built and passed QA first shot (PR 42, 31 unit tests, two-harbour E2E, Markdown fuzzing, and verified on an API 36 emulator):\n\n" +
                "APK (pre-merge, ready to try now): the harbour tides APK (4.2 MB, signed, 6 of 6 checks ok), grab it from a Mue thread. " +
                "Design review is running now, I'll ping you again if review triggers a fix or once it merges to main.",
            spoken[0],
        )
        assertEquals(
            "That makes the comparison far clearer, added it right into the tide table doc as the main question for the trial week.\n\n" +
                "When we run the first Paper or Screen lock-keeper trial at the harbour, we'll judge it plainly against a straight print table hand-out across four concrete axes in the tide table doc: " +
                "Accuracy versus delay: did the shared chart, High or Low updates, second readings, and rounding catch real errors with fewer false alarms or late notices than printed sheets? " +
                "Cost & effort: exact minutes and paper spent on each update (readings, radio calls, walks or waits, second-reader checks). " +
                "Multi-lock, winter upside: where the live table actually wins over printed sheets (spanning multiple locks or basins, saved history + weather notes, live level caps, alarm or resume, enforced sign-off). " +
                "Honest keep or cut call: which steps paid for themselves and which ones to drop in week 2.",
            spoken[1],
        )
        assertEquals(
            "In active implementation right now on a Mue thread (robin laptop picked it back up at 7:45 AM after the network came back, about 25 minutes in). " +
                "Its plan covers the full tide screen plus your refinements (all basins in the first Today panel, ToolbarHidden removing the \"Harbour tides\" title bar, tight vertical layout, grouped readings, rendered notes, and the single bottom search box).\n\n" +
                "No PR or APK yet, it'll open the draft PR and trigger the APK step once its unit, e2e or build checks pass. I'll ping you as soon as the APK drops.",
            spoken[2],
        )
        assertEquals(
            "Found it, nothing was lost!\n\n" +
                "It was Night mode, Lantern colours in a panel, dark theme (S7, Round 3), thread. You clicked Drop a few minutes ago, so Compare closed harbour playground number 100, but kept the branch proposal night mode lantern colours intact (all 12 states times 3 sizes, 208 of 208 checks, and all 4 design reviews still intact).\n\n" +
                "Two lines to bring it right back (run in order as robin, since the thread is untagged in mue playground and PR 100 is on GitHub):\n\n" +
                "gh pr reopen 100 brings PR 100 and its preview right back. mue rework (cleaner than reopen so the accidental Drop answer isn't sitting in the thread) starts a fresh Round 3 Compare and drops the Choose A, Refine again, Drop ask right back into Needs me. (Optional: mue tag new-thread-id tide-table on the ID rework prints if you want me to track and manage it going forward.)",
            spoken[3],
        )
        assertEquals(
            "The dark theme overhaul (PR 42) just merged to main and its final signed APK is ready to install:\n\n" +
                "Merged APK: the harbour tides APK (4.2 MB, 6 of 6 checks ok), grab it from a Mue thread. Includes the review fixes on top of the pre-merge build: per-basin alarm notes, lock-switch target guard, and HTTPS-only chart links.\n\n" +
                "I also just launched the offline table overhaul right on top of merged main in a Mue thread (all 9 basin prefixes and codes, Mue thread URLs, playground previews, GitHub PR, issue or commit links, build hashes, APK hashes, hex colours, CLI hints, paths, symbols, and proper pauses between bullets and headings). I'll ping you with the fresh APK once it builds.",
            spoken[4],
        )
    }

    @Test fun `a long or hostile post is cleaned at once`() {
        val hostile = listOf(
            "*a ".repeat(50_000), "[".repeat(100_000), "-".repeat(100_000), "_a ".repeat(50_000), "(".repeat(100_000),
            "a/".repeat(50_000), "th_".repeat(30_000), "`".repeat(100_000), "~".repeat(100_000), "a".repeat(200_000),
            "0123abc".repeat(30_000), " ".repeat(200_000), "\n".repeat(200_000), "https://x/" + "a".repeat(200_000),
            "#".repeat(100_000), "- ".repeat(100_000), "1".repeat(200_000), "a.".repeat(100_000), "a-".repeat(100_000),
            "@".repeat(100_000), "<a".repeat(50_000), "*".repeat(100_000), "**a ".repeat(40_000), "— ".repeat(100_000),
            ", ".repeat(100_000), "- ($thread)\n".repeat(20_000), "[a](".repeat(50_000), "a/a.".repeat(50_000),
            "https://x/" + ")".repeat(200_000), "https://x/" + ".".repeat(200_000), "see https://x/(" + ")".repeat(200_000),
            POSTS.joinToString("\n\n").repeat(40),
        )
        for (text in hostile) {
            val start = System.nanoTime()
            speakable(text)
            val ms = (System.nanoTime() - start) / 1_000_000
            assertTrue("${ms}ms on ${text.take(20)}… (${text.length} chars)", ms < 3_000)
        }
    }

    @Test fun `any text is said without throwing or leaving a marker`() {
        // Random text over the characters the passes key on, a real ID and an address: the grammar must hold for every
        // input, not just the posts above (a project title goes through here too).
        val tokens = "ab_th01mx /#*()[]`\\.:-@~>\n|→×!?,".map { it.toString() } + thread + "https://x/a_(b)"
        val random = java.util.Random(20261207)
        val left = Regex("[*\u0001\u0002]|~~|(?<!\\S)_|_(?!\\S)")
        repeat(100_000) {
            val text = buildString { repeat(1 + random.nextInt(24)) { append(tokens[random.nextInt(tokens.size)]) } }
            val spoken = try {
                speakable(text)
            } catch (e: Exception) {
                throw AssertionError("threw on ${text.debug()}", e)
            }
            assertTrue("${left.find(spoken)?.value?.debug()} left in ${spoken.debug()} from ${text.debug()}", left.find(spoken) == null)
        }
    }

    private fun String.debug() = "\"" + replace("\n", "\\n").replace("\u0001", "<END>").replace("\u0002", "<ART>") + "\""

    private companion object {
        /** Whole posts in the shape lead agents write them, invented for this test: no real post, ID, handle or repository. */
        val POSTS = listOf(
            """
Fresh tide table APK just built and **passed QA first shot** (PR #42 @ `1a2b3c4d` — 31 unit tests, two-harbour E2E, Markdown fuzzing, and verified on an API 36 emulator):

- **APK (pre-merge, ready to try now):** `harbour-tides-1a2b3c4d.apk` (4.2 MB, signed, 6/6 checks ok) — grab it from th_01jq7zk3v9w2x4y6b8c0d1e2f3 (or `mue file fl_01jr5hn8t0p6s2m4g7a9k3e1w5`).
- **Design review** (th_01js2db6x8v4c0q7y9f3r5t1m6) is running now — I'll ping you again if review triggers a fix or once it merges to `main`.
            """,
            """
That makes the comparison far clearer — added it right into `docs/trials/tide-table.md` (`r317`) as the main question for the trial week.

When we run the first Paper/Screen lock-keeper trial at the harbour, we'll judge it plainly against a straight `print_table` hand-out across four concrete axes in `docs/iterate/tide-table.md`:
1. **Accuracy vs delay:** did the shared chart, `High`/`Low` updates, second readings, and rounding catch real errors with fewer false alarms/late notices than printed sheets?
2. **Cost & effort:** exact minutes and paper spent on each update (readings, radio calls, walks/waits, second-reader checks).
3. **Multi-lock / winter upside:** where the live table actually wins over printed sheets (spanning multiple locks/basins, saved history + weather notes, live level caps/alarm/resume, enforced sign-off).
4. **Honest keep/cut call:** which steps paid for themselves and which ones to drop in week 2.
            """,
            """
In active implementation right now on th_01jq7zk3v9w2x4y6b8c0d1e2f3 (`@robin-laptop` picked it back up at 7:45 AM after the network came back, ~25 min in). Its plan covers the full tide screen plus your refinements (all basins in the first `Today` panel, `ToolbarHidden` removing the "Harbour tides" title bar, tight vertical layout, grouped readings, rendered notes, and the single bottom search box).

No PR/APK yet — it'll open the draft PR and trigger the APK step once its unit/e2e/build checks pass. I'll ping you as soon as the APK drops.
            """,
            """
Found it — nothing was lost!

It was **Night mode / Lantern colours in a panel, dark theme (S7, Round 3)** — thread `th_01jr5hn8t0p6s2m4g7a9k3e1w5` (https://mue.example.com/t/th_01jr5hn8t0p6s2m4g7a9k3e1w5). You clicked **`Drop`** a few minutes ago, so Compare closed **`example/harbour-playground#100`**, **but kept the branch `proposal/night-mode/lantern-colours` intact at `5c6d7e8f`** (all 12 states × 3 sizes, 208/208 checks, and all 4 design reviews still intact).

Two lines to bring it right back (run in order as `@robin`, since the thread is untagged in `mue/playground` and PR #100 is on GitHub):

```sh
gh pr reopen 100 -R example/harbour-playground --comment "Reopened — dropped by mistake."
mue rework th_01jr5hn8t0p6s2m4g7a9k3e1w5
```

- `gh pr reopen 100` brings PR #100 and its preview right back.
- `mue rework` (cleaner than `reopen` so the accidental `Drop` answer isn't sitting in the thread) starts a fresh Round 3 Compare and drops the `Choose A / Refine again / Drop` ask right back into **Needs me**.
- *(Optional: `mue tag <new-thread-id> tide-table` on the ID `rework` prints if you want me to track and manage it going forward.)*
            """,
            """
The dark theme overhaul (PR 42) just **merged to `main`** and its final signed APK is ready to install:

- **Merged APK:** `harbour-tides-9f8e7d6c.apk` (4.2 MB, 6 of 6 checks ok) — grab it from th_01js2db6x8v4c0q7y9f3r5t1m6 (or `mue file fl_01jq7zk3v9w2x4y6b8c0d1e2f3`). Includes the review fixes on top of the pre-merge build: per-basin alarm notes, lock-switch target guard, and HTTPS-only chart links.

I also just launched the **offline table overhaul** right on top of merged `main` in th_01jq7zk3v9w2x4y6b8c0d1e2f3 (all 9 basin prefixes and codes, Mue thread URLs, playground previews, GitHub PR/issue/commit links, build hashes, APK hashes, hex colours, CLI hints, paths, symbols, and proper pauses between bullets and headings). I'll ping you with the fresh APK once it builds.
            """,
        )
    }
}
