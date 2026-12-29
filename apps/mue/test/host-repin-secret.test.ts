// The wrapper (`serve`) against the real server: a parked conversation is continued only under the
// secret names it was offered. A continued T3 conversation re-uploads its whole transcript; the
// server redacts it with the names each claim of the conversation was offered, so neither a repin
// that drops a secret nor a late upload after one stores the earlier turns in plain text.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Actor } from "../src/domain/access.ts";
import { ApiError } from "../src/cli/client.ts";
import { serve, type HostT3 } from "../src/host/main.ts";
import { route, fillPath, type RouteId } from "../src/schema/routes.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { setSecret } from "../src/server/secrets.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const VALUE = "dk_live_repin_value";

/** Each upload as stored: summary, text transcript and a maximum transcript's items (as their rows' JSON). */
async function storedRows(e: TestEnv, claimId?: string): Promise<string[]> {
  const rows = await e.sql<{ summary: string; transcript: string | null; items: string | null }[]>`
    select s.summary, s.transcript, (select json_agg(i order by i.position)::text from run_items i where i.claim_id = s.claim_id) items
    from session_summaries s ${claimId ? e.sql`where s.claim_id = ${claimId}` : e.sql``}`;
  return rows.map((r) => r.summary + (r.transcript ?? "") + (r.items ?? ""));
}
const IMPLEMENT = "channels/dev/implement/channel.yaml";

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function setup() {
  process.env["MUE_LOG"] = "0";
  const e: TestEnv = await testEnv();
  const ada = e.actor("ada");
  const merge = async (files: Record<string, string>, why: string) => {
    const d = await createDraft(e.ctx, ada.memberId, files, why);
    await mergeDraft(e.ctx, ada, d.id, d.version, d.diff_hash);
  };
  // dev/implement lists deploy-key; no worktree, so the wrapper needs no git repository.
  const snap = await active(e.ctx);
  await merge({
    "secrets.yaml": "deploy-key:\n  delivery: env\n  agent_visible: true\n  grants: { use: [member:claude], reveal: [member:claude, member:ada], edit: [member:ada] }\n",
    [IMPLEMENT]: snap.files[IMPLEMENT]!.replace("worktree: true", "worktree: false").replace("  run: {", "  secrets: [deploy-key]\n  run: {").replace("access:\n  grants:", "access:\n  secrets: [deploy-key]\n  grants:"),
  }, "secrets");
  await setSecret(e.ctx, ada, "deploy-key", VALUE);
  const hostId = e.snap.byHandle.get("claude")!;
  const token = await createSession(e.ctx, hostId, "host");
  const app = buildApp(e.ctx);
  // The test holds the wrapper's periodic heartbeat (the one listing parked claims) while it
  // fails, reconfigures and retries the thread, as a fast operator would between two beats.
  const gate = { beats: true };
  const c = {
    call: async (id: RouteId, params: Record<string, string> = {}, body?: any): Promise<any> => {
      const r = route(id);
      if (id === "host.offer") body = { ...body, wait_ms: 50 };
      if (id === "host.heartbeat" && body && "parked" in body && !gate.beats) throw new Error("heartbeat held by the test");
      const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      if (r.method !== "GET") headers["idempotency-key"] = crypto.randomUUID();
      const res = await app.fetch(new Request(new URL(fillPath(r.path, params), "http://test"), { method: r.method, headers, ...(r.method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) }));
      const text = await res.text();
      const json = text ? JSON.parse(text) : {};
      if (!res.ok) throw new ApiError(res.status, json);
      return json;
    },
  };
  // A stubbed T3: each conversation's transcript is everything said in it so far, cumulatively.
  const home = mkdtempSync(`${tmpdir()}/mue-host-`);
  const running = new Set<string>();
  const said = new Map<string, string[]>();
  const t3log: { op: string; threadId: string }[] = [];
  const t3: HostT3 = {
    projects: async () => [{ id: "p1", title: "monorepo", workspaceRoot: home }],
    providers: async () => [{ id: "claudeAgent", runtimeModes: null, models: [{ slug: "claude-opus-5-5", effortOption: "effort", efforts: ["high"] }] }],
    runState: async (id) => ({ running: running.has(id), runId: "run", failed: false, usageLimited: false }),
    transcript: async (id) => {
      const text = (said.get(id) ?? []).join("\n\n");
      return { summary: text, text };
    },
    // Channels keep maximum transcripts by default (ADR 0006): the same turns as T3's items.
    fullTranscript: async (id) => JSON.stringify({
      threadId: id, title: "deploy", updatedAt: new Date().toISOString(),
      items: (said.get(id) ?? []).map((text, i) => ({ position: i, visibility: "local", sourceThreadId: id, sourceItemId: `ti${i}`, item: { type: "assistant_message", text } })),
    }),
    createThread: (async (i: { threadId: string }) => void t3log.push({ op: "create", threadId: i.threadId })) as never,
    sendMessage: (async (threadId: string) => {
      t3log.push({ op: "send", threadId });
      said.set(threadId, [...(said.get(threadId) ?? []), "## user\n\n(prompt)"]);
      running.add(threadId);
    }) as never,
    settle: (async (threadId: string) => void t3log.push({ op: "settle", threadId })) as never,
    interrupt: (async (threadId: string) => void running.delete(threadId)) as never,
  };
  /** The agent in `conv` says `text` and its turn ends. */
  const agentSays = (conv: string, text: string) => {
    said.get(conv)!.push(`## agent\n\n${text}`);
    running.delete(conv);
  };
  const drain = new AbortController();
  const served = serve({ conf: { server: "http://test", t3: { url: "http://t3.test" }, runtime_mode: "full-access", capacity: 2 }, c, t3, home, scratch: `${home}/scratch`, signal: drain.signal, timing: { beat: 20, idlePoll: 5, idleWait: 5_000 } });
  cleanup = async () => {
    drain.abort();
    await served;
    rmSync(home, { recursive: true, force: true });
    await e.close();
  };
  const sends = () => t3log.filter((x) => x.op === "send");
  const parked = () => (existsSync(`${home}/parked.json`) ? (JSON.parse(readFileSync(`${home}/parked.json`, "utf8")) as { claimId: string; t3ThreadId: string }[]) : []);
  const claims = async (threadId: string) => (await e.sql<{ id: string }[]>`select id from claims where thread_id = ${threadId} order by created_at`).map((x) => x.id);
  const stored = async (claimId: string) => (await storedRows(e, claimId))[0];
  const claimActor = (claimId: string): Actor => ({ memberId: hostId, sessionKind: "claim", claimId });
  return { e, ada, merge, gate, sends, parked, claims, stored, claimActor, agentSays, t3log };
}

