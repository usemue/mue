// Channel select mode: each row of the channel list carries what its thread page would offer the viewer (threadCan),
// plus the facts the batch picker needs (following, project tags, retry verdict, cascade size, exit needs).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import { createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { tagThread } from "../src/server/tags.ts";
import { channelThreads, threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { allQuickDone, cascadeCount, eligible, quickDone, request } from "../src/web/select-mode.ts";

let env: TestEnv;
let ada: Actor;
const BOB: Actor = { memberId: "mb_selbob", sessionKind: "cli" };
const as = (who: string) => (who === "bob" ? BOB : env.actor(who));
const ids: Record<string, string> = {};

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/bob.yaml": "id: mb_selbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    // A people channel, as an email channel is: `done` needs nothing, a question parks a thread.
    "channels/selinbox/channel.yaml": "schema: 1\nid: ch_selinbox\ntitle: Inbox\nprocess:\n  exits:\n    done: { kind: settle }\n    question: { kind: wait, ask: { pattern: question, to: owner, options: optional } }\n",
  }, "select test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  await content.writeDoc(env.ctx, ada, { path: "projects/alpha/project.yaml", text: "title: Alpha\nchannel: dev/implement\n" });
  await content.writeDoc(env.ctx, ada, { path: "projects/alpha/tasks.yaml", text: "tasks:\n  - { key: one, title: First task }\n" });
  const post = async (k: string) => (ids[k] = (await w.postRoot(env.ctx, ada, "dev/implement", { title: `Select ${k}`, body: k })).id);
  await post("ready");
  await post("claimed");
  await w.claim(env.ctx, ada, ids["claimed"]!);
  await post("waiting");
  await w.claim(env.ctx, ada, ids["waiting"]!);
  await w.exitThread(env.ctx, ada, ids["waiting"]!, { exit: "question", ask: { body: "Which one?" } });
  await post("failed");
  await w.threadVerb(env.ctx, ada, ids["failed"]!, "fail", { reason: "broken" });
  await post("settled");
  await w.claim(env.ctx, ada, ids["settled"]!);
  await w.exitThread(env.ctx, ada, ids["settled"]!, { exit: "too_big", summary: "No parts after all" });
  await post("cancelled");
  await w.threadVerb(env.ctx, ada, ids["cancelled"]!, "cancel", {});
  await post("parent");
  await post("dependent");
  await env.sql`insert into thread_deps (thread_id, depends_on_id) values (${ids["dependent"]!}, ${ids["parent"]!})`;
  // The author follows what she posts; she stops following one.
  await env.sql`delete from follows where member_id = ${ada.memberId} and thread_id = ${ids["parent"]!}`;
  await tagThread(env.ctx, ada, ids["ready"]!, "alpha");
});
afterAll(() => env.close());

test("each list row's can matches its thread page for every viewer, with the same facts", async () => {
  for (const who of ["ada", "bob", "claude"]) {
    const actor = as(who);
    for (const state of ["open", "waiting", "done"]) {
      const list = await channelThreads(env.ctx, actor, "dev/implement", { state, limit: 100 });
      expect(list.threads.length).toBeGreaterThan(0);
      for (const row of list.threads) {
        const page = await threadDetail(env.ctx, actor, row.id);
        expect({ who, id: row.id, can: row.can }).toEqual({ who, id: row.id, can: page.can });
        expect(row.retry_why_not).toBe(page.retry_why_not);
        expect(row.following).toBe(page.following);
        expect(row.projects).toEqual(page.projects.map((p) => p.slug));
      }
      expect(list.channel.run_targets).toEqual((await threadDetail(env.ctx, actor, ids["ready"]!)).run_targets);
    }
  }
});

test("the rows say who may do what: an admin, a member and an agent differ", async () => {
  const row = async (who: string, k: string) => {
    const list = await channelThreads(env.ctx, as(who), "dev/implement", { state: k === "failed" || k === "settled" || k === "cancelled" ? "done" : k === "waiting" ? "waiting" : "open", limit: 100 });
    return list.threads.find((t) => t.id === ids[k])!;
  };
  expect((await row("ada", "ready")).can).toMatchObject({ cancel: true, priority: true, claim: true, run: true });
  // Bob may read and post but administers nothing: no cancel, priority or run here.
  expect((await row("bob", "ready")).can).toMatchObject({ cancel: false, priority: false, run: false });
  expect((await row("ada", "failed")).can).toMatchObject({ retry: true, cancel: true });
  expect((await row("bob", "failed")).retry_why_not).toBe("Retrying needs a channel admin, an operator or a scoped grant");
  expect((await row("ada", "claimed")).can).toMatchObject({ release: true, settle: true, claim: false });
  expect((await row("ada", "settled")).can).toMatchObject({ reopen: true, rework: true, cancel: false });
  expect((await row("ada", "waiting")).can.ready).toBe(true);
  expect(await row("ada", "ready")).toMatchObject({ following: true, projects: ["alpha"] });
  expect(await row("ada", "parent")).toMatchObject({ following: false, projects: [] });
  expect(await row("bob", "ready")).toMatchObject({ following: false });
});

