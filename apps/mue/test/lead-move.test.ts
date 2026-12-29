// A lead claim is seen through its thread's *current* channel (ADR 0009; I1, I3, I11):
// when `leads:` moves, admission, the kill switch, runs, claim events and transcript sensitivity all follow the
// thread, and `claims.channel_id` stays only a record of where the wake started.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import * as files from "../src/server/files.ts";
import { kill } from "../src/server/ops.ts";
import { listRuns, putTranscript } from "../src/server/transcripts.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
const who = new Map<string, Actor>();
const as = (h: string) => who.get(h)!;
const id = (h: string) => as(h).memberId;

const RUN = "process:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";
/** A leads channel: who reads it besides the lead, and whether it is paused or sensitive. */
const CH = (cid: string, reader: string, o: { paused?: boolean; sensitive?: boolean } = {}) =>
  `schema: 1\nid: ${cid}\ntitle: ${cid}\n${RUN}ops:\n  agents: [claude]\n${o.paused ? "  paused: true\n" : ""}`
  + `access:\n${o.sensitive ? "  sensitive: true\n" : ""}  grants:\n    read: [member:ada, member:${reader}, member:claude]\n    post: [member:ada, member:${reader}, member:claude]\n`;

async function apply(f: Record<string, string | null>) {
  const d = await createDraft(env.ctx, id("ada"), f, "lead move test");
  await mergeDraft(env.ctx, { memberId: id("ada"), sessionKind: "cli" }, d.id, d.version, d.diff_hash);
}
/** Name the leads channel (every lead thread moves to it), with A and B as given. */
const setup = async (leads: "la" | "lb", a: Parameters<typeof CH>[2] = {}, b: Parameters<typeof CH>[2] = {}) => {
  const inst = (await active(env.ctx)).files["ops/installation.yaml"]!.replace(/\nleads: .*/, "");
  await apply({ "channels/la/channel.yaml": CH("ch_la", "bea", a), "channels/lb/channel.yaml": CH("ch_lb", "cal", b), "ops/installation.yaml": `${inst.trimEnd()}\nleads: ${leads}\n` });
};
const code = (e: unknown) => (e as Problem).code;
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const claimant = (o: w.Offer): Actor => ({ memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id });
const offer = () => w.offer(env.ctx, id("claude"), null, false, "lead");
const project = async (slug: string) => (await content.createProject(env.ctx, as("ada"), { slug, title: `Project ${slug}`, goal: "A goal.", lead: "claude" })).lead_thread!;
const claimRow = async (cid: string) => (await env.sql<{ status: string; end_reason: string | null; channel_id: string }[]>`select status, end_reason, channel_id from claims where id = ${cid}`)[0]!;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  who.set("ada", env.actor("ada"));
  const snap0 = await active(env.ctx);
  await apply({
    "people/members/bea.yaml": "id: mb_lmbea\nname: Bea\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/cal.yaml": "id: mb_lmcal\nname: Cal\nkind: human\nrole: member\nteams: [people]\n",
    "channels/la/channel.yaml": CH("ch_la", "bea"),
    "channels/lb/channel.yaml": CH("ch_lb", "cal"),
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: la\n`,
    "policies/leads/default.md": "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n",
  });
  const snap = await active(env.ctx);
  for (const h of ["bea", "cal", "claude"]) who.set(h, { memberId: snap.byHandle.get(h)!, sessionKind: "cli" });
  await env.sql`insert into hosts (member_id, adverts) values (${id("claude")}, ${env.sql.json({
    workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
  } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
});
afterEach(async () => {
  await env.sql`update kill_switches set lifted_at = now() where lifted_at is null`;
  for (const c of await env.sql<{ id: string }[]>`select id from claims where kind = 'lead' and status <> 'ended'`) await env.sql.begin((t) => w.endClaim(t as never, c.id, "lead_idle"));
  await env.sql`update projects set retired = true`;
});
afterAll(() => env.close());

describe("admission reads the thread's current channel (I3)", () => {
  for (const into of ["paused", "killed"] as const) {
    for (const phase of ["offered", "active", "stale"] as const) {
      test(`an ${phase} wake moved into a ${into} channel ends: no activation, cancelled, never revived`, async () => {
        await setup("la");
        const lt = await project(`mv-${into}-${phase}`);
        const o = (await offer())!;
        expect(o.thread.id).toBe(lt);
        if (phase !== "offered") await w.claim(env.ctx, claimant(o), lt);
        if (phase === "stale") {
          await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${o.claim_id}`;
          await w.sweep(env.ctx);
          expect((await claimRow(o.claim_id)).status).toBe("stale");
        }
        await setup("lb", {}, { paused: into === "paused" });
        if (into === "killed") {
          const k = await kill(env.ctx, as("ada"), { scope: "channel_tree", target: "lb", reason: "test", mode: "stop" });
          expect(k.ended_claims).toBe(1);
          expect(await claimRow(o.claim_id)).toMatchObject({ status: "ended", end_reason: "killed", channel_id: "ch_la" });
          expect((await w.getThread(env.sql, lt)).state).toBe("lead");
        }
        if (phase === "offered") expect(code(await fails(w.claim(env.ctx, claimant(o), lt)))).toBe(into === "killed" ? "claim_superseded" : "offer_lapsed");
        const hb = (await w.heartbeat(env.ctx, id("claude"), [{ claim_id: o.claim_id }])).claims[0]!;
        expect(hb).toMatchObject({ claim_status: "ended", cancel: true, follow_ups: [] });
        expect(await offer()).toBeNull();
      });
    }
  }
});

describe("a lead claim's runs, events and transcripts follow its thread (R1-2, R2)", () => {
  test("after leads: moves, the run is listed to the new channel's readers only, filtered before the limit; later events follow it", async () => {
    await setup("la");
    const lt = await project("runs");
    const o = (await offer())!;
    await w.claim(env.ctx, claimant(o), lt);
    await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "idle" });
    // 500 newer runs in a channel cal cannot read: a limit before access would leave the lead's run out.
    const work = await w.postRoot(env.ctx, as("ada"), "la", { title: "Busy work", body: "" });
    await env.sql`insert into claims (id, thread_id, channel_id, member_id, kind, status, created_at, ended_at, end_reason)
      select 'cl_01busy' || lpad(g::text, 18, '0'), ${work.id}, 'ch_la', ${id("ada")}, 'human', 'ended', now(), now() + interval '1 minute', 'released'
      from generate_series(1, 500) g`;
    await setup("lb");
    const runs = async (h: string, q = {}) => (await listRuns(env.ctx, as(h), q)).filter((r) => r.thread === lt);
    expect((await runs("cal")).map((r) => r.claim)).toEqual([o.claim_id]);
    expect((await runs("cal"))[0]!.channel).toBe("lb");
    expect((await runs("cal", { channel: "lb" })).map((r) => r.claim)).toEqual([o.claim_id]);
    expect(await runs("bea")).toEqual([]);
    expect(await runs("bea", { channel: "la" })).toEqual([]);
    // A transcript uploaded after the move announces itself in the new channel.
    await putTranscript(env.ctx, id("claude"), o.claim_id, { level: "normal", summary: "Done.", transcript: "Talked." });
    const [summarized] = await env.sql<{ channel_id: string }[]>`select channel_id from events where claim_id = ${o.claim_id} and kind = 'run.summarized'`;
    expect(summarized!.channel_id).toBe("ch_lb");
    // A live wake: every claim event is in the thread's channel at that moment. A move ends the wake (its trust names
    // the channel it was built in), and that end is announced where the thread is now, not where the wake started.
    await content.leadMessage(env.ctx, as("ada"), "runs", "After the move.");
    const next = (await offer())!;
    await w.claim(env.ctx, claimant(next), lt);
    await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${next.claim_id}`;
    await w.sweep(env.ctx);
    await w.heartbeat(env.ctx, id("claude"), [{ claim_id: next.claim_id }]);
    await setup("la");
    expect((await w.heartbeat(env.ctx, id("claude"), [{ claim_id: next.claim_id }])).claims[0]).toMatchObject({ end_reason: "lead_revoked", cancel: true });
    const evs = await env.sql<{ kind: string; channel_id: string }[]>`select kind, channel_id from events where claim_id = ${next.claim_id} and kind like 'claim.%' order by id`;
    expect(evs.map((e) => e.kind)).toEqual(["claim.offered", "claim.activated", "claim.stale", "claim.revived", "claim.ended"]);
    expect(evs.map((e) => e.channel_id)).toEqual(["ch_lb", "ch_lb", "ch_lb", "ch_lb", "ch_la"]);
    expect((await claimRow(next.claim_id)).channel_id).toBe("ch_lb");
  });

  for (const [from, to] of [["sensitive", "ordinary"], ["ordinary", "sensitive"]] as const) {
    test(`a first transcript uploaded after a move from a ${from} channel into a ${to} one is sensitive`, async () => {
      await setup("la", { sensitive: from === "sensitive" });
      const lt = await project(`tr-${from}`);
      const o = (await offer())!;
      await w.claim(env.ctx, claimant(o), lt);
      await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "idle" });
      await setup("lb", {}, { sensitive: to === "sensitive" });
      expect(await putTranscript(env.ctx, id("claude"), o.claim_id, { level: "normal", summary: "Done.", transcript: "Talked." })).toEqual({ level: "none" });
      const [s] = await env.sql<{ sensitive: boolean }[]>`select sensitive from session_summaries where claim_id = ${o.claim_id}`;
      expect(s!.sensitive).toBe(true);
    });
  }
});

test("a lead claim's files are refused after its thread moves into a paused channel (I11)", async () => {
  await setup("la");
  const lt = await project("files");
  const f = await files.upload(env.ctx, as("ada"), { name: "a.txt", mime: "text/plain", bytes: new TextEncoder().encode("a"), target: lt });
  await w.reply(env.ctx, as("ada"), lt, "A file.", false, [f.id]);
  const o = (await offer())!;
  await w.claim(env.ctx, claimant(o), lt);
  expect((await files.forClaim(env.ctx, id("claude"), o.claim_id, f.id)).id).toBe(f.id);
  await setup("lb", {}, { paused: true });
  expect(code(await fails(files.forClaim(env.ctx, id("claude"), o.claim_id, f.id)))).toBe("not_found");
});
