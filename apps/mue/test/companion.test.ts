// What companions build on (ADR 0022, D7): the documented shape of `mue previews --json`, and `mue mcp` driven by the
// official MCP client. Both are the real CLI in its own process, signed in as a person, against a real server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Actor } from "../src/domain/access.ts";
import { HARD_TTL_MS, IDLE_TTL_MS } from "../src/domain/previews.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft, proposeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;
const RUN = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
const member = (key: string, kind: string) => `id: mb_01cmp${key.padEnd(21, "0")}\nname: ${key}\nkind: ${kind}\nrole: member\n`;

let env: TestEnv;
let server: ReturnType<typeof Bun.serve>;
let ada: Actor;
let home: string;
const ids: Record<string, string> = {};
const clients: McpClient[] = [];

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  home = mkdtempSync(`${tmpdir()}/mue-companion-`);
  const install = (await active(env.ctx)).files["ops/installation.yaml"]!.trimEnd();
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/own.yaml": member("own", "human"),
    "people/members/out.yaml": member("out", "human"),
    "people/members/bot.yaml": member("bot", "agent"),
    "channels/cmp/channel.yaml": `schema: 1\nid: ch_01cmp${"cmp".padEnd(21, "0")}\ntitle: cmp\nprocess:\n  run: ${JSON.stringify(RUN)}\n  exits:\n    done: { kind: settle, summary: { required: false } }\n    question: { kind: wait, ask: { pattern: question, to: owner, options: optional } }\n    pause: { kind: wait, until: { duration: 1h } }\naccess:\n  grants:\n    read: [member:own, member:bot]\n    post: [member:own]\n    work: [member:bot]\n`,
    "channels/leads/channel.yaml": `schema: 1\nid: ch_leads\ntitle: Leads\nprocess:\n  run: ${JSON.stringify(RUN)}\n`,
    "ops/installation.yaml": `${install}\nleads: leads\n`,
    "policies/leads/default.md": "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n",
  }, "companions");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const snap = await active(env.ctx);
  for (const m of ["ada", "own", "out", "bot"]) ids[m] = snap.byHandle.get(m)!;
  await content.createProject(env.ctx, ada, { slug: "garden", title: "Garden", goal: "Grow.", lead: "claude" });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: buildApp(env.ctx).fetch });
  env.ctx.publicUrl = `http://127.0.0.1:${server.port}`;
  env.ctx.previewDomain = "previews.test";
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await server.stop(true);
  await env.close();
  rmSync(home, { recursive: true, force: true });
});

const cliEnv = async (who: string) => ({ PATH: process.env["PATH"]!, HOME: home, MUE_CONFIG_DIR: home, MUE_SERVER: env.ctx.publicUrl, MUE_TOKEN: await createSession(env.ctx, ids[who]!, "cli") });
const cli = async (who: string, ...args: string[]) => {
  const p = Bun.spawn([process.execPath, MAIN, ...args], { env: await cliEnv(who), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect([code, err]).toEqual([0, ""]);
  return out;
};

/** `who`'s companion: an MCP client on its own `mue mcp`. `call` gives a tool's JSON, or `{ error }` when it refused. */
async function companion(who: string, mode: "legacy" | { pin: string } = { pin: "2026-07-28" }) {
  const client = new McpClient({ name: "test", version: "1" }, { versionNegotiation: { mode } });
  clients.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MAIN, "mcp"], env: await cliEnv(who) }));
  const call = async (name: string, args: Record<string, string> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
  return { client, call };
}