/**
 * Claim A is given the secret, prints it, asks and parks (its upload redacted). With the heartbeat
 * held, the thread is failed, `change` is merged, and the thread retried with --repin: claim B.
 */
async function parkFailRepin(s: Awaited<ReturnType<typeof setup>>, change: (files: Record<string, string>) => Record<string, string>) {
  const th = await w.postRoot(s.e.ctx, s.ada, "dev/implement", { title: "deploy", body: "" });
  await until(() => s.sends().length === 1, "claim A's launch");
  const convA = s.sends()[0]!.threadId;
  const [a] = await s.claims(th.id);
  await w.exitThread(s.e.ctx, s.claimActor(a!), th.id, { exit: "question", ask: { body: "Deploy now?", options: ["yes", "no"] } });
  s.agentSays(convA, `key is ${VALUE}`);
  await until(() => s.parked().some((p) => p.claimId === a && p.t3ThreadId === convA), "A's park");
  await until(async () => (await s.stored(a!)) !== undefined, "A's upload");
  expect(await s.stored(a!)).toContain("key is [secret:deploy-key]");
  s.gate.beats = false;
  await w.threadVerb(s.e.ctx, s.ada, th.id, "fail", { reason: "operator" });
  await s.merge(change((await active(s.e.ctx)).files), "change");
  await w.threadVerb(s.e.ctx, s.ada, th.id, "retry", { repin: true });
  await until(() => s.sends().length === 2, "claim B's launch");
  s.gate.beats = true;
  const [, b] = await s.claims(th.id);
  const convB = s.sends()[1]!.threadId;
  // B prints nothing secret, asks too; its run's transcript is uploaded.
  await w.exitThread(s.e.ctx, s.claimActor(b!), th.id, { exit: "question", ask: { body: "Again?", options: ["yes", "no"] } });
  s.agentSays(convB, "done");
  await until(async () => (await s.stored(b!)) !== undefined, "B's upload");
  return { convA, convB, a: a!, b: b! };
}