test("a cancellable row counts the live threads a cascade would also cancel", async () => {
  const list = await channelThreads(env.ctx, ada, "dev/implement", { state: "open", limit: 100 });
  expect(list.threads.find((t) => t.id === ids["parent"])!.successors).toBe(1);
  expect(list.threads.find((t) => t.id === ids["dependent"])!.successors).toBe(0);
});

test("each exit says what it needs beyond a summary or a reason", async () => {
  const list = await channelThreads(env.ctx, ada, "dev/implement", { state: "open", limit: 100 });
  const by = Object.fromEntries(list.threads.find((t) => t.id === ids["claimed"])!.exits.map((e) => [e.name, e]));
  expect(by["done"]).toMatchObject({ needs: ["fields.pr"], summary_required: true, reason_required: false });
  expect(by["question"]).toMatchObject({ needs: ["ask"] });
  expect(by["give_up"]).toMatchObject({ needs: [], summary_required: false, reason_required: true });
});

test("open leaves waiting threads out: they have their own tab, and all lists every state", async () => {
  const list = async (state?: string) => (await channelThreads(env.ctx, ada, "dev/implement", { ...(state ? { state } : {}), limit: 100 })).threads.map((t) => t.id);
  expect(await list("open")).not.toContain(ids["waiting"]);
  expect(await list("open")).toEqual(expect.arrayContaining([ids["ready"], ids["claimed"], ids["dependent"]]));
  expect(await list("waiting")).toEqual([ids["waiting"]!]);
  for (const all of [await list("all"), await list()]) expect(all).toEqual(expect.arrayContaining(Object.values(ids)));
  // Unfinished is open and waiting together: what a lead or a gate means by "in flight".
  expect((await list("unfinished")).sort()).toEqual([...(await list("open")), ...(await list("waiting"))].sort());
  expect(await list("unfinished")).toContain(ids["waiting"]!);
  expect(await list("unfinished")).not.toContain(ids["settled"]!);
});

test("the CLI lists unfinished threads by default, waiting ones included; --state open leaves them out", async () => {
  const { mue, stop } = await cli();
  try {
    const listed = async (...args: string[]) => {
      const r = await mue("ada", ["threads", "dev/implement", "--limit", "100", ...args, "--json"]);
      expect(r.exit).toBe(0);
      return (JSON.parse(r.out) as { threads: { id: string }[] }).threads.map((t) => t.id);
    };
    expect(await listed()).toContain(ids["waiting"]!);
    expect(await listed()).toContain(ids["ready"]!);
    expect(await listed()).not.toContain(ids["settled"]!);
    expect((await listed("--state", "unfinished")).sort()).toEqual((await listed()).sort());
    expect(await listed("--state", "open")).not.toContain(ids["waiting"]!);
  } finally {
    stop();
  }
});

test("a done exit that needs nothing is one click, on the thread page and for a selection", async () => {
  const post = async (title: string) => (await w.postRoot(env.ctx, ada, "selinbox", { title, body: title })).id;
  const [a, b, c] = [await post("Mail a"), await post("Mail b"), await post("Mail c")];
  // The thread page's exits say what each needs, as the rows' do.
  const page = await threadDetail(env.ctx, ada, a);
  expect(quickDone(page.exits)).toMatchObject({ name: "done", kind: "settle", needs: [] });
  const implement = await threadDetail(env.ctx, ada, ids["claimed"]!);
  expect(implement.exits.find((e) => e.name === "done")).toMatchObject({ needs: ["fields.pr"], summary_required: true });
  expect(quickDone(implement.exits)).toBeUndefined();
  const rows = (await channelThreads(env.ctx, ada, "selinbox", { state: "open", limit: 100 })).threads;
  expect(allQuickDone(rows)).toBe(true);
  expect(allQuickDone((await channelThreads(env.ctx, ada, "dev/implement", { state: "open", limit: 100 })).threads)).toBe(false);
  // Bob reads but may not settle here: no one click for him.
  expect(allQuickDone((await channelThreads(env.ctx, BOB, "selinbox", { state: "open", limit: 100 })).threads)).toBe(false);
  // The click: the exit with nothing else, as the button sends it.
  const app = buildApp(env.ctx);
  const token = await createSession(env.ctx, ada.memberId, "cli");
  const r = await app.request(`/v1/threads/${a}/exit`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ exit: "done" }) });
  expect(r.status).toBe(200);
  expect((await w.getThread(env.sql, a)).state).toBe("settled");
  await w.exitThread(env.ctx, ada, b, { exit: "question", ask: { body: "Later?" } });
  const ids2 = async (state: string) => (await channelThreads(env.ctx, ada, "selinbox", { state, limit: 100 })).threads.map((t) => t.id);
  expect(await ids2("open")).toEqual([c]);
  expect(await ids2("waiting")).toEqual([b]);
  expect(await ids2("done")).toEqual([a]);
});

