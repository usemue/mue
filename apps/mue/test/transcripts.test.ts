// Transcript levels (ADR 0006) on the server: what an upload stores at the channel's level, how a
// maximum transcript is scrubbed and read back, and the run list a retro workflow chooses from.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Actor } from "../src/domain/access.ts";
import { clip, missingTranscript, renderNormal, renderTranscript, summaryOf, transcriptNotes } from "../src/domain/transcript.ts";
import { T3 } from "../src/host/t3.ts";
import { loaded } from "../src/web/resource.ts";
import { createSession } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { deliverSecrets, scrubForClaim, setSecret } from "../src/server/secrets.ts";
import { getTranscript, listRuns, putTranscript } from "../src/server/transcripts.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const IMPLEMENT = "channels/dev/implement/channel.yaml";
// Quote, newline and backslash: JSON-escaped in the uploaded text, so a plain text replace would miss it.
const VALUE = 'dk"live\nvalue\\x';

let e: TestEnv;
let ada: Actor;
let hostId: string;
const merge = async (files: Record<string, string>) => {
  const d = await createDraft(e.ctx, ada.memberId, files, "test");
  await mergeDraft(e.ctx, ada, d.id, d.version, d.diff_hash);
};
beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  e = await testEnv();
  ada = e.actor("ada");
  hostId = e.snap.byHandle.get("claude")!;
  const snap = await active(e.ctx);
  await merge({
    "secrets.yaml": "deploy-key:\n  delivery: env\n  agent_visible: true\n  grants: { use: [member:claude], reveal: [member:claude, member:ada], edit: [member:ada] }\n",
    [IMPLEMENT]: snap.files[IMPLEMENT]!.replace("  run: {", "  secrets: [deploy-key]\n  run: {").replace("access:\n  grants:", "access:\n  secrets: [deploy-key]\n  grants:").replace("max_concurrent: 2", "max_concurrent: 50"),
  });
  await setSecret(e.ctx, ada, "deploy-key", VALUE);
  await e.sql`insert into hosts (member_id, adverts) values (${hostId}, ${e.sql.json({ workspaces: ["monorepo"], capacity: 50, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})`;
});
afterAll(() => e.close());

/** A dev/implement thread offered to and activated by claude; the offer as sent to the wrapper. */
async function run(title: string) {
  const th = await w.postRoot(e.ctx, ada, "dev/implement", { title, body: "" });
  const o = (await w.offer(e.ctx, hostId, th.id))!;
  await w.hostClaimActivate(e.ctx, hostId, o.claim_id);
  return o;
}

/** What the wrapper uploads for a maximum transcript: T3's response, gzipped and base64-encoded. */
const itemsGz = (items: unknown[]) => gzipSync(JSON.stringify({ threadId: "t3", title: "t", updatedAt: "2026-11-06T00:00:00Z", items })).toString("base64");
const ITEMS = [
  { position: 0, visibility: "local", sourceThreadId: "t3", sourceItemId: "i0", item: { type: "user_message", text: "deploy it" } },
  { position: 1, visibility: "local", sourceThreadId: "t3", sourceItemId: "i1", item: { type: "command_execution", input: "./deploy", output: `using key ${VALUE}\nTOOL-OUTPUT`, exitCode: 1 } },
  { position: 2, visibility: "local", sourceThreadId: "t3", sourceItemId: "i2", item: { type: "assistant_message", text: "Deploy failed." } },
];
const row = async (claimId: string) => (await e.sql<{ transcript: string | null; transcript_level: string; transcript_bytes: number | null }[]>`
  select transcript, transcript_level, transcript_bytes from session_summaries where claim_id = ${claimId}`)[0]!;
const items = async (claimId: string) => [...await e.sql<{ position: number; type: string; exit_code: number | null; input: string | null; output: string | null; text: string | null }[]>`
  select position, type, exit_code, input, output, text from run_items where claim_id = ${claimId} order by position`];

test("a channel with no transcript key offers and stores maximum: tool output kept, JSON-escaped secret values scrubbed", async () => {
  const o = await run("deploy");
  expect(o.thread.transcript).toBe("maximum");
  const put = await putTranscript(e.ctx, hostId, o.claim_id, { summary: "Deploy failed.", level: "maximum", items_gz: itemsGz(ITEMS) });
  expect(put.level).toBe("maximum");
  const r = await row(o.claim_id);
  expect(r.transcript_level).toBe("maximum");
  expect(r.transcript).toBeNull();
  // One row per item, at T3's position, the command's fields in their columns.
  const rows = await items(o.claim_id);
  expect(rows.map((x) => [x.position, x.type])).toEqual([[0, "user_message"], [1, "command_execution"], [2, "assistant_message"]]);
  expect(rows[1]).toMatchObject({ input: "./deploy", exit_code: 1, output: "using key [secret:deploy-key]\nTOOL-OUTPUT" });
  expect(r.transcript_bytes).toBeGreaterThan(0);
  const all = JSON.stringify(await e.sql`select * from run_items where claim_id = ${o.claim_id}`);
  expect(all).not.toContain("dk\\\"live");
  expect(all).not.toContain("live\\nvalue");

  // Read back: the lineage owner (and admins) get the items; the render shows the tool call.
  const got = await getTranscript(e.ctx, ada, o.claim_id);
  expect(got.level).toBe("maximum");
  const text = renderTranscript(got.items as never);
  expect(text).toContain("### command (exit 1)");
  expect(text).toContain("./deploy");
  expect(text).toContain("using key [secret:deploy-key]\nTOOL-OUTPUT");
  expect(text.indexOf("deploy it")).toBeLessThan(text.indexOf("Deploy failed."));
  // Another member who can read the thread gets the summary and level, not the raw transcript.
  const other = await getTranscript(e.ctx, e.actor("codex"), o.claim_id);
  expect(other).toMatchObject({ summary: "Deploy failed.", level: "maximum", items: null, transcript: null });
});