test("a repin that drops a secret starts a fresh conversation: the old value is never stored", async () => {
  const s = await setup();
  const r = await parkFailRepin(s, (f) => ({ [IMPLEMENT]: f[IMPLEMENT]!.replaceAll("  secrets: [deploy-key]\n", "") }));
  const rows = await storedRows(s.e);
  expect(rows).toHaveLength(2);
  expect(rows.filter((x) => x.includes(VALUE))).toEqual([]);
  expect(r.convB).not.toBe(r.convA);
  expect(s.t3log.filter((x) => x.op === "create")).toHaveLength(2);
  expect(s.t3log.some((x) => x.op === "settle" && x.threadId === r.convA)).toBe(true); // the parked one is let go
});

test("control: a repin that keeps the secret names continues the conversation, still redacted", async () => {
  const s = await setup();
  // A real config change (a new revision to repin to), but the channel's secrets are unchanged.
  const r = await parkFailRepin(s, (f) => ({ "secrets.yaml": f["secrets.yaml"]!.replace("deploy-key:\n", "deploy-key:\n  description: the deploy key\n") }));
  expect(r.convB).toBe(r.convA);
  expect(s.t3log.filter((x) => x.op === "create")).toHaveLength(1);
  expect(await s.stored(r.b)).toContain("key is [secret:deploy-key]");
  const rows = await storedRows(s.e);
  expect(rows.filter((x) => x.includes(VALUE))).toEqual([]);
});

/** Every stored row a claim's writes reach (uploads, messages, asks, events, threads) holding the value. */
async function leaks(e: TestEnv): Promise<string[]> {
  const rows = await e.sql<{ t: string; r: string }[]>`
    select 'session_summaries' t, x::text r from session_summaries x union all select 'messages', x::text from messages x
    union all select 'questions', x::text from questions x union all select 'events', x::text from events x union all select 'threads', x::text from threads x`;
  // A maximum transcript's items are rows of their own: look in them too.
  const items = (await storedRows(e)).some((x) => x.includes(VALUE)) ? ["run_items"] : [];
  return [...rows.filter((x) => x.r.includes(VALUE)).map((x) => x.t), ...items];
}

const dropSecret = (f: Record<string, string>) => ({ [IMPLEMENT]: f[IMPLEMENT]!.replaceAll("  secrets: [deploy-key]\n", "") });

test("continued-claim repin race: B's late upload carries A's turns and is redacted with what they were given", async () => {
  const s = await setup();
  const th = await w.postRoot(s.e.ctx, s.ada, "dev/implement", { title: "deploy", body: "" });
  await until(() => s.sends().length === 1, "claim A's launch");
  const convA = s.sends()[0]!.threadId;
  const [a] = await s.claims(th.id);
  await w.exitThread(s.e.ctx, s.claimActor(a!), th.id, { exit: "question", ask: { body: "Deploy now?", options: ["yes", "no"] } });
  s.agentSays(convA, `key is ${VALUE}`);
  await until(() => s.parked().some((p) => p.claimId === a), "A's park");
  const [q] = await s.e.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
  await w.answerAsk(s.e.ctx, s.ada, q!.id, "yes");
  // Claim B continues A's conversation under the same secret names and is still running.
  await until(() => s.sends().length === 2, "claim B's launch");
  expect(s.sends()[1]!.threadId).toBe(convA);
  const [, b] = await s.claims(th.id);
  // Inside one heartbeat: fail, a merge that drops the secret, retry --repin (claim C starts fresh).
  s.gate.beats = false;
  await w.threadVerb(s.e.ctx, s.ada, th.id, "fail", { reason: "operator" });
  await s.merge(dropSecret((await active(s.e.ctx)).files), "drop the secret");
  await w.threadVerb(s.e.ctx, s.ada, th.id, "retry", { repin: true });
  await until(() => s.sends().length === 3, "claim C's launch");
  expect(s.sends()[2]!.threadId).not.toBe(convA);
  s.agentSays(convA, "B is done");
  s.gate.beats = true;
  // B's cumulative upload (A's turns included) lands after the repin.
  await until(async () => (await s.stored(b!)) !== undefined, "B's late upload");
  expect(await s.stored(b!)).toContain("key is [secret:deploy-key]");
  expect(await leaks(s.e)).toEqual([]);
});