/** The CLI against this test's server, as `who`; `stdin` is piped in. Stop it with `stop()`. */
async function cli() {
  const app = buildApp(env.ctx);
  const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  const mue = async (who: string, args: string[], stdin?: string) => {
    const token = await createSession(env.ctx, as(who).memberId, "cli");
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
      env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token },
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, exit };
  };
  return { mue, stop: () => { server.stop(true); rmSync(dir, { recursive: true, force: true }); } };
}
const postIn = async (title: string) => (await w.postRoot(env.ctx, ada, "dev/implement", { title, body: "" })).id;

test("a CLI thread verb takes several threads: one line each, a refusal does not stop the rest", async () => {
  const [a, b, c, d] = [await postIn("CLI a"), await postIn("CLI b"), await postIn("CLI c"), await postIn("CLI d")];
  const { mue, stop } = await cli();
  try {
    // The settled thread is refused in the middle; the ones after it are still cancelled.
    expect(await mue("ada", ["cancel", a, ids["settled"]!, b, "--reason", "batch"])).toMatchObject({
      out: `ok      ${a} cancelled\nrefused ${ids["settled"]} state_changed: thread is settled\nok      ${b} cancelled\n`, exit: 4,
    });
    // Arguments after the threads go to each of them.
    expect(await mue("ada", ["priority", c, d, "7"])).toMatchObject({ out: `ok      ${c} ok\nok      ${d} ok\n`, exit: 0 });
    expect((await env.sql`select priority from threads where id = any(${[c, d]})`).map((r) => r["priority"])).toEqual([7, 7]);
    // Bob may not set a priority: refused for each, with the verb's own code and exit status.
    const bob = await mue("bob", ["priority", c, d, "9"]);
    expect(bob.exit).toBe(5);
    expect(bob.out.split("\n").filter(Boolean).map((l) => l.split(" ")[0])).toEqual(["refused", "refused"]);
    // exit takes --thread more than once; --json gives one entry per thread.
    const json = await mue("ada", ["exit", "give_up", "--thread", c, "--thread", a, "--reason", "no", "--json"]);
    expect(json.exit).toBe(4);
    expect(JSON.parse(json.out).map((r: { thread: string; ok: boolean }) => [r.thread, r.ok])).toEqual([[c, true], [a, false]]);
    // One thread: unchanged.
    expect(await mue("ada", ["cancel", d])).toMatchObject({ out: "cancelled\n", exit: 0 });
  } finally {
    stop();
  }
});

// A batch reports the end state asked for, not an ordering artefact: q, under p, is cancelled by p's cascade first.
test("a CLI cascade reports a selected thread under another as cancelled, not refused", async () => {
  const [p, q] = [await postIn("CLI p"), await postIn("CLI q")];
  await env.sql`insert into thread_deps (thread_id, depends_on_id) values (${q}, ${p})`;
  const { mue, stop } = await cli();
  try {
    expect(await mue("ada", ["cancel", p, q, "--cascade"])).toMatchObject({ out: `ok      ${p} cancelled\nok      ${q} cancelled\n`, exit: 0 });
  } finally {
    stop();
  }
});

// Shared inputs are read once: stdin reaches every thread, not only the first.
test("a CLI verb given several threads hands each the same stdin", async () => {
  const [r1, r2] = [await postIn("CLI r1"), await postIn("CLI r2")];
  const { mue, stop } = await cli();
  try {
    expect(await mue("ada", ["reply", r1, r2, "--body", "@-"], "from stdin\n")).toMatchObject({ exit: 0 });
    const posts = await env.sql<{ thread_id: string; body: string }[]>`select thread_id, body from messages where kind = 'post' and thread_id = any(${[r1, r2]}) order by thread_id`;
    expect(posts.map((m) => [m.thread_id, m.body.trim()])).toEqual([r1, r2].sort().map((t) => [t, "from stdin"]));
  } finally {
    stop();
  }
});