test("normal stores the text as today; none and an older wrapper without a level are summary-only or normal", async () => {
  const a = await run("normal");
  expect((await putTranscript(e.ctx, hostId, a.claim_id, { summary: "s", level: "normal", transcript: `## agent\n\nkey ${VALUE}` })).level).toBe("normal");
  expect(await row(a.claim_id)).toMatchObject({ transcript_level: "normal", transcript: "## agent\n\nkey [secret:deploy-key]" });
  expect(await items(a.claim_id)).toEqual([]);
  const b = await run("none");
  expect((await putTranscript(e.ctx, hostId, b.claim_id, { summary: "s", level: "none" })).level).toBe("none");
  expect(await row(b.claim_id)).toMatchObject({ transcript_level: "none", transcript: null });
  const c = await run("old wrapper");
  expect((await putTranscript(e.ctx, hostId, c.claim_id, { summary: "s", transcript: "## agent\n\nhi" })).level).toBe("normal");
});

test("the channel's level caps what is stored: normal keeps text from a maximum upload; a sensitive tree keeps none", async () => {
  const snap = await active(e.ctx);
  await merge({ [IMPLEMENT]: snap.files[IMPLEMENT]!.replace("process:\n", "process:\n  transcript: normal\n") });
  const n = await run("capped");
  expect(n.thread.transcript).toBe("normal");
  expect((await putTranscript(e.ctx, hostId, n.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz(ITEMS) })).level).toBe("normal");
  const r = await row(n.claim_id);
  expect(await items(n.claim_id)).toEqual([]);
  // The normal level's own text: messages and one line per tool step, no tool output.
  expect(r.transcript).toBe("## prompt\n\ndeploy it\n\n- command_execution: \n\n## agent\n\nDeploy failed.");

  // Back to the default for the tests below.
  const s2 = await active(e.ctx);
  await merge({ [IMPLEMENT]: s2.files[IMPLEMENT]!.replace("  transcript: normal\n", "") });

  // A sensitive tree keeps the summary only, even when it says maximum.
  await merge({ "channels/vault/channel.yaml": [
    "schema: 1", "id: ch_vault", "title: Vault", "process:", "  transcript: maximum",
    "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }",
    "  exits:", "    give_up: { kind: fail }", "ops:", "  agents: [claude]", "access:", "  sensitive: true", "  grants:", "    work: [member:claude]", "",
  ].join("\n") });
  const th = await w.postRoot(e.ctx, ada, "vault", { title: "sensitive", body: "" });
  const s = (await w.offer(e.ctx, hostId, th.id))!;
  expect(s.thread.transcript).toBe("none");
  expect((await putTranscript(e.ctx, hostId, s.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz(ITEMS) })).level).toBe("none");
  expect(await row(s.claim_id)).toMatchObject({ transcript_level: "none", transcript: null });
  expect(await items(s.claim_id)).toEqual([]);
});

test("a malformed maximum upload is refused", async () => {
  const o = await run("bad upload");
  const refused = await putTranscript(e.ctx, hostId, o.claim_id, { summary: "s", level: "maximum", items_gz: "not gzip" }).then(() => "ok", (x) => x.code);
  expect(refused).toBe("bad_transcript");
});

test("runs lists ended claims by time, channel subtree and state, with the stored level", async () => {
  const o = await run("listed");
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz(ITEMS) });
  await w.exitThread(e.ctx, { memberId: hostId, sessionKind: "claim", claimId: o.claim_id }, o.thread.id, { exit: "give_up", reason: "test" });
  const runs = await listRuns(e.ctx, ada, { since: "7d", channel: "dev" });
  const mine = runs.find((r) => r.claim === o.claim_id);
  expect(mine).toMatchObject({ thread: o.thread.id, channel: "dev/implement", state: "failed", exit: "give_up", member: "claude", transcript: "maximum", model: null });
  expect(mine!.transcript_bytes).toBeGreaterThan(0);
  expect((await listRuns(e.ctx, ada, { since: "7d", channel: "ops" })).some((r) => r.claim === o.claim_id)).toBe(false);
  expect((await listRuns(e.ctx, ada, { since: "7d", state: "settled" })).some((r) => r.claim === o.claim_id)).toBe(false);
  expect((await listRuns(e.ctx, ada, { since: new Date(Date.now() + 60_000).toISOString() })).length).toBe(0);
  expect(await listRuns(e.ctx, ada, { state: "open" }).then(() => "ok", (x) => x.code)).toBe("bad_state");
  expect(await listRuns(e.ctx, ada, { channel: "nope" }).then(() => "ok", (x) => x.code)).toBe("not_found");
});