test("no-continuation control: A's own late upload after fail, a merge dropping the secret and a repin is redacted", async () => {
  const s = await setup();
  const th = await w.postRoot(s.e.ctx, s.ada, "dev/implement", { title: "deploy", body: "" });
  await until(() => s.sends().length === 1, "claim A's launch");
  const convA = s.sends()[0]!.threadId;
  const [a] = await s.claims(th.id);
  s.gate.beats = false;
  await w.threadVerb(s.e.ctx, s.ada, th.id, "fail", { reason: "operator" });
  await s.merge(dropSecret((await active(s.e.ctx)).files), "drop the secret");
  await w.threadVerb(s.e.ctx, s.ada, th.id, "retry", { repin: true });
  await until(() => s.sends().length === 2, "claim B's launch");
  s.agentSays(convA, `key is ${VALUE}`);
  s.gate.beats = true;
  await until(async () => (await s.stored(a!)) !== undefined, "A's late upload");
  expect(await s.stored(a!)).toContain("key is [secret:deploy-key]");
  expect(await leaks(s.e)).toEqual([]);
});

/**
 * `mue repin` on a waiting thread (no failure, no retry): A is given the secret, asks and parks. A
 * merge changes the channel and the waiting thread is re-pinned; once the ask is answered, claim B
 * launches under the new pin. Whether it continues A's conversation is the wrapper's rule, as for
 * `retry --repin`.
 */