// Invariant: a thread's process is its pin. Two threads claimed under one revision keep its `done` after the channel
// renames it `finished`; the list row offers what the thread page does, and the batch settles both.
test("each row's exits come from its pinned configuration, and a batch finishes rows on an older pin", async () => {
  const yaml = (exit: string) => `schema: 1\nid: ch_selpin\ntitle: Pinned exits\nprocess:\n  exits:\n    ${exit}: { kind: settle, summary: { required: false } }\n    give_up: { kind: fail, reason: { required: true } }\n`;
  const apply = async (exit: string) => {
    const d = await createDraft(env.ctx, ada.memberId, { "channels/selpin/channel.yaml": yaml(exit) }, `select pin ${exit}`);
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  };
  await apply("done");
  const claimed = async (title: string) => {
    const id = (await w.postRoot(env.ctx, ada, "selpin", { title, body: "" })).id;
    await w.claim(env.ctx, ada, id);
    return id;
  };
  const [a, b] = [await claimed("Pin a"), await claimed("Pin b")];
  await apply("finished");
  const c = await claimed("Pin c");
  const list = await channelThreads(env.ctx, ada, "selpin", { state: "open", limit: 100 });
  const rows = Object.fromEntries(list.threads.map((t) => [t.id, t]));
  for (const id of [a, b, c]) expect(rows[id]!.exits.map((e) => e.name)).toEqual((await threadDetail(env.ctx, ada, id)).exits.map((e) => e.name));
  expect(rows[a]).toMatchObject({ pinned_old: true, exits: [{ name: "done" }, { name: "give_up" }] });
  expect(rows[c]).toMatchObject({ pinned_old: false, exits: [{ name: "finished" }, { name: "give_up" }] });
  const go = eligible("exit", list.threads, { exit: "done", summary: "both" });
  expect(go.map((t) => t.id).sort()).toEqual([a, b].sort());
  for (const t of go) {
    const [, , body] = request("exit", t.id, { exit: "done", summary: "both" }, t.exits);
    await w.exitThread(env.ctx, ada, t.id, body as never);
  }
  expect((await env.sql`select state from threads where id = any(${[a, b]})`).map((r) => r["state"])).toEqual(["settled", "settled"]);
});

test("a cascade's successors are listed by ID, so overlapping selections count each once", async () => {
  const post = async (title: string) => (await w.postRoot(env.ctx, ada, "dev/implement", { title, body: "" })).id;
  const dep = (t: string, on: string) => env.sql`insert into thread_deps (thread_id, depends_on_id) values (${t}, ${on})`;
  // Diamond: C after A and after B. Chain: Y after X, Z after Y.
  const [A, B, C, X, Y, Z] = [await post("Diamond A"), await post("Diamond B"), await post("Diamond C"), await post("Chain X"), await post("Chain Y"), await post("Chain Z")];
  await dep(C, A); await dep(C, B); await dep(Y, X); await dep(Z, Y);
  const list = await channelThreads(env.ctx, ada, "dev/implement", { state: "open", limit: 100 });
  const of = (...want: string[]) => list.threads.filter((t) => want.includes(t.id));
  expect(of(A)[0]!.below).toEqual([C]);
  expect(cascadeCount(of(A, B))).toEqual({ n: 1, more: false });
  expect(of(X)[0]).toMatchObject({ successors: 2, below: [Y, Z].sort() });
  expect(cascadeCount(of(X, Y))).toEqual({ n: 1, more: false });
});

// Invariant: what is shown about other threads is filtered by the viewer's current read. Bob owns a root whose
// successor is in a channel he cannot read; the cancel itself still walks it.
async function hiddenSuccessor() {
  const d = await createDraft(env.ctx, ada.memberId, { "channels/selhidden/channel.yaml": "schema: 1\nid: ch_selhidden\ntitle: Hidden\naccess:\n  restricted: true\n" }, "select hidden");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const root = (await w.postRoot(env.ctx, BOB, "dev/implement", { title: "Bob's root", body: "" })).id;
  const hidden = (await w.postRoot(env.ctx, ada, "selhidden", { title: "Hidden successor", body: "" })).id;
  await env.sql`insert into thread_deps (thread_id, depends_on_id) values (${hidden}, ${root})`;
  const row = async (who: Actor) => (await channelThreads(env.ctx, who, "dev/implement", { state: "open", limit: 100 })).threads.find((t) => t.id === root)!;
  return { root, hidden, row };
}

test("a successor in a channel the viewer cannot read is not counted", async () => {
  const { hidden, row } = await hiddenSuccessor();
  expect((await row(BOB)).can.cancel).toBe(true);
  expect((await row(BOB)).successors).toBe(0);
  expect((await row(ada)).successors).toBe(1);
  await w.threadVerb(env.ctx, ada, hidden, "cancel", {});
  expect((await row(BOB)).successors).toBe(0);
});

test("a successor in a channel the viewer cannot read is not listed by ID", async () => {
  const { hidden, row } = await hiddenSuccessor();
  expect((await row(BOB)).below).toEqual([]);
  expect((await row(ada)).below).toEqual([hidden]);
});