test("the HTTP routes: a host uploads gzipped items, the owner reads them back and lists the run", async () => {
  const o = await run("over http");
  const app = buildApp(e.ctx);
  const host = await createSession(e.ctx, hostId, "host");
  const owner = await createSession(e.ctx, ada.memberId, "cli");
  const req = (method: string, path: string, token: string, body?: unknown) => app.fetch(new Request(`http://test${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(body ? { "idempotency-key": crypto.randomUUID() } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  }));
  expect((await req("PUT", `/v1/claims/${o.claim_id}/transcript`, host, { summary: "s", level: "maximum", items_gz: itemsGz(ITEMS) })).status).toBe(200);
  const got = (await (await req("GET", `/v1/claims/${o.claim_id}/transcript`, owner)).json()) as { level: string; items: unknown[] };
  expect(got.level).toBe("maximum");
  expect(renderTranscript(got.items as never)).toContain("TOOL-OUTPUT");
  await w.exitThread(e.ctx, { memberId: hostId, sessionKind: "claim", claimId: o.claim_id }, o.thread.id, { exit: "give_up", reason: "test" });
  const runs = (await (await req("GET", "/v1/runs?since=7d&channel=dev", owner)).json()) as { claim: string; transcript: string }[];
  expect(runs.find((r) => r.claim === o.claim_id)?.transcript).toBe("maximum");
});

test("long tool output is clipped by default and whole with full", () => {
  const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  expect(clip(long, false)).toContain("line 39");
  expect(clip(long, false)).not.toContain("line 40");
  expect(clip(long, false)).toContain("--full for everything");
  expect(clip(long, true)).toBe(long);
  expect(clip("short", false)).toBe("short");
  const text = renderTranscript([{ position: 0, item: { type: "dynamic_tool", toolName: "mcp__x", input: { q: 1 }, output: long } }]);
  expect(text).toContain("### tool mcp__x");
  expect(text).not.toContain("line 99");
  expect(renderTranscript([{ position: 0, item: { type: "dynamic_tool", toolName: "mcp__x", input: {}, output: long } }], { full: true })).toContain("line 99");
});

const code = (p: Promise<unknown>) => p.then(() => "ok", (x) => x.code);
const stored = (claimId: string) => getTranscript(e.ctx, ada, claimId);

test("a re-upload replaces the claim's rows", async () => {
  const o = await run("re-upload");
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "first", level: "maximum", items_gz: itemsGz(ITEMS) });
  expect(await items(o.claim_id)).toHaveLength(3);
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "second", level: "maximum", items_gz: itemsGz([ITEMS[2]]) });
  expect((await items(o.claim_id)).map((x) => x.position)).toEqual([2]);
  expect((await stored(o.claim_id)).summary).toBe("second");
  // Down to normal: the rows go.
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "third", level: "normal", transcript: "## agent\n\nhi" });
  expect(await items(o.claim_id)).toEqual([]);
});

test("rows trimmed in SQL: the summary and the run listing stay, and the reader says the items were trimmed", async () => {
  const o = await run("trimmed");
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "Deploy failed.", level: "maximum", items_gz: itemsGz(ITEMS) });
  await w.exitThread(e.ctx, { memberId: hostId, sessionKind: "claim", claimId: o.claim_id }, o.thread.id, { exit: "give_up", reason: "test" });
  const whole = await stored(o.claim_id);
  expect(whole).toMatchObject({ level: "maximum", trimmed: false, continues: null });
  expect(transcriptNotes(whole)).toEqual([]);

  // Retention nulls the command's output.
  await e.sql`update run_items set output = null where claim_id = ${o.claim_id} and type = 'command_execution'`;
  const nulled = await stored(o.claim_id);
  expect(nulled).toMatchObject({ summary: "Deploy failed.", level: "maximum", trimmed: true });
  const text = renderTranscript(nulled.items!);
  expect(text).toContain("./deploy");
  expect(text).not.toContain("TOOL-OUTPUT");
  expect(transcriptNotes(nulled).join(" ")).toContain("Items trimmed");

  // Then deletes every row.
  await e.sql`delete from run_items where claim_id = ${o.claim_id}`;
  const gone = await stored(o.claim_id);
  expect(gone).toMatchObject({ summary: "Deploy failed.", level: "maximum", items: [], trimmed: true });
  expect(renderTranscript(gone.items!)).toBe("");
  expect(missingTranscript(gone)).toContain("Items trimmed");
  const listed = (await listRuns(e.ctx, ada, { since: "7d", channel: "dev" })).find((r) => r.claim === o.claim_id);
  expect(listed).toMatchObject({ transcript: "maximum", state: "failed" });
});

test("a continuation of the same T3 conversation stores only the items after the earlier claim's", async () => {
  const a = await run("continued");
  await e.sql`update claims set t3_thread_id = 'conv-1', status = 'ended', ended_at = now(), end_reason = 'parked' where id = ${a.claim_id}`;
  await putTranscript(e.ctx, hostId, a.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz(ITEMS) });
  const b = "cl_continuation_b";
  await e.sql`insert into claims (id, thread_id, channel_id, member_id, host_id, kind, status, t3_thread_id, created_at, ended_at, end_reason)
    select ${b}, thread_id, channel_id, member_id, host_id, kind, 'ended', 'conv-1', now() + interval '1 second', now(), 'exited' from claims where id = ${a.claim_id}`;
  const more = [...ITEMS, { position: 3, visibility: "local", sourceThreadId: "t3", sourceItemId: "i3", item: { type: "user_message", text: "try again" } }, { position: 4, visibility: "local", sourceThreadId: "t3", sourceItemId: "i4", item: { type: "assistant_message", text: "Deployed." } }];
  await putTranscript(e.ctx, hostId, b, { summary: "Deployed.", level: "maximum", items_gz: itemsGz(more) });
  expect((await items(a.claim_id)).map((x) => x.position)).toEqual([0, 1, 2]);
  expect((await items(b)).map((x) => x.position)).toEqual([3, 4]);
  const got = await stored(b);
  expect(got).toMatchObject({ continues: a.claim_id, trimmed: false });
  expect(transcriptNotes(got)[0]).toContain(a.claim_id);
  expect(renderTranscript(got.items!)).toBe("## prompt\n\ntry again\n\n## agent\n\nDeployed.");
});

test("QA-180-01: a non-object item is refused before anything is written; drifted and unknown types are kept and render", async () => {
  const o = await run("malformed");
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "kept", level: "maximum", items_gz: itemsGz(ITEMS) });
  for (const bad of [[null], [1], ["x"], [[]], [{ position: 0, item: "text" }], [{ position: 0, item: { type: "x" } }, { position: 0, item: { type: "y" } }]]) {
    expect(await code(putTranscript(e.ctx, hostId, o.claim_id, { summary: "lost", level: "maximum", items_gz: itemsGz(bad) }))).toBe("bad_transcript");
  }
  expect((await stored(o.claim_id)).summary).toBe("kept");
  expect(await items(o.claim_id)).toHaveLength(3);

  const drifted = [
    { position: 0, item: { type: "file_search", patterns: "*.ts" } },
    { position: 1, item: { type: "todo_list", steps: { text: "one" } } },
    { position: 2, item: { type: "checkpoint", files: "a.ts" } },
    { position: 3, item: { type: "error", failure: "boom" } },
    { position: 4, item: { type: "command_execution", input: ["bun", "test"], output: { lines: 2 }, exitCode: "1", startedAt: "not a date" } },
    { position: 5, item: { type: "brand_new_tool", title: "kept", nested: { a: [1, "\u0000x"] } } },
    { position: 6, item: { type: 7 } },
  ];
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "drifted", level: "maximum", items_gz: itemsGz(drifted) });
  const got = await stored(o.claim_id);
  expect(got.items).toHaveLength(7);
  const text = renderTranscript(got.items!);
  expect(text).toContain("### file search: *.ts");
  expect(text).toContain("### todo");
  expect(text).toContain("- checkpoint: 0 files");
  expect(text).toContain("### error: boom");
  expect(text).toContain("### command (exit 1)");
  expect(text).toContain("- brand_new_tool: kept");
  // A field kept outside its column comes back as it was sent.
  const cmd = (got.items![4] as { item: Record<string, unknown> }).item;
  expect(cmd).toMatchObject({ exitCode: "1", startedAt: "not a date" });
  expect((got.items![6] as { item: Record<string, unknown> }).item["type"]).toBe(7);
  // The same upload where the channel keeps normal renders too.
  const snap = await active(e.ctx);
  await merge({ [IMPLEMENT]: snap.files[IMPLEMENT]!.replace("process:\n", "process:\n  transcript: normal\n") });
  const n = await run("drifted normal");
  expect((await putTranscript(e.ctx, hostId, n.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz(drifted) })).level).toBe("normal");
  expect(await code(putTranscript(e.ctx, hostId, n.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz([null]) }))).toBe("bad_transcript");
  expect((await row(n.claim_id)).transcript).toContain("- brand_new_tool: kept");
  const s2 = await active(e.ctx);
  await merge({ [IMPLEMENT]: s2.files[IMPLEMENT]!.replace("  transcript: normal\n", "") });
});

test("QA-180-01: the renderer never throws on rows edited in SQL or drifted from T3's shapes", () => {
  const odd = [null, 3, "x", [], { position: 1, item: null }, { position: 2, item: { type: "todo_list", steps: [null, "loose", { status: "completed", text: "done" }] } },
    { position: 3, item: { type: "file_search", pattern: ["a", "b"] } }, { position: 4, item: { type: "subagent", prompt: { p: 1 }, result: 2 } }, { position: 5 }];
  const text = renderTranscript(odd as never);
  expect(text).toContain("- [x] done");
  expect(text).toContain("- loose");
  expect(text).toContain("### file search: a, b");
  expect(() => renderTranscript(null as never)).not.toThrow();
  expect(() => renderNormal(odd as never)).not.toThrow();
});

test("QA-180-02: a level that is present but invalid is refused and leaves the stored transcript as it was", async () => {
  const o = await run("bad level");
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "kept", level: "maximum", items_gz: itemsGz(ITEMS) });
  for (const level of ["verbose", "MAXIMUM", "", 3, null, true, { v: 1 }]) {
    expect(await code(putTranscript(e.ctx, hostId, o.claim_id, { summary: "lost", level, transcript: "x" }))).toBe("bad_level");
  }
  expect(await row(o.claim_id)).toMatchObject({ transcript_level: "maximum" });
  expect((await stored(o.claim_id)).summary).toBe("kept");
  expect(await items(o.claim_id)).toHaveLength(3);
  // A retry with a valid level still lands.
  expect((await putTranscript(e.ctx, hostId, o.claim_id, { summary: "retried", level: "maximum", items_gz: itemsGz(ITEMS) })).level).toBe("maximum");
});

test("the clamp to normal equals the wrapper's normal render of the same conversation", async () => {
  const at = (n: number) => `2026-11-06T10:00:0${n}.000Z`;
  const t3Items = [
    { position: 0, item: { type: "user_message", text: "run the tests", runId: "r1", startedAt: at(0) } },
    { position: 1, item: { type: "command_execution", title: "bun test", input: "bun test", output: "TOOL-OUTPUT 3 failed", exitCode: 1, runId: "r1", startedAt: at(1) } },
    { position: 2, item: { type: "file_change", title: "src/a.ts", diffStr: "+fix", runId: "r1", startedAt: at(2) } },
    { position: 3, item: { type: "assistant_message", text: "Fixed.", runId: "r1", startedAt: at(3) } },
  ];
  // The wrapper's snapshot of the same conversation: messages apart, every turn item with its time.
  const t3 = new T3("http://t3.test", "token");
  t3.http = (async () => ({ projection: {
    messages: [{ role: "user", text: "run the tests", createdAt: at(0) }, { role: "assistant", text: "Fixed.", createdAt: at(3) }],
    turnItems: t3Items.map((x) => x.item),
  } })) as never;
  const wrapper = (await t3.transcript("conv")).text;

  const snap = await active(e.ctx);
  await merge({ [IMPLEMENT]: snap.files[IMPLEMENT]!.replace("process:\n", "process:\n  transcript: normal\n") });
  const o = await run("clamped");
  expect((await putTranscript(e.ctx, hostId, o.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz(t3Items) })).level).toBe("normal");
  const kept = (await row(o.claim_id)).transcript!;
  expect(kept).toBe(wrapper);
  expect(kept).not.toContain("TOOL-OUTPUT");
  expect(kept).not.toContain("exit");
  const s2 = await active(e.ctx);
  await merge({ [IMPLEMENT]: s2.files[IMPLEMENT]!.replace("  transcript: normal\n", "") });
});

test("the normal render keeps the last 200 turns", () => {
  const many = Array.from({ length: 205 }, (_, i) => ({ position: i, item: { type: "assistant_message", text: `turn ${i}`, runId: `r${i}` } }));
  const text = renderNormal(many);
  expect(text).not.toContain("turn 4\n");
  expect(text.startsWith("## agent\n\nturn 5")).toBe(true);
  expect(text).toContain("turn 204");
});

test("runs: a channel path the caller cannot read is not found, like one that does not exist", async () => {
  await merge({ "channels/hidden/channel.yaml": "schema: 1\nid: ch_01transcripthidden0000000000\ntitle: Hidden\naccess:\n  restricted: true\n  grants:\n    work: [member:claude]\n" });
  const codex = e.actor("codex");
  const hidden = await code(listRuns(e.ctx, codex, { channel: "hidden" }));
  const missing = await code(listRuns(e.ctx, codex, { channel: "no-such-channel" }));
  expect(hidden).toBe("not_found");
  expect(missing).toBe("not_found");
  // The same error, word for word.
  const msg = (p: Promise<unknown>) => p.then(() => "ok", (x) => JSON.stringify([x.status, x.code, x.message]));
  expect(await msg(listRuns(e.ctx, codex, { channel: "hidden" }))).toBe(await msg(listRuns(e.ctx, codex, { channel: "no-such-channel" })));
  // Ada can read it: an empty list, not an error.
  expect(await listRuns(e.ctx, ada, { channel: "hidden" })).toEqual([]);
});

test("the transcript page's reader: a refused transcript is a message, not a thrown read", () => {
  const failed = Object.assign(() => { throw new Error("not_found"); }, { error: new Error("not_found") });
  expect(loaded(failed)).toBeUndefined();
  const ok = Object.assign(() => ({ level: "maximum" }), { error: undefined });
  expect(loaded(ok)).toEqual({ level: "maximum" });
  // What a reader without access to a kept transcript is told, and a run that kept none.
  expect(missingTranscript({ level: "maximum", items: null, transcript: null })).toBe("The full transcript is limited to the lineage owner and admins.");
  expect(missingTranscript({ level: "normal", items: null, transcript: null })).toBe("The full transcript is limited to the lineage owner and admins.");
  expect(missingTranscript({ level: "none", items: null, transcript: null })).toBe("Only the summary was kept for this run.");
});

test("lone surrogate halves in values and keys are stored as U+FFFD: the upload lands with its summary", async () => {
  const o = await run("half an emoji");
  const app = buildApp(e.ctx);
  const host = await createSession(e.ctx, hostId, "host");
  const half = [
    { position: 0, visibility: "local", sourceThreadId: "t3", sourceItemId: "i\ud83d", "src\udc00key": 1,
      item: { type: "file_change", fileName: "a.ts", diffStr: "+ emoji \ud83d", "bad\ud83dkey": "v", whole: "😀" } },
    { position: 1, visibility: "local", sourceThreadId: "t3", sourceItemId: "i1", item: { type: "assistant_message", text: "cut \udc00 here" } },
  ];
  const res = await app.fetch(new Request(`http://test/v1/claims/${o.claim_id}/transcript`, {
    method: "PUT", headers: { authorization: `Bearer ${host}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify({ summary: "sum \ud83d\u0000", level: "maximum", items_gz: itemsGz(half) }),
  }));
  expect(res.status).toBe(200);
  const [s] = await e.sql<{ summary: string; transcript_level: string }[]>`select summary, transcript_level from session_summaries where claim_id = ${o.claim_id}`;
  expect(s).toEqual({ summary: "sum ��", transcript_level: "maximum" });
  const got = (await stored(o.claim_id)).items as { sourceItemId: string; [k: string]: unknown; item: Record<string, unknown> }[];
  expect(got[0]!.sourceItemId).toBe("i�");
  expect(got[0]!["src�key"]).toBe(1);
  expect(got[0]!.item).toMatchObject({ diffStr: "+ emoji �", "bad�key": "v", whole: "😀" });
  expect(got[1]!.item["text"]).toBe("cut � here");

  // The normal level's text, sent or clamped from a maximum one, is made storable the same way.
  const n = await run("half an emoji, normal");
  expect((await putTranscript(e.ctx, hostId, n.claim_id, { summary: "s", level: "normal", transcript: "a\u0000b \ud83d" })).level).toBe("normal");
  expect((await row(n.claim_id)).transcript).toBe("a�b �");
});

/** A channel (`ch_<id>`, path `<id>`) whose runs keep maximum, sensitive or not. */
const pinChannel = (id: string, sensitive: boolean) => ({ [`channels/${id}/channel.yaml`]: [
  "schema: 1", `id: ch_${id}`, `title: ${id}`, "process:", "  transcript: maximum",
  "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }",
  "  exits:", "    give_up: { kind: fail }", "ops:", "  agents: [claude]", "access:", ...(sensitive ? ["  sensitive: true"] : []), "  grants:", "    work: [member:claude]", "",
].join("\n") });

test("the offer keeps none when the pinned or the active channel is sensitive, as the upload does", async () => {
  // Sensitive when the thread was posted (its pin), not any more.
  await merge(pinChannel("pinsens", true));
  const a = await w.postRoot(e.ctx, ada, "pinsens", { title: "pinned sensitive", body: "" });
  await merge(pinChannel("pinsens", false));
  const oa = (await w.offer(e.ctx, hostId, a.id))!;
  expect(oa.thread).toMatchObject({ sensitive: true, transcript: "none" });
  expect((await putTranscript(e.ctx, hostId, oa.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz(ITEMS) })).level).toBe("none");

  // The converse: not sensitive at the pin, sensitive now.
  await merge(pinChannel("actsens", false));
  const b = await w.postRoot(e.ctx, ada, "actsens", { title: "active sensitive", body: "" });
  await merge(pinChannel("actsens", true));
  const ob = (await w.offer(e.ctx, hostId, b.id))!;
  expect(ob.thread).toMatchObject({ sensitive: true, transcript: "none" });
  expect((await putTranscript(e.ctx, hostId, ob.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz(ITEMS) })).level).toBe("none");
});

test("deleting a row with no text still reads as trimmed", async () => {
  const o = await run("no text");
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz([
    { position: 0, item: { type: "dynamic_tool", toolName: "tool" } },
    { position: 1, item: { type: "assistant_message", text: "done" } },
  ]) });
  expect((await stored(o.claim_id)).trimmed).toBe(false);
  await e.sql`delete from run_items where claim_id = ${o.claim_id} and type = 'dynamic_tool'`;
  expect((await stored(o.claim_id)).trimmed).toBe(true);
});

test("sec-transcripts-reupload-sensitivity: a re-upload after the channel turned sensitive hides the summary; the flag never turns off", async () => {
  await merge({ ...pinChannel("resens", false), "people/members/bea.yaml": "id: mb_bea\nname: Bea\nkind: human\nrole: admin\nteams: [people]\n" });
  const th = await w.postRoot(e.ctx, ada, "resens", { title: "re-upload sensitive", body: "" });
  const o = (await w.offer(e.ctx, hostId, th.id))!;
  expect((await putTranscript(e.ctx, hostId, o.claim_id, { summary: "first", level: "maximum", items_gz: itemsGz(ITEMS) })).level).toBe("maximum");
  expect(await items(o.claim_id)).toHaveLength(3);
  // The owner's revision makes the active channel sensitive; the thread stays pinned to the old one.
  await merge(pinChannel("resens", true));
  expect((await putTranscript(e.ctx, hostId, o.claim_id, { summary: "second", level: "maximum", items_gz: itemsGz(ITEMS) })).level).toBe("none");
  expect(await items(o.claim_id)).toEqual([]);
  const sens = async (claimId: string) => (await e.sql<{ sensitive: boolean }[]>`select sensitive from session_summaries where claim_id = ${claimId}`)[0]!.sensitive;
  expect(await sens(o.claim_id)).toBe(true);
  // A reader who is neither the lineage owner nor an admin: not found, like a transcript that does not exist.
  expect(await getTranscript(e.ctx, e.actor("codex"), o.claim_id).then(() => "read", (x) => x.code)).toBe("not_found");
  expect(await getTranscript(e.ctx, ada, o.claim_id)).toMatchObject({ summary: "second", sensitive: true, level: "none" });
  expect(await getTranscript(e.ctx, { memberId: "mb_bea", sessionKind: "cli" }, o.claim_id)).toMatchObject({ summary: "second", sensitive: true });

  // The reverse: sensitive first, then not. The flag stays on (monotonic by design).
  await merge(pinChannel("unsens", true));
  const th2 = await w.postRoot(e.ctx, ada, "unsens", { title: "was sensitive", body: "" });
  const o2 = (await w.offer(e.ctx, hostId, th2.id))!;
  expect((await putTranscript(e.ctx, hostId, o2.claim_id, { summary: "first", level: "maximum", items_gz: itemsGz(ITEMS) })).level).toBe("none");
  expect(await sens(o2.claim_id)).toBe(true);
  // Not sensitive now, and the thread moved to the new revision: the claim still ran under the sensitive one.
  await merge(pinChannel("unsens", false));
  await e.sql`update threads set config_rev = ${(await active(e.ctx)).rev} where id = ${th2.id}`;
  expect((await putTranscript(e.ctx, hostId, o2.claim_id, { summary: "second", level: "normal", transcript: "## agent\n\nhi" })).level).toBe("none");
  expect(await sens(o2.claim_id)).toBe(true);
  expect(await getTranscript(e.ctx, e.actor("codex"), o2.claim_id).then(() => "read", (x) => x.code)).toBe("not_found");
});

test("security-transcripts-repin-late-summary: a claim's first upload after a repin keeps the sensitivity it ran under", async () => {
  // A sensitive channel whose runs can park on a wait.
  const parking = (id: string, sensitive: boolean) => {
    const files = pinChannel(id, sensitive);
    const path = `channels/${id}/channel.yaml`;
    return { [path]: files[path]!.replace("    give_up: { kind: fail }", "    give_up: { kind: fail }\n    hold: { kind: wait, until: { duration: 1h } }") };
  };
  const reader = e.actor("codex");
  const parkedRun = async (id: string) => {
    await merge(parking(id, true));
    const th = await w.postRoot(e.ctx, ada, id, { title: "parked", body: "" });
    const o = (await w.offer(e.ctx, hostId, th.id))!;
    expect(o.thread).toMatchObject({ sensitive: true });
    await w.hostClaimActivate(e.ctx, hostId, o.claim_id);
    await w.exitThread(e.ctx, { memberId: hostId, sessionKind: "claim", claimId: o.claim_id }, th.id, { exit: "hold" });
    expect((await w.getThread(e.sql, th.id)).state).toBe("waiting");
    return { th, claimId: o.claim_id };
  };
  const unsensitiveRepin = async (id: string, threadId: string) => {
    await merge(parking(id, false));
    expect(await w.threadVerb(e.ctx, ada, threadId, "repin")).toMatchObject({ repinned: true });
  };
  const stored = async (claimId: string) => (await e.sql<{ sensitive: boolean }[]>`select sensitive from session_summaries where claim_id = ${claimId}`)[0]!.sensitive;

  // A's first upload is held until after a non-sensitive revision and the repin.
  const late = await parkedRun("latesens");
  await unsensitiveRepin("latesens", late.th.id);
  expect((await putTranscript(e.ctx, hostId, late.claimId, { summary: "patient details", level: "none" })).level).toBe("none");
  expect(await stored(late.claimId)).toBe(true);
  expect(await getTranscript(e.ctx, reader, late.claimId).then(() => "read", (x) => x.code)).toBe("not_found");
  // The same reader reads a run that started after the change: the 404 above is the sensitivity, not access.
  const after = (await w.offer(e.ctx, hostId, (await w.postRoot(e.ctx, ada, "latesens", { title: "after", body: "" })).id))!;
  await putTranscript(e.ctx, hostId, after.claim_id, { summary: "ordinary", level: "none" });
  expect(await getTranscript(e.ctx, reader, after.claim_id)).toMatchObject({ summary: "ordinary", sensitive: false });

  // Control: the upload lands before the repin.
  const early = await parkedRun("earlysens");
  await putTranscript(e.ctx, hostId, early.claimId, { summary: "patient details", level: "none" });
  await unsensitiveRepin("earlysens", early.th.id);
  expect(await stored(early.claimId)).toBe(true);
  expect(await getTranscript(e.ctx, reader, early.claimId).then(() => "read", (x) => x.code)).toBe("not_found");

  // security-migrations-claim-pin-no-backfill: a claim from before 0016 recorded no pin; 0017 backfills it from the thread.
  const upgraded = await parkedRun("upgradesens");
  await e.sql`update claims set config_rev = null, run_key = null, run_workspace = null where id = ${upgraded.claimId}`;
  await e.sql.unsafe(await Bun.file(new URL("../migrations/0017_claim_pin_backfill.sql", import.meta.url).pathname).text());
  await unsensitiveRepin("upgradesens", upgraded.th.id);
  await putTranscript(e.ctx, hostId, upgraded.claimId, { summary: "patient details", level: "none" });
  expect(await stored(upgraded.claimId)).toBe(true);
  expect(await getTranscript(e.ctx, reader, upgraded.claimId).then(() => "read", (x) => x.code)).toBe("not_found");
});

test("sec-transcripts-json-string-output: the scrubber redacts a value's literal and JSON-escaped spellings", async () => {
  const o = await run("scrubber");
  const escaped = JSON.stringify(VALUE).slice(1, -1);
  expect(escaped).not.toBe(VALUE);
  expect(await scrubForClaim(e.ctx, o.claim_id, `a ${VALUE} b ${escaped} c`)).toBe("a [secret:deploy-key] b [secret:deploy-key] c");
  expect(await scrubForClaim(e.ctx, o.claim_id, JSON.stringify({ value: VALUE }))).toBe('{"value":"[secret:deploy-key]"}');
  // Nothing beyond JSON escaping is decoded.
  const b64 = Buffer.from(VALUE).toString("base64");
  expect(await scrubForClaim(e.ctx, o.claim_id, b64)).toBe(b64);
});

test("sec-transcripts-json-string-output: at maximum, a tool output holding serialised JSON keeps no secret after JSON.parse", async () => {
  const o = await run("json output");
  const delivered = await deliverSecrets(e.ctx, hostId, o.claim_id);
  expect(JSON.stringify(delivered)).toContain(JSON.stringify(VALUE).slice(1, -1));
  const tool = (position: number, output: unknown) => ({ position, item: { type: "dynamic_tool", toolName: "read", output } });
  await putTranscript(e.ctx, hostId, o.claim_id, { summary: "s", level: "maximum", items_gz: itemsGz([
    tool(0, JSON.stringify({ value: VALUE })), tool(1, VALUE), tool(2, { value: VALUE }),
  ]) });
  const rows = await items(o.claim_id);
  expect(rows).toHaveLength(3);
  for (const r of rows) expect(r.output).toContain("[secret:deploy-key]");
  expect(JSON.stringify(rows)).not.toContain(JSON.stringify(VALUE).slice(1, -1));
  expect(JSON.parse(rows[0]!.output!).value).toBe("[secret:deploy-key]");
  expect(rows[1]!.output).toBe("[secret:deploy-key]");
  expect(JSON.parse(rows[2]!.output!)).toEqual({ value: "[secret:deploy-key]" });
  const got = await getTranscript(e.ctx, ada, o.claim_id);
  const out = (got.items as { item: { output?: unknown } }[]).map(({ item: i }) => (typeof i.output === "string" ? i.output : JSON.stringify(i.output)));
  expect(JSON.stringify(JSON.parse(out[0]!))).not.toContain(JSON.stringify(VALUE).slice(1, -1));
  expect(JSON.parse(out[0]!).value).toBe("[secret:deploy-key]");
  for (const x of out) expect(x).not.toContain(VALUE);
});

// A cut before the scrub keeps the start of a value, which the scrubber no longer matches: search for
// that start, not the whole value, which a cut has already removed.
const PREFIX = VALUE.slice(0, 10);
/** Where a claim's stored summary or transcript, or what an ordinary reader of the thread gets, still holds `needle`. */
async function leaks(claimId: string, needle: string): Promise<string[]> {
  const [s] = await e.sql<{ summary: string; transcript: string | null }[]>`select summary, transcript from session_summaries where claim_id = ${claimId}`;
  const read = await getTranscript(e.ctx, e.actor("codex"), claimId);
  return [
    ...(s!.summary.includes(needle) ? ["stored summary"] : []),
    ...(s!.transcript?.includes(needle) ? ["stored transcript"] : []),
    ...(read.summary.includes(needle) ? ["reader summary"] : []),
    ...(read.transcript?.includes(needle) ? ["reader transcript"] : []),
  ];
}

test("sec-transcripts-scrub-after-truncate: a secret across any former cut is scrubbed whole; the server owns the limit", async () => {
  const across = (cap: number) => "a".repeat(cap - 10) + VALUE;
  // The wrapper's snapshot and T3's own items now give the whole last agent message.
  const t3 = new T3("http://t3.test", "token");
  t3.http = (async () => ({ projection: { messages: [{ role: "assistant", text: across(4000), createdAt: "2026-11-07T00:00:00.000Z" }], turnItems: [] } })) as never;
  const fromSnapshot = (await t3.transcript("conv")).summary;
  expect(fromSnapshot).toBe(across(4000));
  const fromItems = summaryOf([{ position: 0, item: { type: "assistant_message", text: across(4000) } }]);
  expect(fromItems).toBe(across(4000));

  const cases: [string, Record<string, unknown>][] = [
    ["wrapper snapshot summary (was cut at 4000)", { summary: fromSnapshot, level: "none" }],
    ["T3 items summary (was cut at 4000)", { summary: fromItems, level: "none" }],
    ["server summary cap (8000)", { summary: across(8000), level: "none" }],
    ["server normal transcript cap (2 000 000)", { summary: "s", level: "normal", transcript: across(2_000_000) }],
  ];
  for (const [name, body] of cases) {
    const o = await run(name);
    await putTranscript(e.ctx, hostId, o.claim_id, body);
    expect({ name, leaks: await leaks(o.claim_id, PREFIX) }).toEqual({ name, leaks: [] });
  }
  const capped = await run("cut after scrub");
  await putTranscript(e.ctx, hostId, capped.claim_id, { summary: across(8000), level: "normal", transcript: across(2_000_000) });
  const r = await getTranscript(e.ctx, ada, capped.claim_id);
  expect(r.summary).toBe(`${"a".repeat(7990)}[secret:deploy-key]`.slice(0, 8000));
  expect(r.transcript).toBe(`${"a".repeat(1_999_990)}[secret:deploy-key]`.slice(0, 2_000_000));

  // Uncut control: a short summary is scrubbed whole, and a long one without secrets is cut at 8000.
  const short = await run("uncut control");
  await putTranscript(e.ctx, hostId, short.claim_id, { summary: `key ${VALUE} end`, level: "normal", transcript: `## agent\n\nkey ${VALUE}` });
  expect(await leaks(short.claim_id, PREFIX)).toEqual([]);
  expect((await getTranscript(e.ctx, ada, short.claim_id)).summary).toBe("key [secret:deploy-key] end");
  const long = await run("long plain summary");
  await putTranscript(e.ctx, hostId, long.claim_id, { summary: "b".repeat(9000), level: "none" });

  // An ordinary reader (not the lineage owner nor an admin) of a non-sensitive run reads the summary, not the transcript.
  const plain = await getTranscript(e.ctx, e.actor("codex"), long.claim_id);
  expect(plain).toMatchObject({ sensitive: false, summary: "b".repeat(8000), transcript: null });
  expect((await getTranscript(e.ctx, e.actor("codex"), short.claim_id)).summary).toBe("key [secret:deploy-key] end");
});

test("sec-transcripts-scrub-after-truncate: a tool step's title, message or failure across the former 200 cut is scrubbed whole", async () => {
  const across = "a".repeat(190) + VALUE;
  const at = (n: number) => `2026-11-07T10:00:0${n}.000Z`;
  const steps = [
    { type: "command_execution", title: across, startedAt: at(1) },
    { type: "error", message: across, startedAt: at(2) },
    { type: "error", failure: { message: across }, startedAt: at(3) },
  ];
  // The wrapper's own normal text, through the real T3.transcript(): each step whole, uncut.
  const t3 = new T3("http://t3.test", "token");
  t3.http = (async () => ({ projection: { messages: [{ role: "assistant", text: "done", createdAt: at(4) }], turnItems: steps } })) as never;
  const t = await t3.transcript("conv");
  expect(t.text.split(across).length - 1).toBe(3);

  // Once as a direct normal upload, once as the body a refused maximum upload is lowered to (its
  // queued body with the wrapper's normal text as `transcript`).
  const maximum = { summary: t.summary, t3_thread_id: "conv", level: "maximum" };
  const cases: [string, Record<string, unknown>][] = [
    ["direct normal upload", { summary: t.summary, t3_thread_id: "conv", level: "normal", transcript: t.text }],
    ["maximum → normal fallback", { ...maximum, level: "normal", transcript: t.text }],
  ];
  const line = `${"a".repeat(190)}[secret:deploy-key]`;
  for (const [name, body] of cases) {
    const o = await run(`tool steps: ${name}`);
    expect((await putTranscript(e.ctx, hostId, o.claim_id, body)).level).toBe("normal");
    expect({ name, leaks: await leaks(o.claim_id, PREFIX) }).toEqual({ name, leaks: [] });
    const kept = (await row(o.claim_id)).transcript!;
    for (const type of ["command_execution", "error", "error"]) expect(kept).toContain(`- ${type}: ${line}`);
    expect(kept.split(line).length - 1).toBe(3);
  }

  // Uncut control: a short step is scrubbed whole too.
  t3.http = (async () => ({ projection: { messages: [], turnItems: [{ type: "error", message: `key ${VALUE}`, startedAt: at(1) }] } })) as never;
  const short = await run("tool steps: uncut control");
  await putTranscript(e.ctx, hostId, short.claim_id, { summary: "s", level: "normal", transcript: (await t3.transcript("conv")).text });
  expect(await leaks(short.claim_id, PREFIX)).toEqual([]);
  expect((await row(short.claim_id)).transcript).toBe("- error: key [secret:deploy-key]");
});