async function parkRepinAnswer(s: Awaited<ReturnType<typeof setup>>, change: (files: Record<string, string>) => Record<string, string>) {
  const th = await w.postRoot(s.e.ctx, s.ada, "dev/implement", { title: "deploy", body: "" });
  await until(() => s.sends().length === 1, "claim A's launch");
  const convA = s.sends()[0]!.threadId;
  const [a] = await s.claims(th.id);
  await w.exitThread(s.e.ctx, s.claimActor(a!), th.id, { exit: "question", ask: { body: "Deploy now?", options: ["yes", "no"] } });
  s.agentSays(convA, `key is ${VALUE}`);
  await until(() => s.parked().some((p) => p.claimId === a && p.t3ThreadId === convA), "A's park");
  await until(async () => (await s.stored(a!)) !== undefined, "A's upload");
  await s.merge(change((await active(s.e.ctx)).files), "change");
  expect((await w.threadVerb(s.e.ctx, s.ada, th.id, "repin")).state).toBe("waiting");
  const [q] = await s.e.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id} and answered_at is null`;
  await w.answerAsk(s.e.ctx, s.ada, q!.id, "yes");
  await until(() => s.sends().length === 2, "claim B's launch");
  return { convA, convB: s.sends()[1]!.threadId };
}

test("repin of a waiting thread that drops a secret: the next claim starts a fresh conversation", async () => {
  const s = await setup();
  const r = await parkRepinAnswer(s, dropSecret);
  expect(r.convB).not.toBe(r.convA);
  expect(s.t3log.filter((x) => x.op === "create")).toHaveLength(2);
  expect(await leaks(s.e)).toEqual([]);
});

test("control: repin of a waiting thread that keeps the secret names continues the conversation", async () => {
  const s = await setup();
  const r = await parkRepinAnswer(s, (f) => ({ "secrets.yaml": f["secrets.yaml"]!.replace("deploy-key:\n", "deploy-key:\n  description: the deploy key\n") }));
  expect(r.convB).toBe(r.convA);
  expect(s.t3log.filter((x) => x.op === "create")).toHaveLength(1);
  expect(await leaks(s.e)).toEqual([]);
});

const MARKER = "sensitive-marker-7f3a";
const VAULT = "channels/vault/channel.yaml";
/** A channel of its own (a sensitive tree may not reach dev/*): an agent run that can ask. */
const vault = [
  "schema: 1", "id: ch_vault", "title: Vault", "process:",
  "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }",
  "  exits:", "    question:", "      kind: wait", "      ask: { pattern: question, to: owner, options: optional }", "    give_up: { kind: fail }",
  "ops:", "  agents: [claude]", "access:", "  sensitive: true", "  grants:", "    work: [member:claude]", "",
].join("\n");
const dropSensitive = (f: Record<string, string>) => ({ [VAULT]: f[VAULT]!.replace("  sensitive: true\n", "") });

/** A runs while the channel is sensitive, says the marker, asks and parks; a non-sensitive revision is merged and the thread re-pinned. */
async function sensitiveRepin(s: Awaited<ReturnType<typeof setup>>, change: (f: Record<string, string>) => Record<string, string>) {
  await s.merge({ [VAULT]: vault }, "a sensitive channel");
  const th = await w.postRoot(s.e.ctx, s.ada, "vault", { title: "vault", body: "" });
  await until(() => s.sends().length === 1, "claim A's launch");
  const convA = s.sends()[0]!.threadId;
  const [a] = await s.claims(th.id);
  await w.exitThread(s.e.ctx, s.claimActor(a!), th.id, { exit: "question", ask: { body: "Deploy now?", options: ["yes", "no"] } });
  s.agentSays(convA, `the patient is ${MARKER}`);
  await until(() => s.parked().some((p) => p.claimId === a && p.t3ThreadId === convA), "A's park");
  await until(async () => (await s.stored(a!)) !== undefined, "A's upload");
  await s.merge(change((await active(s.e.ctx)).files), "change");
  await w.threadVerb(s.e.ctx, s.ada, th.id, "repin");
  const [q] = await s.e.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id} and answered_at is null`;
  await w.answerAsk(s.e.ctx, s.ada, q!.id, "yes");
  await until(() => s.sends().length === 2, "claim B's launch");
  const convB = s.sends()[1]!.threadId;
  const [, b] = await s.claims(th.id);
  await w.exitThread(s.e.ctx, s.claimActor(b!), th.id, { exit: "question", ask: { body: "Again?", options: ["yes", "no"] } });
  s.agentSays(convB, "done");
  await until(async () => (await s.stored(b!)) !== undefined, "B's upload");
  const items = await s.e.sql<{ n: number }[]>`select count(*)::int n from run_items where claim_id = ${b!}`;
  const marked = await s.e.sql<{ n: number }[]>`select count(*)::int n from run_items i where i::text like ${"%" + MARKER + "%"}`;
  return { convA, convB, items: items[0]!.n, marked: marked[0]!.n };
}

test("repin of a waiting sensitive thread to a non-sensitive revision starts fresh: the sensitive turns are never kept", async () => {
  const s = await setup();
  const r = await sensitiveRepin(s, dropSensitive);
  expect(r.convB).not.toBe(r.convA);
  expect(s.t3log.filter((x) => x.op === "create")).toHaveLength(2);
  expect(r.items).toBeGreaterThan(0); // B's run is kept at maximum now
  expect(r.marked).toBe(0);
});

test("control: repin of a waiting sensitive thread that stays sensitive continues the conversation", async () => {
  const s = await setup();
  const r = await sensitiveRepin(s, (f) => ({ [VAULT]: f[VAULT]!.replace("title: Vault", "title: The vault") }));
  expect(r.convB).toBe(r.convA);
  expect(r.items).toBe(0);
  expect(r.marked).toBe(0);
});