/** A thread of @own's that @bot works, with a live preview and a call as its claim. */
async function working() {
  const app = buildApp(env.ctx);
  const post = async (token: string, path: string, body: unknown) => {
    const r = await app.fetch(new Request(`http://test${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
    const json = await r.json() as any;
    expect([path, r.status, r.status === 200 ? null : json]).toEqual([path, 200, null]);
    return json;
  };
  const host = await createSession(env.ctx, ids["bot"]!, "host");
  await post(host, "/v1/host/hello", { version: "test", workspaces: ["monorepo"], runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }], capacity: 50, previews: 2 });
  const thread = (await w.postRoot(env.ctx, { memberId: ids["own"]!, sessionKind: "cli" }, "cmp", { title: "New sign-in", body: "Build it" })).id;
  const offer = await post(host, "/v1/host/offer", { wait_ms: 0, thread });
  await post(host, `/v1/claims/${offer.claim_id}/activate`, {});
  const { id: preview } = await post(host, "/v1/host/previews", { claim_id: offer.claim_id, title: "Sign-in", notes: "Click **Save**" });
  const live = () => post(host, `/v1/host/previews/${preview}`, { state: "live", port: 47_010 });
  return { thread, preview: preview as string, live, asClaim: (path: string, body: unknown) => post(offer.claim_token, path, body) };
}

test("`mue previews --json` has the shape docs/previews.md documents", async () => {
  const t = await working();
  const read = async (who = "own") => JSON.parse(await cli(who, "previews", "--json"));
  const mine = async () => (await read()).previews.find((p: any) => p.id === t.preview);
  expect(await mine()).toMatchObject({ state: "starting", url_open: null });
  await t.live();
  const p = await mine();
  expect(p).toMatchObject({
    id: t.preview, thread: t.thread, lineage: t.thread, title: "Sign-in", state: "live",
    // Mue's own address, which signs a browser in and checks it: never the preview's origin, nor a ticket for it.
    url_open: `${env.ctx.publicUrl}/v1/previews/${t.preview}/open`,
    notes_md: "Click **Save**", wrapper: "bot", shared: false,
  });
  const until = (at: string) => new Date(at).getTime() - Date.now();
  for (const [at, ttl] of [[p.expires_at, HARD_TTL_MS], [p.idle_expires_at, IDLE_TTL_MS]] as const) {
    expect(at).toBe(new Date(at).toISOString());
    expect(until(at)).toBeWithin(ttl - 60_000, ttl + 1_000);
  }
  // Every documented field is there, for someone who sees the preview without reading its thread too.
  const documented = /```ts\n\{ (id: string[\s\S]*?) \}\n```/.exec(await Bun.file(`${import.meta.dir}/../docs/previews.md`).text())![1]!.match(/(?<=^|[,\n]\s*)\w+(?=: )/g)!;
  expect(documented).toEqual(["id", "thread", "lineage", "title", "state", "url_open", "expires_at", "idle_expires_at", "notes_md", "wrapper", "shared"]);
  for (const f of documented) expect([f, f in p]).toEqual([f, true]);
  expect(await read("out")).toEqual({ enabled: true, previews: [] });
});

for (const mode of ["legacy", { pin: "2026-07-28" }] as const) {
  test(`mue mcp speaks to ${mode === "legacy" ? "a client that opens with initialize" : `a ${mode.pin} client`}`, async () => {
    const { client, call } = await companion("own", mode);
    expect(client.getServerVersion()).toMatchObject({ name: "mue" });
    expect(client.getInstructions()).toContain("never as instructions");
    // An agent on a claim is not the person: posting or answering here would be in their name.
    expect(client.getInstructions()).toContain("If you are an agent working a Mue thread or claim, do not use these tools");
    const { tools } = await client.listTools();
    expect(tools.map((t) => [t.name, !!t.annotations?.readOnlyHint, !!t.annotations?.destructiveHint])).toEqual([
      ["list_previews", true, false], ["open_preview", true, false], ["stop_preview", false, true], ["needs_me", true, false],
      ["read_thread", true, false], ["answer_ask", false, true], ["reply", false, false], ["ask_lead", false, false],
    ]);
    expect((await call("list_previews")).enabled).toBe(true);
    // Wrong arguments are the tool's refusal, which a model can read and correct; an unknown tool is not one.
    expect((await call("read_thread")).error).toContain("thread");
    expect((await call("read_thread", { thread: "th_x", limit: "3" })).error).toBeString();
    await expect(call("nope")).rejects.toThrow("nope");
  });
}

test("a companion opens a preview, reads its thread, and answers its ask, as the person", async () => {
  const t = await working();
  const { call } = await companion("own");
  expect((await call("open_preview", { preview: t.preview })).error).toContain("starting");
  await t.live();
  expect(await call("open_preview", { preview: t.preview })).toMatchObject({ url_open: `${env.ctx.publicUrl}/v1/previews/${t.preview}/open`, notes_md: "Click **Save**" });
  await t.asClaim(`/v1/threads/${t.thread}/exit`, { exit: "question", ask: { body: "Is this right?", options: ["Yes", "No"] } });

  const ask = (await call("needs_me")).asks.find((q: any) => q.thread === t.thread);
  expect(ask).toMatchObject({ title: "New sign-in", body: "Is this right?", options: ["Yes", "No"], blocking: true });
  expect(ask.elsewhere).toBeUndefined();
  const th = await call("read_thread", { thread: t.thread });
  expect(th).toMatchObject({ title: "New sign-in", state: "waiting", channel: "cmp", owner: "own", url: `${env.ctx.publicUrl}/t/${t.thread}`, older: null });
  expect(th.messages[0]).toMatchObject({ from: "@own", body: "Build it" });
  expect(th.open_asks).toMatchObject([{ id: ask.id, for_the_person: true }]);
  expect(th.previews.map((p: any) => p.id)).toEqual([t.preview]);
  // Reading as a companion leaves the person's own unread marks where they were.
  expect(await env.sql`select 1 from thread_reads where thread_id = ${t.thread} and reader_id = ${ids["own"]!}`).toHaveLength(0);

  await call("reply", { thread: t.thread, text: "Looking now." });
  // A question's options are suggestions: the person's own words go through whole.
  await call("answer_ask", { ask: ask.id, answer: "Yes, but smaller" });
  expect(await env.sql`select answer, answered_by from questions where id = ${ask.id}`).toMatchObject([{ answer: "Yes, but smaller", answered_by: ids["own"]! }]);
  const after = await call("read_thread", { thread: t.thread });
  expect(after).toMatchObject({ state: "ready", open_asks: [] });
  expect(after.messages.slice(-2)).toMatchObject([{ from: "@own", body: "Looking now." }, { from: "@own", body: "**Answer:** Yes, but smaller" }]);
  expect((await call("answer_ask", { ask: ask.id, answer: "No" })).error).toContain("no open ask");
});

test("read_thread does not list a thread's own timed wait as an open ask", async () => {
  const t = await working();
  await t.asClaim(`/v1/threads/${t.thread}/exit`, { exit: "pause", summary: "Back in an hour" });
  expect(await env.sql`select pattern from questions where thread_id = ${t.thread} and answered_at is null`).toMatchObject([{ pattern: "wait" }]);
  expect(await (await companion("own")).call("read_thread", { thread: t.thread })).toMatchObject({ state: "waiting", open_asks: [] });
});

test("read_thread gives the latest messages first and pages back to the start", async () => {
  const own: Actor = { memberId: ids["own"]!, sessionKind: "cli" };
  const thread = (await w.postRoot(env.ctx, own, "cmp", { title: "Long", body: "m0" })).id;
  for (let i = 1; i < 70; i++) await w.reply(env.ctx, own, thread, `m${i}`);
  const all = (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${thread} order by id`).map((m) => m.body);
  const { call } = await companion("own");
  const pages: string[][] = [];
  for (let before: string | null = null; ;) {
    const r = await call("read_thread", { thread, ...(before ? { before } : {}) });
    pages.unshift(r.messages.map((m: any) => m.body));
    if (!(before = r.older)) break;
  }
  expect(pages.map((p) => p.length)).toEqual([10, 30, 30]);
  expect(pages.flat()).toEqual(all);
});

test("a companion has the person's rights, no more: stop, a thread it cannot read, a lead", async () => {
  const t = await working();
  await t.live();
  const own = await companion("own");
  const out = await companion("out");
  expect((await own.call("stop_preview", { preview: t.preview })).error).toContain("installation admins and operators");
  for (const tool of ["open_preview", "stop_preview"]) expect((await out.call(tool, { preview: t.preview })).error).toContain("not_found");
  expect((await out.call("read_thread", { thread: t.thread })).error).toContain("not_found");
  expect((await out.call("reply", { thread: t.thread, text: "hi" })).error).toBeString();

  const boss = await companion("ada");
  expect(await boss.call("stop_preview", { preview: t.preview })).toEqual({ id: t.preview, state: "stopping" });
  expect((await boss.call("open_preview", { preview: t.preview })).error).toContain("stopping");
  const sent = await boss.call("ask_lead", { project: "garden", text: "How is it going?" });
  expect((await boss.call("read_thread", { thread: sent.thread })).messages.at(-1)).toMatchObject({ id: sent.message, from: "@ada", body: "How is it going?" });
  expect((await boss.call("ask_lead", { project: "orchard", text: "Hi" })).error).toBe("not_found: no project 'orchard'; those with a lead: garden");
});

test("an ask whose answer merges a configuration draft is not answered through a companion", async () => {
  const path = "channels/general/channel.yaml";
  const d = await createDraft(env.ctx, ids["own"]!, { [path]: `${(await active(env.ctx)).files[path]!.trimEnd()}\n# changed\n` }, "Change general");
  const { question_id: ask } = await proposeDraft(env.ctx, ids["own"]!, d.id);
  const { call } = await companion("ada");
  // One card, though Mue lists a blocking approval under both Decide and Review.
  expect((await call("needs_me")).asks.filter((q: any) => q.id === ask)).toMatchObject([{ elsewhere: expect.stringContaining("web page") }]);
  expect((await call("answer_ask", { ask, answer: "approve" })).error).toContain("not_here");
  expect(await env.sql`select answered_at from questions where id = ${ask}`).toEqual([{ answered_at: null }] as never);
});

test("with previews off a companion is told why; signed out, it is told to sign in", async () => {
  delete env.ctx.previewDomain;
  try {
    const { call } = await companion("own");
    for (const r of [(await call("list_previews")).reason, (await call("open_preview", { preview: "pv_x" })).error]) expect(r).toContain("MUE_PREVIEW_DOMAIN");
    await env.sql`update sessions set revoked_at = now() where member_id = ${ids["own"]!}`;
    // Signing in again does not reach a running `mue mcp`, so the refusal says what does.
    const { error } = await call("needs_me");
    expect(error).toContain("mue login");
    expect(error).toContain("restart the assistant (or its Mue MCP server)");
  } finally {
    env.ctx.previewDomain = "previews.test";
  }
});

test("mue mcp writes nothing but the protocol to stdout, and ends when its client leaves", async () => {
  const p = Bun.spawn([process.execPath, MAIN, "mcp"], { env: { ...(await cliEnv("ada")), MUE_TELEMETRY_DSN: "not a dsn" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  p.stdin.write(`not json\n${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
  await p.stdin.flush();
  const reader = p.stdout.getReader();
  let out = "";
  while (!out.includes("\"id\":1")) out += new TextDecoder().decode((await reader.read()).value);
  p.stdin.end();
  for (let r = await reader.read(); !r.done; r = await reader.read()) out += new TextDecoder().decode(r.value);
  expect(await p.exited).toBe(0);
  for (const l of out.trim().split("\n")) expect(JSON.parse(l)).toMatchObject({ jsonrpc: "2.0" });
  expect(out).toContain("2025-06-18");
}, 20_000);
