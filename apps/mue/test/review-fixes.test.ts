import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { issueTicketAs } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { seedFiles } from "../src/server/seed.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const agentId = (handle: string) => env.snap.byHandle.get(handle)!;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof Problem) return e.code;
    throw e;
  }
}

async function apply(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "test");
  return mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
}

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  // One wrapper per agent member (ADR 0002).
  for (const m of ["claude", "codex"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${agentId(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 25,
      runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }, { provider: "codex", model: "gpt-6.1-sol", efforts: ["high", "medium", "low"] }],
    } as never)})`;
  }
});
afterAll(() => env.close());

describe("authority", () => {
  test("claim tokens cannot mint tickets; agents cannot lock through sessions", async () => {
    await w.postRoot(env.ctx, ada, "dev/implement", { title: "t1", body: "" });
    const o = (await w.offer(env.ctx, agentId("claude")))!;
    const claimActor: Actor = { memberId: env.snap.byHandle.get("claude")!, sessionKind: "claim", claimId: o.claim_id };
    expect(await code(issueTicketAs(env.ctx, claimActor, "cli-login", "claude"))).toBe("forbidden");
    const other = await w.postRoot(env.ctx, ada, "dev/implement", { title: "t2", body: "" });
    expect(await code(w.claim(env.ctx, env.actor("claude"), other.id))).toBe("forbidden");
    await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome: "host_terminating" });
    for (const id of [o.thread.id, other.id]) await w.threadVerb(env.ctx, ada, id, "cancel");
  });

  test("a scoped claim reads only its named threads", async () => {
    const secret = await w.postRoot(env.ctx, ada, "ops", { title: "admin only", body: "" });
    await apply({ "channels/ops/channel.yaml": (await active(env.ctx)).files["channels/ops/channel.yaml"]!.replace("read: [role:member]", "read: [role:admin]") });
    const scoped: Actor = { memberId: env.snap.byHandle.get("codex")!, sessionKind: "claim", scope: { verbs: ["cancel"], threads: ["th_other"] } };
    expect(await code(w.reply(env.ctx, scoped, secret.id, "hi"))).toBe("not_found");
  });

  test("activation rechecks expiry and current work grants", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/review", { title: "act", body: "" });
    const o = (await w.offer(env.ctx, agentId("codex")))!;
    expect(o.thread.id).toBe(th.id);
    await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${o.claim_id}`;
    expect(await code(w.hostClaimActivate(env.ctx, agentId("codex"), o.claim_id))).toBe("offer_lapsed");
    await w.sweep(env.ctx);
    const o2 = (await w.offer(env.ctx, agentId("codex")))!;
    const path = "channels/dev/review/channel.yaml";
    await apply({ [path]: (await active(env.ctx)).files[path]!.replace("member:codex", "member:claude") });
    expect(await code(w.hostClaimActivate(env.ctx, agentId("codex"), o2.claim_id))).toBe("offer_lapsed");
    expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });
});

describe("graphs and pins", () => {
  test("sibling dependency cycles are refused", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const p = "channels/dev/implement/channel.yaml";
    const cyc = files[p]!.replace("        - id: review\n", "        - id: review\n          after: [other]\n") .replace("          body: optional\n", "          body: optional\n        - id: other\n          channel: ../review\n          after: [review]\n");
    expect(() => compile("cf", { ...files, [p]: cyc })).toThrow(/cycle/);
  });

  test("a channel that live pins route to cannot be removed", async () => {
    const snap = await active(env.ctx);
    const th = await w.postRoot(env.ctx, ada, "people/decide", { title: "pinned", body: "" });
    const impl = "channels/people/decide/channel.yaml";
    const routed = snap.files[impl]!.replace("    dropped:\n", "    escalate:\n      kind: settle\n      create:\n        - { id: m, channel: /dev/merge }\n    dropped:\n");
    await apply({ [impl]: routed });
    const t2 = await w.postRoot(env.ctx, ada, "people/decide", { title: "routes to merge", body: "" });
    // Remove both the route and the merge channel: the older pin of t2 still needs it.
    const cur = await active(env.ctx);
    const review = "channels/dev/review/channel.yaml";
    expect(await code(apply({
      [impl]: cur.files[impl]!.replace(/    escalate:[\s\S]*?    dropped:\n/, "    dropped:\n"),
      [review]: cur.files[review]!.replace("channel: ../merge", "channel: ../implement"),
      "channels/dev/merge/channel.yaml": null,
    }))).toBe("channel_routed");
    for (const id of [th.id, t2.id]) await w.threadVerb(env.ctx, ada, id, "cancel");
  });

  test("a new wait closes the older ask, so answering it wakes nothing", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "double wait", body: "" });
    await w.exitThread(env.ctx, ada, th.id, { exit: "question", ask: { body: "first?", options: ["a", "b"] } });
    const [first] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.exitThread(env.ctx, ada, th.id, { exit: "question", ask: { body: "second?", options: ["c", "d"] } });
    expect(await code(w.answerAsk(env.ctx, ada, first!.id, "a"))).toBe("ask_closed");
    expect((await w.getThread(env.sql, th.id)).state).toBe("waiting");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });
});

test("a full capped channel does not starve other runnable work", async () => {
  // Fill dev/implement (max_concurrent 2), then queue more of it ahead of a resolver-style thread.
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) ids.push((await w.postRoot(env.ctx, ada, "dev/implement", { title: `cap ${i}`, body: "" })).id);
  const a = (await w.offer(env.ctx, agentId("claude")))!;
  const b = (await w.offer(env.ctx, agentId("claude")))!;
  const other = await w.postRoot(env.ctx, ada, "dev/review", { title: "lower priority but runnable", body: "" });
  await env.sql`update threads set eff_prio = 50000 where id = ${other.id}`;
  // Codex has no claim in implement, so make claude work review too for this test.
  const path = "channels/dev/review/channel.yaml";
  const cur = (await active(env.ctx)).files[path]!;
  await apply({ [path]: cur.replace(/work: \[member:\w+\]/, "work: [member:claude]") });
  const c = await w.offer(env.ctx, agentId("claude"));
  expect(c?.thread.id).toBe(other.id);
  for (const o of [a, b, c!]) await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome: "host_terminating" });
  for (const id of [...ids, other.id]) await w.threadVerb(env.ctx, ada, id, "cancel");
});
