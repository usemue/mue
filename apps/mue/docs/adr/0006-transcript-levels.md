# 0006 · Transcript levels

Status: accepted

## Context

Retrospective workflows need a channel whose agent reviews finished runs on a schedule and
looks for loops, failed tool calls and workarounds. Until now Mue kept only a short render of each
run, built from T3's thread snapshot with `turnLimit=200`. T3 leaves out tool output in that
snapshot (`outputOmitted`), and long sessions lose their start. Once Mue settles a conversation,
T3 may drop it (`thread_not_found`), so Mue's copy is the only one left.

## Decision

- **A per-channel level.** `process.transcript: maximum | normal | none`. Like any `process` key it
  can come from an `extends` base, and it is part of the process fingerprint.
  - **`maximum` (default):** T3's own transcript (`GET /api/orchestration/threads/:id/transcript`).
    It holds every visible turn item, with command output and exit codes, tool input and output,
    reasoning and checkpoints, and has no turn limit.
  - **`normal`:** messages plus one line per tool step, last 200 turns, with each step line sent
    whole so the server scrubs it before any cut (no longer the earlier render, which cut it first).
  - **`none`:** no transcript. The summary is still stored, because continuations and prompts use it.
- **A sensitive tree keeps none**, whatever its level says (the earlier summary-only rule).
  A run is sensitive when its channel is, now or at the thread's pinned revision; otherwise its
  level is the pinned channel's. `runTranscript(active, pinned)` is that one rule, for the offer
  (`thread.sensitive` and `thread.transcript`) and the upload alike, so the wrapper never captures
  more than the server would keep.
  A stored summary's `sensitive` flag only turns on: a re-upload of the same claim keeps it if
  either upload was sensitive, so a retry never shows what an earlier upload hid.
- **The wrapper captures before it settles, and uploads in the background.**
  - At `maximum` it gzips T3's response to `$MUE_HOST_HOME/uploads/<claim>.json.gz` and queues it
    before the conversation is settled. `uploads.json` only points at the file, so a restart between
    fetch and upload still sends it.
  - The upload itself is never awaited by the heartbeat or by finishing a claim: a maximum upload
    can take minutes, and lease renewal, cancels and follow-ups for the other claims go on meanwhile.
    The maximum capture does not depend on the snapshot read that gives the normal text and the
    summary: if only that fails, the summary is the last agent message in T3's transcript.
  - If T3 refuses the transcript (over its 50 MiB cap, `thread_transcript_too_large`, or any other
    error), the wrapper uploads the normal text instead, with `level: normal`.
  - One flush runs at a time. An upload that landed leaves the queue (saved) before its file is
    deleted, so a crash in between leaves an orphan file, removed at the next start, and never a
    queue entry without its file. An entry whose file is gone anyway is dropped: sending a lower
    level would replace what the server already keeps.
  - The server refusing an upload for good (a 4xx other than 401, 408 or 429) is retried at once a
    level down (maximum → normal with its text, or none; normal → none), so the summary still lands
    for the next claim's `previous:`. `409 too_late` is dropped. A maximum upload the server fails
    (5xx) three times is lowered the same way: a failure that repeats is likely about its content.
  - We do not page through `/history`: it needs a cursor from the bounded snapshot and our own
    merging, for threads past 50 MiB.
- **The server stores the level actually kept.** It stores the lower of the uploaded level and the
  channel's level. A `level` that is present but not one of the three is refused (422 `bad_level`);
  only a body without one (an older wrapper) is read as normal with text, none without.
  - `session_summaries` gets `transcript_level` and `transcript_bytes` (the size kept when stored).
  - A `maximum` upload is decompressed (refused past 64 MiB) and checked: every item must be an
    object with unique positions, or the upload is refused (422 `bad_transcript`) before anything is
    written, so the transcript stored earlier survives. Item types Mue does not know are kept. The
    claim's scrubber runs over every string, keys included, so a secret value is caught even when
    JSON escaping changed its bytes. Every string, keys included, then loses NUL and lone surrogate
    halves (U+FFFD instead), which Postgres text and jsonb refuse; so do the summary and the text.
  - **The items are rows, not a blob.** Each item is a `run_items` row (claim, T3's position, type,
    status, start and end, title, tool name, exit code, input, output, text; other fields in `extra`,
    the projection's own in `source`), written in the summary's transaction. An upload replaces the
    claim's rows. Rows, because a transcript is data to keep, trim and query: retention can drop old
    output or whole items by age or size with a `delete` or `update`, a leaked value can be redacted
    in place, and a retro can ask SQL which commands failed, how often, in which channels, without
    unpacking every run. A gzipped blob allowed none of that without rewriting it whole.
  - Deleting rows or nulling a column later leaves the summary and the run listing as they were.
    The reader compares what the rows add up to (their text, `extra`, `source`, and one per row, so
    a row without text counts) with `transcript_bytes` and says "items trimmed".
  - **A continuation stores only what is new.** A claim continuing an earlier claim's T3
    conversation uploads the whole conversation; the server keeps only the items after the earlier
    claims' last stored position, so storage grows with the conversation, not with each run, and a
    count of items per run means that run. The reader names the earlier run that holds the start. If
    the earlier run's upload lands after the later one's, both keep the shared items.
  - When a channel allows `normal` but was sent `maximum`, the server keeps the normal level's own
    text from the items (messages and one line per tool step, last 200 turns, no tool output), the
    wrapper's render except that each step line is cut at 200 characters, after the scrub.
  - Rows from before levels read as `normal` when they have text, `none` otherwise.
- **Reading back keeps the earlier rule.** The raw transcript goes to the lineage owner and admins,
  and never to other readers of a sensitive tree. A retro agent that reads items therefore needs
  the admin role (or to own the lineages it reviews); without it, it gets summaries and levels.
  `src/domain/transcript.ts` renders items as text: messages, reasoning, then each tool call with its
  input, exit code and output. Long output is clipped unless `--full`. `mue transcript` and the web
  page `/runs/:claim/transcript` both use this render, and `--json` gives the items as rebuilt from
  the rows (`input`, `output` and `text` as text: a structured value as its JSON).
- **Discovery, not policy.** `GET /v1/runs` (`mue runs --since --channel --state`) lists ended
  claims the caller can read, with the stored level, newest first and at most 500 (narrow `--since`
  for older ones). `--state` is the thread's state now, not when the run ended. A `--channel` with
  nothing readable under it is not found, the same as one that does not exist. Mue does no ranking,
  sampling or scoring.

## Out of core

Retro channels, prompts, cadence, sampling, taxonomy and any automatic retro threads are workflow
config: `ops.schedules` and a prompt that calls `mue runs` and `mue transcript`. Retention and
pruning of large transcripts is a follow-up: SQL over `run_items`, informed by `transcript_bytes`.
