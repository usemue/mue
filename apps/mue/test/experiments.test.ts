// Experiments (ADR 0008): the out label (I1), routers resolved before anything else (I2), insert-once assignment
// (I3), pins before entry only (I4), two segment writers with causal membership and outcomes on read (I5), and
// authorisation before aggregation (I6).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parse } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { compile, ConfigError, type Files } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft, type Changes } from "../src/server/config.ts";
import { startTask } from "../src/server/content.ts";
import { armFor, bucketOf, experimentReport, mannWhitney, pinArm, srm, summarize, type AssignmentRow, type SegmentRow } from "../src/server/experiments.ts";
import { inboundOpen } from "../src/server/hooks.ts";
import { opsTick } from "../src/server/schedule.ts";
import { listRuns } from "../src/server/transcripts.ts";
import { channelFlow, failedThreads, threadDetail } from "../src/server/views.ts";
import { armsEdit, editExperiment, endings, rewireArms } from "../src/web/channel-yaml.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const chan = (path: string, id: string, process: string) => `schema: 1\nid: ${id}\ntitle: ${path}\n${process}`;
const router = (id: string, arms: string, to = "../after") => chan(id, id, `process:\n  experiment:\n    salt: v1\n    arms:\n${arms}    out: { to: ${to} }\n`);
const settleTo = (to: string) => `process:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ${to} }]\n`;

const LAB: Files = {
  "channels/lab/channel.yaml": "schema: 1\nid: ch_lab\ntitle: Lab\naccess:\n  grants:\n    claim: [role:member]\n",
  "channels/lab/src/channel.yaml": chan("Source", "ch_lab_src", `process:
  exits:
    go:
      kind: settle
      fields: { pr: { type: url } }
      create:
        - { id: next, channel: ../ab, refs: { github.pr: fields.pr } }
    pick:
      kind: settle
      fields: { to: { type: channel, required: true } }
      create: [{ id: n, channel: fields.to }]
    both:
      kind: settle
      create: [{ id: n, channel: ../ab }, { id: s, channel: ../a2 }]
`),
  "channels/lab/ab/channel.yaml": router("ch_lab_ab", "      - { id: a, channel: ../a1, weight: 50 }\n      - { id: b, channel: ../b1, weight: 50 }\n"),
  "channels/lab/a1/channel.yaml": chan("A1", "ch_lab_a1", `process:
  exits:
    done:
      kind: settle
      fields: { pr: { type: url } }
      create:
        - { id: out, channel: ../ab/out, refs: { github.pr: fields.pr } }
    wrap:
      kind: settle
      create:
        - { id: rev, channel: ../aside }
        - { id: out, channel: ../ab/out, title: "Wrapped: {{thread.title}}", body: "wrap note", after: [rev], refs: { stage: wrapped } }
    loop:
      kind: settle
      create: [{ id: again, channel: ../ab }]
    spawn:
      kind: settle
      create: [{ id: kid, channel: ../a1, new_lineage: true }]
    away:
      kind: settle
      create: [{ id: off, channel: ../after }]
    hop:
      kind: settle
      fields: { to: { type: channel, required: true } }
      create: [{ id: h, channel: fields.to }]
    twin:
      kind: settle
      create: [{ id: l, channel: ../a2 }, { id: r, channel: ../a2 }]
    side:
      kind: settle
      create: [{ id: s, channel: ../aside }]
    give_up: { kind: fail }
`),
  "channels/lab/a2/channel.yaml": chan("A2", "ch_lab_a2", settleTo("../ab/out")),
  "channels/lab/aside/channel.yaml": chan("Aside", "ch_lab_aside", "process:\n  exits:\n    ok: { kind: settle }\n"),
  "channels/lab/b1/channel.yaml": chan("B1", "ch_lab_b1", "process:\n  exits:\n    next:\n      kind: settle\n      create: [{ id: n, channel: ../b2 }]\n"),
  "channels/lab/b2/channel.yaml": chan("B2", "ch_lab_b2", settleTo("../ab/out")),
  "channels/lab/after/channel.yaml": chan("After", "ch_lab_after", `process:
  exits:
    end: { kind: settle }
    back:
      kind: settle
      create: [{ id: again, channel: ../ab }]
`),
  // px: arm p forks a dead-end review beside a loop that waits on it; only the loop reaches out.
  "channels/lab/px/channel.yaml": router("ch_lab_px", "      - { id: p, channel: ../pqa, weight: 1 }\n      - { id: q, channel: ../pq, weight: 1 }\n"),
  "channels/lab/pqa/channel.yaml": chan("PQA", "ch_lab_pqa", `process:
  exits:
    done:
      kind: settle
      create:
        - { id: review, channel: ../prev }
        - { id: loop, channel: ../ploop, after: [review] }
    away:
      kind: settle
      fields: { to: { type: channel, required: true } }
      create: [{ id: off, channel: fields.to }]
`),
  "channels/lab/prev/channel.yaml": chan("PRev", "ch_lab_prev", "process:\n  exits:\n    ok: { kind: settle }\n    no: { kind: fail }\n"),
  "channels/lab/ploop/channel.yaml": chan("PLoop", "ch_lab_ploop", settleTo("../px/out")),
  "channels/lab/pq/channel.yaml": chan("PQ", "ch_lab_pq", settleTo("../px/out")),
  // sx: arm s is a script step whose on_error fallback is outside the arm.
  "channels/lab/sx/channel.yaml": router("ch_lab_sx", "      - { id: s, channel: ../scr, weight: 1 }\n      - { id: t, channel: ../sq, weight: 1 }\n"),
  "channels/lab/scr/channel.yaml": chan("Scr", "ch_lab_scr", "process:\n  script: run.ts\n  on_error: { channel: ../fix }\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../sx/out }]\naccess:\n  grants:\n    work: [member:codex]\n"),
  "channels/lab/scr/run.ts": "console.log('hi')\n",
  "channels/lab/sq/channel.yaml": chan("SQ", "ch_lab_sq", settleTo("../sx/out")),
  "channels/lab/fix/channel.yaml": chan("Fix", "ch_lab_fix", "process:\n  exits:\n    ok: { kind: settle }\n"),
  // sr and sk: experiments only the sample-ratio tests use.
  "channels/lab/sr/channel.yaml": router("ch_lab_sr", "      - { id: s, channel: ../s1, weight: 50 }\n      - { id: t, channel: ../s2, weight: 50 }\n"),
  "channels/lab/s1/channel.yaml": chan("S1", "ch_lab_s1", settleTo("../sr/out")),
  "channels/lab/s2/channel.yaml": chan("S2", "ch_lab_s2", settleTo("../sr/out")),
  "channels/lab/sk/channel.yaml": router("ch_lab_sk", "      - { id: k, channel: ../k1, weight: 50 }\n      - { id: l, channel: ../k2, weight: 50 }\n"),
  "channels/lab/k1/channel.yaml": chan("K1", "ch_lab_k1", settleTo("../sk/out")),
  "channels/lab/k2/channel.yaml": chan("K2", "ch_lab_k2", settleTo("../sk/out")),
  // fork: one lineage with two threads in src, so two of its threads can enter ab at once.
  "channels/lab/fork/channel.yaml": chan("Fork", "ch_lab_fork", "process:\n  exits:\n    two:\n      kind: settle\n      create: [{ id: x, channel: ../src }, { id: y, channel: ../src }]\n"),
  // private: a channel only admins read, outside every arm.
  "channels/lab/private/channel.yaml": chan("Private", "ch_lab_private", "process:\n  exits:\n    ok: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
  "people/members/hal.yaml": `id: mb_${"01exphal".padEnd(26, "0")}\nname: Hal\nkind: human\nrole: member\nteams: [people]\n`,
};

let env: TestEnv;
let ada: Actor;
const as = async (handle: string): Promise<Actor> => ({ memberId: (await active(env.ctx)).byHandle.get(handle)!, sessionKind: "cli" });
/** The problem a call fails with. */
const problem = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a problem"); }, (e: unknown) => {
  if (!(e instanceof Problem)) throw e;
  return e;
});
async function apply(files: Changes, title = "lab"): Promise<void> {
  const d = await createDraft(env.ctx, ada.memberId, files, title);
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
}
/** Run with some files changed, then put the originals back. */
async function withFiles(over: Files, fn: () => Promise<void>): Promise<void> {
  const before = Object.fromEntries(Object.keys(over).filter((k) => LAB[k] !== undefined).map((k) => [k, LAB[k]!]));
  await apply(over, "tweak");
  try {
    await fn();
  } finally {
    await apply(before, "untweak");
  }
}
const restrictRead = (file: string) => LAB[file]!.replace(/\n$/, "") + "\naccess:\n  grants:\n    read: [role:admin]\n";
const errors = (over: Files) => {
  try {
    compile("r", { ...env.snap.files, ...LAB, ...over });
  } catch (e) {
    return (e as ConfigError).invalid.map((i) => i.message).join("\n");
  }
  return "";
};

const thread = (id: string) => w.getThread(env.sql, id);
const lineageOf = async (id: string) => (await thread(id)).lineage_id;
const path = async (id: string) => (await active(env.ctx)).channels.get((await thread(id)).channel_id)!.path;
const assignment = async (lineage: string, routerId = "ch_lab_ab") => (await env.sql<AssignmentRow[]>`select * from experiment_assignments where lineage_id = ${lineage} and channel_id = ${routerId}`)[0];
const segments = async (lineage: string, routerId = "ch_lab_ab") => [...(await env.sql<SegmentRow[]>`select * from experiment_segments where lineage_id = ${lineage} and channel_id = ${routerId} order by seq`)];
const post = (channel: string, title = "work", who: Actor = ada) => w.postRoot(env.ctx, who, channel, { title, body: "do it" });
const exit = (id: string, name: string, fields?: Record<string, string>, who: Actor = ada) => w.exitThread(env.ctx, who, id, { exit: name, ...(fields ? { fields } : {}) });
const childrenOf = (id: string) => env.sql<w.ThreadRow[]>`select * from threads where parent_id = ${id} order by created_at, id`;
const reportLine = async (lineage: string, ref = "lab/ab") => (await experimentReport(env.ctx, ada, ref)).lineages.find((l) => l.lineage === lineage)!;
/** The flow's live counts for a router, beside the same counts derived from the reader's report (ADR 0008 I6):
 *  per arm, the lineages listed or pending; out, the segments closed for that reader. */
async function flowVsReport(who: Actor, ref: string, id: string) {
  const x = (await channelFlow(env.ctx, who)).experiments.find((e) => e.id === id)!;
  const r = await experimentReport(env.ctx, who, ref);
  return {
    flow: { n: Object.fromEntries(x.arms.map((a) => [a.id, a.n])), out_n: x.out_n },
    report: {
      n: Object.fromEntries(r.arms.map((a) => [a.id, a.n_all + r.pending.filter((p) => p.arm === a.id).length])),
      out_n: r.lineages.flatMap((l) => l.segments).filter((s) => s.closed_at).length,
    },
  };
}
/** A lineage pinned to an arm before it enters, then routed in by a caller-chosen successor: the entry thread. */
async function inArm(arm: string, ref = "lab/ab"): Promise<string> {
  const src = await post("lab/src", `into ${arm}`);
  await pinArm(env.ctx, ada, { thread: src.id, arm, experiment: ref });
  return (await exit(src.id, "pick", { to: ref })).successors[0]!.id;
}

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  await apply(LAB);
});
afterAll(() => env.close());

describe("assignment", () => {
  test("the bucket is deterministic and the split follows the weights", () => {
    expect(bucketOf("ch_x", "v1", "th_1")).toBe(bucketOf("ch_x", "v1", "th_1"));
    expect(bucketOf("ch_x", "v2", "th_1")).not.toBe(bucketOf("ch_x", "v1", "th_1"));
    const exp = { arms: [{ id: "a", channelId: "", weight: 70, channels: [] }, { id: "b", channelId: "", weight: 30, channels: [] }] };
    let a = 0;
    for (let i = 0; i < 10_000; i++) if (armFor(exp, bucketOf("ch_x", "v1", `th_${i}`)) === "a") a++;
    expect(a / 10_000).toBeGreaterThan(0.68);
    expect(a / 10_000).toBeLessThan(0.72);
    expect([armFor(exp, 0), armFor(exp, 6999), armFor(exp, 7000), armFor(exp, 9999)]).toEqual(["a", "a", "b", "b"]);
  });

  test("a hand post into the router lands in its hashed arm and opens a segment; the router never holds a thread", async () => {
    const th = await post("lab/ab");
    const row = (await assignment(th.lineage_id))!;
    expect(row.via).toBe("hash");
    expect(row.bucket).toBe(bucketOf("ch_lab_ab", "v1", th.lineage_id));
    expect(row.shares).toEqual({ a: 0.5, b: 0.5 });
    expect(await path(th.id)).toBe(row.arm === "a" ? "lab/a1" : "lab/b1");
    const segs = await segments(th.lineage_id);
    expect(segs.map((s) => [s.arm, [...s.entry_thread_ids], s.closed_at])).toEqual([[row.arm, [th.id], null]]);
  });

  test("an exit successor into the router is routed; the source names only the router", async () => {
    const src = await post("lab/src");
    const r = await exit(src.id, "go", { pr: "https://github.com/x/y/pull/9" });
    const row = (await assignment(src.lineage_id))!;
    expect(r.successors[0]!.channel).toBe(row.arm === "a" ? "ch_lab_a1" : "ch_lab_b1");
    expect([...(await segments(src.lineage_id))[0]!.entry_thread_ids]).toEqual([r.successors[0]!.id]);
  });

  test("a lineage keeps its arm when it loops back, even after the weights change", async () => {
    const id = await inArm("a");
    await withFiles({ "channels/lab/ab/channel.yaml": LAB["channels/lab/ab/channel.yaml"]!.replace("a1, weight: 50", "a1, weight: 1").replace("b1, weight: 50", "b1, weight: 99") }, async () => {
      expect((await exit(id, "loop")).successors[0]!.channel).toBe("ch_lab_a1");
    });
  });

  test("no thread ever lives in a router", async () => {
    const [n] = await env.sql<{ n: number }[]>`select count(*)::int n from threads where channel_id in ('ch_lab_ab', 'ch_lab_px', 'ch_lab_sx')`;
    expect(n!.n).toBe(0);
  });
});

describe("I1: out is a compile-time label", () => {
  test("the compiler rewrites the label to out.to, tags it, and adds no channel", () => {
    const snap = compile("r", { ...env.snap.files, ...LAB });
    expect(snap.byPath.has("lab/ab/out")).toBe(false);
    const done = snap.channels.get("ch_lab_a1")!.process.exits!["done"]!.create![0]!;
    expect(done).toMatchObject({ id: "out", channel: "/lab/after", closes: "ch_lab_ab", refs: { "github.pr": "fields.pr" } });
  });

  test("fields.to naming the out label is refused (not found) for a human and an agent", async () => {
    for (const who of [ada, await as("claude")]) {
      const src = await post("lab/src", "sneak", who);
      const e = await problem(exit(src.id, "pick", { to: "lab/ab/out" }, who));
      expect(e.code).toBe("exit_fields");
      expect(e.extra.invalid).toContainEqual({ path: "fields.to", message: "unknown channel" });
      expect((await childrenOf(src.id)).length).toBe(0);
    }
  });

  test("on_error, the resolver, from_task, new_lineage and count: 0..n naming the label are refused, and so is a real out child", () => {
    const src = LAB["channels/lab/src/channel.yaml"]!;
    expect(errors({ "channels/lab/src/channel.yaml": src.replace("process:\n", "process:\n  on_error: { channel: ../ab/out }\n") })).toContain("on_error.channel '../ab/out' not found");
    expect(errors({ "ops/installation.yaml": env.snap.files["ops/installation.yaml"]!.replace(/^resolver: .*$/m, "resolver: lab/ab/out") })).toContain("unknown resolver channel 'lab/ab/out'");
    const a2 = (spec: string) => ({ "channels/lab/a2/channel.yaml": chan("A2", "ch_lab_a2", `process:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../ab/out }]\n    bad:\n      kind: settle\n      create: [{ id: x, channel: ../ab/out, ${spec} }]\n`) });
    for (const spec of ["from_task: next", "new_lineage: true", "count: 0..n"]) expect(errors(a2(spec))).toContain("exit bad: '../ab/out' closes a segment of lab/ab");
    expect(errors({ "channels/lab/ab/out/channel.yaml": chan("Out", "ch_mine", "") })).toContain("lab/ab/out is the out label of the experiment lab/ab");
    // Only a channel in one of the router's arms may name its label.
    expect(errors({ "channels/lab/src/channel.yaml": `${src}    leak:\n      kind: settle\n      create: [{ id: o, channel: ../ab/out }]\n` })).toContain("only a channel in one of its arms may name it");
  });

  test("a static arm exit into out creates the thread in out.to with after honoured, and refs and options kept", async () => {
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    const r = await exit(id, "wrap");
    const rev = r.successors.find((s) => s.channel === "ch_lab_aside")!;
    const out = r.successors.find((s) => s.channel === "ch_lab_after")!;
    expect(out.state).toBe("blocked");
    const next = await thread(out.id);
    expect([next.title, next.parent_id, next.lineage_id]).toEqual([`Wrapped: into a`, id, lineage]);
    const [root] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${out.id} and kind = 'root'`;
    expect(root!.body).toContain("wrap note");
    expect([...(await env.sql`select key, value from thread_refs where thread_id = ${out.id}`)]).toEqual([{ key: "stage", value: "wrapped" }]);
    expect((await segments(lineage))[0]).toMatchObject({ out_thread_id: id });
    expect((await segments(lineage))[0]!.closed_at).not.toBeNull();
    await exit(rev.id, "ok");
    expect((await thread(out.id)).state).toBe("ready");
  });

  test("a restricted out.to is reachable by a configured static arm exit only", async () => {
    const hal = await as("hal");
    const id = await inArm("a");
    await withFiles({ "channels/lab/after/channel.yaml": LAB["channels/lab/after/channel.yaml"]! + "access:\n  restricted: true\n" }, async () => {
      expect((await problem(post("lab/after", "direct", hal))).status).toBe(404);
      const src = await post("lab/src", "hal's", hal);
      expect((await problem(exit(src.id, "pick", { to: "lab/after" }, hal))).status).toBe(403);
      expect((await problem(exit(src.id, "pick", { to: "lab/ab/out" }, hal))).code).toBe("exit_fields");
      const r = await exit(id, "done", undefined, hal);
      expect(r.successors[0]!.channel).toBe("ch_lab_after");
    });
  });

  test("a tagged successor from a lineage that never entered counts nothing", async () => {
    const th = await post("lab/b2");
    const r = await exit(th.id, "done");
    expect(r.successors[0]!.channel).toBe("ch_lab_after");
    expect(await assignment(th.lineage_id)).toBeUndefined();
    expect(await segments(th.lineage_id)).toEqual([]);
  });

  test("an arm that cannot reach out over static routes is refused, also when only fields.* could reach it", () => {
    expect(errors({ "channels/lab/b2/channel.yaml": chan("B2", "ch_lab_b2", "process:\n  exits:\n    done: { kind: settle }\n") })).toContain("arm b (lab/b1) never reaches lab/ab/out");
    const dynamic = chan("B2", "ch_lab_b2", "process:\n  exits:\n    done:\n      kind: settle\n      fields: { to: { type: channel, required: true } }\n      create: [{ id: n, channel: fields.to }]\n");
    expect(errors({ "channels/lab/b2/channel.yaml": dynamic })).toContain("arm b (lab/b1) never reaches lab/ab/out");
  });
});

describe("I2: routers are resolved first", () => {
  test("createThread refuses a router", async () => {
    const snap = await active(env.ctx);
    const e = await problem(env.sql.begin((t) => w.createThread(t, { channel: snap.channels.get("ch_lab_ab")!, snap, title: "x", body: "", author: { kind: "system", id: null }, trust: "trusted" })));
    expect(e.code).toBe("router_target");
  });

  test("schedules, webhooks and task starts resolve the router", async () => {
    const ab = LAB["channels/lab/ab/channel.yaml"]!;
    await withFiles({ "channels/lab/ab/channel.yaml": `${ab}ops:\n  hooks: { auth: none }\n  schedules:\n    - { id: tick, cron: "* * * * *", title: "Tick {{date}}" }\n` }, async () => {
      await opsTick(env.ctx);
      const [tick] = await env.sql<w.ThreadRow[]>`select * from threads where title like 'Tick %'`;
      expect(["ch_lab_a1", "ch_lab_b1"]).toContain(tick!.channel_id);
      expect((await assignment(tick!.lineage_id))!.via).toBe("hash");
      const hook = await inboundOpen(env.ctx, "ch_lab_ab", new Headers({ "x-delivery-id": "xp1" }), "{}");
      const th = await thread(hook.thread!);
      expect(["ch_lab_a1", "ch_lab_b1"]).toContain(th.channel_id);
      expect((await segments(th.lineage_id)).length).toBe(1);
    });
    const snap = await active(env.ctx);
    let landed = "";
    const e = await env.sql.begin(async (t) => {
      const th = await startTask(env.ctx, t, snap, "pj_none", { id: "tk_none", key: "k", title: "Task", notes: "" }, "lab/ab", { kind: "system", id: null });
      landed = th.channel_id;
      throw new Error("rollback");
    }).catch((x: Error) => x);
    expect(e.message).toBe("rollback");
    expect(["ch_lab_a1", "ch_lab_b1"]).toContain(landed);
  });

  test("on_error and the resolver cannot name a router", () => {
    const src = LAB["channels/lab/src/channel.yaml"]!;
    expect(errors({ "channels/lab/src/channel.yaml": src.replace("process:\n", "process:\n  on_error: { channel: ../ab }\n") })).toContain("on_error.channel '../ab' is an experiment router");
    expect(errors({ "ops/installation.yaml": env.snap.files["ops/installation.yaml"]!.replace(/^resolver: .*$/m, "resolver: lab/ab") })).toContain("resolver 'lab/ab' is an experiment router");
  });

  test("the compiler refuses a router as an arm or out.to, a router with exits, and arms across a sensitive boundary", () => {
    const ab = LAB["channels/lab/ab/channel.yaml"]!;
    expect(errors({ "channels/lab/ab/channel.yaml": ab.replace("../b1", "../px") })).toContain("arm b: channel '../px' is a router");
    expect(errors({ "channels/lab/ab/channel.yaml": ab.replace("to: ../after", "to: ../px") })).toContain("out.to '../px' is a router");
    expect(errors({ "channels/lab/ab/channel.yaml": `${ab}  exits:\n    x: { kind: settle }\n` })).toContain("a router only routes");
    expect(errors({ "channels/lab/b1/channel.yaml": `${LAB["channels/lab/b1/channel.yaml"]!}access:\n  sensitive: true\n` })).toContain("arm b: channel '../b1' crosses a sensitive-tree boundary");
    expect(errors({ "channels/lab/ab/channel.yaml": ab.replace("a1, weight: 50", "a1, weight: 0") })).toContain("arm a: weight must be more than 0");
    expect(errors({ "channels/lab/ab/channel.yaml": ab.replace("../b1", "../nowhere") })).toContain("arm b: channel '../nowhere' not found");
    expect(errors({ "channels/lab/ab/channel.yaml": ab.replace("    out:", "    status: concluded\n    out:") })).toContain("names its winner");
  });

  test("the arm's max_loops applies through the router, and a refusal leaves nothing behind", async () => {
    const capped = LAB["channels/lab/a1/channel.yaml"]!.replace("process:\n  exits:\n", "process:\n  max_loops: 1\n  exits:\n    self:\n      kind: settle\n      create: [{ id: s, channel: ../a1 }]\n");
    const state = async (id: string) => {
      const th = await thread(id);
      const [n] = await env.sql<{ n: number }[]>`select count(*)::int n from threads where lineage_id = ${th.lineage_id}`;
      const segs = await segments(th.lineage_id);
      return { state: th.state, version: th.version, threads: n!.n, segs: segs.map((s) => [s.id, [...s.entry_thread_ids], s.closed_at]) };
    };
    await withFiles({ "channels/lab/a1/channel.yaml": capped }, async () => {
      const d1 = await inArm("a");
      const d2 = (await exit(d1, "self")).successors[0]!;
      const before = await state(d2.id);
      expect((await problem(exit(d2.id, "self"))).code).toBe("max_loops");
      expect(await state(d2.id)).toEqual(before);
      const r1 = await inArm("a");
      const r2 = (await exit(r1, "loop")).successors[0]!;
      expect(r2.channel).toBe("ch_lab_a1");
      const at = await state(r2.id);
      expect(at.threads).toBe(3); // src, the entry and the loop
      expect((await problem(exit(r2.id, "loop"))).code).toBe("max_loops");
      expect(await state(r2.id)).toEqual(at);
    });
  });

  test("a hand post or fields.* successor into a router needs post on every arm entry, whatever the hash", async () => {
    const hal = await as("hal");
    const b1 = LAB["channels/lab/b1/channel.yaml"]!;
    await withFiles({ "channels/lab/b1/channel.yaml": `${b1}access:\n  grants:\n    post: [role:admin]\n` }, async () => {
      for (let i = 0; i < 6; i++) {
        expect((await problem(post("lab/ab", `try ${i}`, hal))).status).toBe(403);
        const src = await post("lab/src", `try ${i}`, hal);
        expect((await problem(exit(src.id, "pick", { to: "lab/ab" }, hal))).status).toBe(403);
        expect(await assignment(src.lineage_id)).toBeUndefined();
      }
    });
    expect((await post("lab/ab", "allowed", hal)).state).toBe("ready");
  });

  test("a removed arm gives 409 arm_retired and nothing moves", async () => {
    const id = await inArm("b");
    const lineage = await lineageOf(id);
    const out = (await exit((await exit(id, "next")).successors[0]!.id, "done")).successors[0]!;
    const ab = LAB["channels/lab/ab/channel.yaml"]!;
    await withFiles({ "channels/lab/ab/channel.yaml": ab.replace("{ id: b,", "{ id: c,") }, async () => {
      expect((await problem(exit(out.id, "back"))).code).toBe("arm_retired");
      expect((await thread(out.id)).state).toBe("ready");
      expect((await assignment(lineage))!.arm).toBe("b");
      expect((await segments(lineage)).length).toBe(1);
    });
  });

  test("retry and reopen keep the channel; rework creates in the original arm channel", async () => {
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    await w.exitThread(env.ctx, ada, id, { exit: "give_up", reason: "stuck" });
    await w.threadVerb(env.ctx, ada, id, "retry");
    expect(await path(id)).toBe("lab/a1");
    await exit(id, "away");
    const again = await w.rework(env.ctx, ada, id, "again");
    expect(await path(again.id)).toBe("lab/a1");
    const rev = (await exit(again.id, "side")).successors[0]!;
    await exit(rev.id, "ok");
    await w.threadVerb(env.ctx, ada, rev.id, "reopen");
    expect(await path(rev.id)).toBe("lab/aside");
    expect((await assignment(lineage))!.arm).toBe("a");
    expect((await segments(lineage)).map((s) => [...s.entry_thread_ids])).toEqual([[id]]);
  });

  test("a channel with open threads cannot become a router", async () => {
    await apply({ "channels/lab/cv/channel.yaml": chan("CV", "ch_lab_cv", "process:\n  exits:\n    end: { kind: settle }\n") }, "cv");
    const th = await post("lab/cv");
    const conv = {
      "channels/lab/cv/channel.yaml": router("ch_lab_cv", "      - { id: a, channel: ../cv1, weight: 1 }\n      - { id: b, channel: ../cv2, weight: 1 }\n"),
      "channels/lab/cv1/channel.yaml": chan("CV1", "ch_lab_cv1", settleTo("../cv/out")),
      "channels/lab/cv2/channel.yaml": chan("CV2", "ch_lab_cv2", settleTo("../cv/out")),
    };
    const d = await createDraft(env.ctx, ada.memberId, conv, "convert");
    expect((await problem(mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash))).code).toBe("router_has_work");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("a webhook delivery paused before its insert while its channel becomes a router lands in an arm", async () => {
    const plain = chan("RC", "ch_lab_rc", "process:\n  exits:\n    end: { kind: settle }\nops:\n  hooks: { auth: none }\n");
    await apply({ "channels/lab/rc/channel.yaml": plain }, "rc");
    // A held, uncommitted delivery with the same id pauses the real one after it read the active configuration.
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const holder = env.sql.begin(async (t) => {
      await t`insert into hook_deliveries (channel_id, delivery_id, raw, headers) values ('ch_lab_rc', 'race1', '{}', '{}')`;
      locked();
      await new Promise<void>((r) => (release = r));
      throw new Error("rollback");
    }).catch(() => {});
    await held;
    const delivery = inboundOpen(env.ctx, "ch_lab_rc", new Headers({ "x-delivery-id": "race1" }), "{}");
    await Bun.sleep(150);
    await apply({
      "channels/lab/rc/channel.yaml": router("ch_lab_rc", "      - { id: a, channel: ../rc1, weight: 1 }\n      - { id: b, channel: ../rc2, weight: 1 }\n").replace(/\n$/, "\nops:\n  hooks: { auth: none }\n"),
      "channels/lab/rc1/channel.yaml": chan("RC1", "ch_lab_rc1", settleTo("../rc/out")),
      "channels/lab/rc2/channel.yaml": chan("RC2", "ch_lab_rc2", settleTo("../rc/out")),
    }, "convert rc");
    release();
    await holder;
    const th = await thread((await delivery).thread!);
    expect(["ch_lab_rc1", "ch_lab_rc2"]).toContain(th.channel_id);
    expect((await assignment(th.lineage_id, "ch_lab_rc"))!.via).toBe("hash");
    expect((await segments(th.lineage_id, "ch_lab_rc")).length).toBe(1);
    const [n] = await env.sql<{ n: number }[]>`select count(*)::int n from threads where channel_id = 'ch_lab_rc'`;
    expect(n!.n).toBe(0);
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
    // Nothing sits in the router, so a later merge still succeeds.
    await apply({ "channels/lab/rc/channel.yaml": chan("RC", "ch_lab_rc", ""), "channels/lab/rc1/channel.yaml": null, "channels/lab/rc2/channel.yaml": null }, "unconvert rc");
  });

  test("reopen, retry and repin refuse a thread left in a channel that has since become a router", async () => {
    await apply({ "channels/lab/old/channel.yaml": chan("Old", "ch_lab_old", "process:\n  exits:\n    end: { kind: settle }\n    give_up: { kind: fail }\n") }, "old");
    const settled = await post("lab/old", "settled");
    await exit(settled.id, "end");
    const failed = await post("lab/old", "failed");
    await w.exitThread(env.ctx, ada, failed.id, { exit: "give_up", reason: "stuck" });
    await apply({
      "channels/lab/old/channel.yaml": router("ch_lab_old", "      - { id: a, channel: ../old1, weight: 1 }\n      - { id: b, channel: ../old2, weight: 1 }\n"),
      "channels/lab/old1/channel.yaml": chan("Old1", "ch_lab_old1", settleTo("../old/out")),
      "channels/lab/old2/channel.yaml": chan("Old2", "ch_lab_old2", settleTo("../old/out")),
    }, "convert old");
    expect((await problem(w.threadVerb(env.ctx, ada, settled.id, "reopen"))).code).toBe("router_target");
    for (const repin of [false, true]) expect((await problem(w.threadVerb(env.ctx, ada, failed.id, "retry", { repin }))).code).toBe("router_target");
    // The failed listing and the thread page say so before anyone tries (ADR 0010).
    const why = "lab/old is now an experiment router: post the work again there";
    expect((await failedThreads(env.ctx, ada)).threads.find((t) => t.id === failed.id)).toMatchObject({ can_retry: false, why_not: why });
    expect(await threadDetail(env.ctx, ada, failed.id)).toMatchObject({ can: { retry: false }, retry_why_not: why });
    expect((await problem(w.threadVerb(env.ctx, ada, settled.id, "repin"))).code).toBe("router_target");
    expect([(await thread(settled.id)).state, (await thread(failed.id)).state]).toEqual(["settled", "failed"]);
    // Nothing unfinished sits in the router, so an unrelated later merge still succeeds.
    await apply({ "channels/lab/unrelated/channel.yaml": chan("Unrelated", "ch_lab_unrelated", "") }, "unrelated");
    await apply({ "channels/lab/old/channel.yaml": chan("Old", "ch_lab_old", ""), "channels/lab/old1/channel.yaml": null, "channels/lab/old2/channel.yaml": null }, "unconvert old");
  });
});

describe("I3: assignment is insert-once", () => {
  test("two concurrent first entries, start order reversed by a held source lock, land in one arm and one segment", async () => {
    const root = await post("lab/fork", "lock order");
    const [x, y] = (await exit(root.id, "two")).successors;
    // A third transaction holds x's row, so x's exit starts first (its now() is earlier) and waits.
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const holder = env.sql.begin(async (t) => {
      await t`select 1 from threads where id = ${x!.id} for update`;
      locked();
      await new Promise<void>((r) => (release = r));
    });
    await held;
    const late = exit(x!.id, "go");
    await Bun.sleep(150);
    const early = await exit(y!.id, "go");
    release();
    await holder;
    const joined = await late;
    expect(joined.successors[0]!.channel).toBe(early.successors[0]!.channel);
    const segs = await segments(root.lineage_id);
    expect(segs.length).toBe(1);
    expect([...segs[0]!.entry_thread_ids]).toEqual([early.successors[0]!.id, joined.successors[0]!.id]);
    const [xt] = await env.sql<{ created_at: Date }[]>`select created_at from threads where id = ${joined.successors[0]!.id}`;
    expect(segs[0]!.opened_at.getTime()).toBeLessThanOrEqual(xt!.created_at.getTime());
    expect((await reportLine(root.lineage_id)).stats.threads).toBe(2);
  });
});

describe("I4: a pin is only allowed before entry", () => {
  test("a pin before entry beats the hash", async () => {
    const src = await post("lab/src");
    const hashed = armFor((await active(env.ctx)).channels.get("ch_lab_ab")!.experiment!, bucketOf("ch_lab_ab", "v1", src.lineage_id));
    const other = hashed === "a" ? "b" : "a";
    expect(await pinArm(env.ctx, ada, { thread: src.id, arm: other, experiment: "lab/ab" })).toMatchObject({ experiment: "lab/ab", arm: other });
    expect((await exit(src.id, "go")).successors[0]!.channel).toBe(other === "a" ? "ch_lab_a1" : "ch_lab_b1");
    expect((await assignment(src.lineage_id))!.via).toBe("pin");
  });

  test("a pin after entry is refused for the same and the other arm", async () => {
    const th = await post("lab/ab");
    const arm = (await assignment(th.lineage_id))!.arm;
    for (const to of ["a", "b"]) expect((await problem(pinArm(env.ctx, ada, { thread: th.id, arm: to, experiment: "lab/ab" }))).code).toBe("already_assigned");
    expect(await assignment(th.lineage_id)).toMatchObject({ arm, via: "hash" });
  });

  test("can.pin offers the experiment page's Pin to exactly whoever pinArm admits", async () => {
    const hal = await as("hal");
    for (const [who, may] of [[ada, true], [hal, false], [{ ...ada, untrusted: true }, false]] as const) {
      expect((await experimentReport(env.ctx, who, "lab/ab")).can.pin).toBe(may);
      const src = await post("lab/src");
      const pinned = await pinArm(env.ctx, who, { thread: src.id, arm: "a", experiment: "lab/ab" }).then(() => true, () => false);
      expect(pinned).toBe(may);
    }
  });

  test("a refused pin reveals no experiment the actor cannot read", async () => {
    const routers = ["channels/lab/ab/channel.yaml", "channels/lab/px/channel.yaml", "channels/lab/sx/channel.yaml", "channels/lab/sr/channel.yaml", "channels/lab/sk/channel.yaml"];
    await withFiles(Object.fromEntries(routers.map((f) => [f, restrictRead(f)])), async () => {
      const hal = await as("hal"), codex = await as("codex");
      const th = await post("lab/src", "mine", hal);
      // An ordinary member is refused before any lookup; an operator sees only what it can read.
      for (const [who, status] of [[hal, 403], [codex, 404]] as const) {
        for (const input of [{ thread: th.id, arm: "a" }, { thread: th.id, arm: "a", experiment: "lab/ab" }, { thread: "th_00000000000000000000000000", arm: "a", experiment: "lab/ab" }]) {
          const e = await problem(pinArm(env.ctx, who, input));
          expect(e.status).toBe(input.thread === th.id || who === hal ? status : 404);
          expect(JSON.stringify(e.toJSON())).not.toMatch(/lab\/(ab|px|sx|sr|sk)/);
        }
      }
      expect(await assignment(th.lineage_id)).toBeUndefined();
    });
  });
});

describe("I5: segments, membership and outcomes", () => {
  test("out closes the segment; a hand-off with refs reaches out.to", async () => {
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    const r = await w.exitThread(env.ctx, ada, id, { exit: "done", summary: "Built it", fields: { pr: "https://github.com/x/y/pull/7" } });
    const next = await thread(r.successors[0]!.id);
    expect([next.channel_id, next.state, next.lineage_id]).toEqual(["ch_lab_after", "ready", lineage]);
    const [root] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${next.id} and kind = 'root'`;
    expect(root!.body).toContain("Built it");
    expect([...(await env.sql`select key, value from thread_refs where thread_id = ${next.id}`)]).toEqual([{ key: "github.pr", value: "https://github.com/x/y/pull/7" }]);
    const [seg] = await segments(lineage);
    expect(seg!.out_thread_id).toBe(id);
    expect((await reportLine(lineage)).outcome).toBe("out");
  });

  test("a sibling forked outside the router is not a member, and its out exit leaves the segment open", async () => {
    const src = await post("lab/src", "siblings");
    await pinArm(env.ctx, ada, { thread: src.id, arm: "a", experiment: "lab/ab" });
    const r = await exit(src.id, "both");
    const entry = r.successors.find((s) => s.channel === "ch_lab_a1")!;
    const sibling = r.successors.find((s) => s.channel === "ch_lab_a2")!;
    await exit(sibling.id, "done");
    expect((await segments(src.lineage_id))[0]!.closed_at).toBeNull();
    const line = await reportLine(src.lineage_id);
    expect(line.segments[0]!.threads.map((x) => x.id)).toEqual([entry.id]);
    expect(line.outcome).toBe("open");
  });

  test("a dead-end parallel branch inside the arm is not an escape", async () => {
    const id = await inArm("p", "lab/px");
    const lineage = await lineageOf(id);
    const r = await exit(id, "done");
    const review = r.successors.find((s) => s.channel === "ch_lab_prev")!;
    const loop = r.successors.find((s) => s.channel === "ch_lab_ploop")!;
    await exit(review.id, "ok");
    expect((await reportLine(lineage, "lab/px")).outcome).toBe("open");
    await exit(loop.id, "done");
    const line = await reportLine(lineage, "lab/px");
    expect(line.outcome).toBe("out");
    expect(line.segments[0]!.threads.map((x) => x.channel).sort()).toEqual(["lab/ploop", "lab/pqa", "lab/prev"]);
  });

  test("escaped, failed, cancelled and ended are derived on read, and are provisional", async () => {
    const away = await inArm("a");
    await exit(away, "away");
    expect((await reportLine(await lineageOf(away))).outcome).toBe("escaped");
    const failing = await inArm("a");
    await w.exitThread(env.ctx, ada, failing, { exit: "give_up", reason: "stuck" });
    expect((await reportLine(await lineageOf(failing))).outcome).toBe("failed");
    await w.threadVerb(env.ctx, ada, failing, "retry");
    expect((await reportLine(await lineageOf(failing))).outcome).toBe("open");
    const cancelled = await inArm("b");
    await w.threadVerb(env.ctx, ada, cancelled, "cancel");
    expect((await reportLine(await lineageOf(cancelled))).outcome).toBe("cancelled");
    // A pre-existing segment row is never rewritten by those verbs.
    expect((await segments(await lineageOf(cancelled)))[0]!.closed_at).toBeNull();
  });

  test("rework after failure, then out, gives out", async () => {
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    await w.exitThread(env.ctx, ada, id, { exit: "give_up", reason: "stuck" });
    const again = await w.rework(env.ctx, ada, id, "try again");
    await exit(again.id, "done");
    expect((await segments(lineage))[0]).toMatchObject({ out_thread_id: again.id });
    expect((await reportLine(lineage)).outcome).toBe("out");
  });

  test("out, router, out gives two segments and n = 1", async () => {
    const id = await inArm("b");
    const lineage = await lineageOf(id);
    const n0 = (await experimentReport(env.ctx, ada, "lab/ab")).arms.find((a) => a.id === "b")!.n_all;
    const first = (await exit((await exit(id, "next")).successors[0]!.id, "done")).successors[0]!;
    const back = (await exit(first.id, "back")).successors[0]!;
    expect(back.channel).toBe("ch_lab_b1");
    await exit((await exit(back.id, "next")).successors[0]!.id, "done");
    const segs = await segments(lineage);
    expect(segs.length).toBe(2);
    expect(segs.every((s) => s.closed_at)).toBe(true);
    const r = await experimentReport(env.ctx, ada, "lab/ab");
    const line = r.lineages.find((l) => l.lineage === lineage)!;
    expect([line.segments.length, line.stats.threads, line.outcome]).toEqual([2, 4, "out"]);
    expect(r.arms.find((a) => a.id === "b")!.n_all).toBe(n0);
  });

  test("two parallel members reaching out close their segment once", async () => {
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    const [l, r] = (await exit(id, "twin")).successors;
    await exit(l!.id, "done");
    await exit(r!.id, "done");
    const segs = await segments(lineage);
    expect(segs.length).toBe(1);
    expect(segs[0]!.out_thread_id).toBe(l!.id);
  });

  test("after S1 closes and S2 opens, an S1 branch, its rework and an unrelated non-member leave S2 open", async () => {
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    const [l, r] = (await exit(id, "twin")).successors;
    const after = (await exit(l!.id, "done")).successors[0]!;
    const s2entry = (await exit(after.id, "back")).successors[0]!;
    expect(s2entry.channel).toBe("ch_lab_a1");
    const open = async () => (await segments(lineage)).filter((s) => !s.closed_at).map((s) => s.id);
    const s2 = await open();
    expect(s2.length).toBe(1);
    await exit(r!.id, "done");
    expect(await open()).toEqual(s2);
    const again = await w.rework(env.ctx, ada, l!.id, "again");
    await exit(again.id, "done");
    expect(await open()).toEqual(s2);
    // S2's own entry hops into arm b's channel without the router, then takes b's out exit: S2 stays open.
    const hop = (await exit(s2entry.id, "hop", { to: "lab/b2" })).successors[0]!;
    await exit(hop.id, "done");
    expect(await open()).toEqual(s2);
    const line = await reportLine(lineage);
    expect(line.segments.map((s) => s.outcome)).toEqual(["out", "escaped"]);
  });

  /** A lineage pinned to arm a with two threads in src: either one's `go` exit enters the router. */
  const forkedInA = async (title: string) => {
    const root = await post("lab/fork", title);
    await pinArm(env.ctx, ada, { thread: root.id, arm: "a", experiment: "lab/ab" });
    const [x, y] = (await exit(root.id, "two")).successors;
    return { lineage: root.lineage_id, x: x!, y: y! };
  };
  const openIn = async (arm: string) => (await experimentReport(env.ctx, ada, "lab/ab")).arms.find((a) => a.id === arm)!.outcomes;

  test("an entry after an out opens a second segment, ordered after the first: out then open", async () => {
    const { lineage, x, y } = await forkedInA("sequential");
    const s1entry = (await exit(y.id, "go")).successors[0]!;
    await exit(s1entry.id, "done");
    const s2entry = (await exit(x.id, "go")).successors[0]!;
    const segs = await segments(lineage);
    expect(segs.map((s) => [s.entry_thread_ids[0], !!s.closed_at])).toEqual([[s1entry.id, true], [s2entry.id, false]]);
    const line = await reportLine(lineage);
    expect([line.segments.map((s) => s.outcome), line.outcome, line.closed]).toEqual([["out", "open"], "open", false]);
  });

  test("an entry that starts before an earlier segment opens and closes, but locks after, is ordered after it", async () => {
    const { lineage, x, y } = await forkedInA("concurrent");
    const before = await openIn("a");
    // A third transaction holds x's row, so x's exit starts first (its now() is the oldest) and waits.
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const holder = env.sql.begin(async (t) => {
      await t`select 1 from threads where id = ${x.id} for update`;
      locked();
      await new Promise<void>((r) => (release = r));
    });
    await held;
    const late = exit(x.id, "go");
    await Bun.sleep(150);
    // Meanwhile y enters (S1 opens) and S1's member takes the out exit (S1 closes).
    const s1entry = (await exit(y.id, "go")).successors[0]!;
    await exit(s1entry.id, "done");
    release();
    await holder;
    // Only now does x's exit take the assignment lock: S2 opens with an opened_at older than S1's.
    const s2entry = (await late).successors[0]!;
    expect(s2entry.channel).toBe("ch_lab_a1");
    const [s1, s2] = await segments(lineage);
    expect([s1!.entry_thread_ids[0], !!s1!.closed_at, s2!.entry_thread_ids[0], !!s2!.closed_at]).toEqual([s1entry.id, true, s2entry.id, false]);
    expect(s2!.opened_at.getTime()).toBeLessThan(s1!.opened_at.getTime());
    // Each entry still falls inside its own segment's window.
    const created = async (id: string) => (await thread(id)).created_at.getTime();
    expect(s1!.opened_at.getTime()).toBeLessThanOrEqual(await created(s1entry.id));
    expect(s1!.closed_at!.getTime()).toBeGreaterThanOrEqual(await created(s1entry.id));
    expect(s2!.opened_at.getTime()).toBeLessThanOrEqual(await created(s2entry.id));
    expect((await thread(s2entry.id)).state).toBe("ready");
    const line = await reportLine(lineage);
    expect([line.segments.map((s) => s.outcome), line.outcome, line.closed]).toEqual([["out", "open"], "open", false]);
    const after = await openIn("a");
    expect([after.open - before.open, after.out - before.out]).toEqual([1, 0]);
    expect((await threadDetail(env.ctx, ada, s2entry.id)).experiments).toEqual([{ channel: "lab/ab", arm: "a", via: "pin", outcome: "open" }]);
  });

  test("a new_lineage child inside an arm is not a member and does not hold the segment open", async () => {
    const id = await inArm("a");
    const kid = (await exit(id, "spawn")).successors[0]!;
    expect(kid.channel).toBe("ch_lab_a1");
    expect(await lineageOf(kid.id)).not.toBe(await lineageOf(id));
    expect(await assignment(await lineageOf(kid.id))).toBeUndefined();
    const line = await reportLine(await lineageOf(id));
    expect([line.outcome, line.stats.threads]).toEqual(["ended", 1]);
  });

  test("a member's ordinary successor outside the arm escapes; its closing successor and system children do not", async () => {
    // Resolver child: the dead-end review fails while the loop waits on it.
    const id = await inArm("p", "lab/px");
    const r = await exit(id, "done");
    const review = r.successors.find((s) => s.channel === "ch_lab_prev")!;
    const loop = r.successors.find((s) => s.channel === "ch_lab_ploop")!;
    await w.exitThread(env.ctx, ada, review.id, { exit: "no", reason: "nope" });
    const [resolver] = await childrenOf(review.id);
    expect(resolver!.system_grant).not.toBeNull();
    await w.threadVerb(env.ctx, ada, loop.id, "cancel");
    expect((await reportLine(await lineageOf(id), "lab/px")).outcome).toBe("failed");
  });

  test("a script error with an on_error fallback outside the arm gives failed, not escaped", async () => {
    const snap = await active(env.ctx);
    const hostId = snap.byHandle.get("codex")!;
    await env.sql`insert into hosts (member_id, adverts) values (${hostId}, ${env.sql.json({ runs: [], workspaces: [], capacity: 2, scripts: true } as never)}) on conflict do nothing`;
    const id = await inArm("s", "lab/sx");
    await w.runThread(env.ctx, ada, id, { for: "codex" });
    const o = (await w.offer(env.ctx, hostId, id))!;
    await w.report(env.ctx, hostId, o.claim_id, { outcome: "script_error", exit_code: 1, stderr_tail: "boom" });
    const [fb] = await childrenOf(id);
    expect([fb!.channel_id, fb!.system_grant !== null]).toEqual(["ch_lab_fix", true]);
    expect((await reportLine(await lineageOf(id), "lab/sx")).outcome).toBe("failed");
  });

  test("post-out replies, late questions and spanning claims are clipped; late summaries of in-window claims count", async () => {
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    const [l, r] = (await exit(id, "twin")).successors;
    await w.claim(env.ctx, ada, r!.id);
    const [claim] = await env.sql<{ id: string }[]>`select id from claims where thread_id = ${r!.id}`;
    await exit(l!.id, "done");
    const closed = await reportLine(lineage);
    expect(closed.outcome).toBe("out");
    await Bun.sleep(1100);
    await w.reply(env.ctx, ada, id, "thanks, looks good");
    await env.sql`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern) values (${`qn_late${Date.now()}`}, ${id}, true, 'role', 'owner', 'one more?', 'question')`;
    await env.sql`insert into session_summaries (claim_id, summary, duration_s) values (${claim!.id}, 'late', 120)`;
    const later = await reportLine(lineage);
    expect([later.stats.human_posts, later.stats.questions, later.stats.waiting_s]).toEqual([closed.stats.human_posts, 0, 0]);
    expect(later.stats.claimed_s).toBe(closed.stats.claimed_s);
    expect(later.stats.lead_s).toBe(closed.stats.lead_s);
    expect(later.stats.run_s).toBe(closed.stats.run_s + 120);
  });

  test("a closed segment counts only members created inside its window; a later rework changes nothing", async () => {
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    await exit(id, "done");
    const before = (await reportLine(lineage)).segments[0]!;
    expect([before.stats.threads, before.stats.loops]).toEqual([1, 0]);
    const again = await w.rework(env.ctx, ada, id, "once more");
    expect(await path(again.id)).toBe("lab/a1");
    const after = (await reportLine(lineage)).segments[0]!;
    expect([after.stats.threads, after.stats.loops, after.threads.map((x) => x.id)]).toEqual([1, 0, [id]]);
    expect(after.outcome).toBe("out");
  });

  test("a human root post counts; a generated successor root does not", async () => {
    const th = await post("lab/ab", "by hand");
    expect((await reportLine(th.lineage_id)).stats.human_posts).toBe(1);
    await w.reply(env.ctx, ada, th.id, "more detail");
    expect((await reportLine(th.lineage_id)).stats.human_posts).toBe(2);
    const src = await post("lab/src", "from an exit");
    await exit(src.id, "go");
    expect((await reportLine(src.lineage_id)).stats.human_posts).toBe(0);
  });

  test("the arm channel set: static intermediate channels, stopping at the label, out.to and the router; not fields.* targets", () => {
    const snap = compile("r", { ...env.snap.files, ...LAB });
    const arms = (id: string) => Object.fromEntries(snap.channels.get(id)!.experiment!.arms.map((a) => [a.id, [...a.channels].sort()]));
    expect(arms("ch_lab_ab")).toEqual({ a: ["ch_lab_a1", "ch_lab_a2", "ch_lab_aside"], b: ["ch_lab_b1", "ch_lab_b2"] });
    expect(arms("ch_lab_px")).toEqual({ p: ["ch_lab_ploop", "ch_lab_pqa", "ch_lab_prev"], q: ["ch_lab_pq"] });
  });
});

describe("I6 and the report", () => {
  test("statistics helpers", () => {
    const s = summarize([1, 2, 3, 4, 100])!;
    expect([s.median, s.mean]).toEqual([3, 22]);
    expect(s.p90).toBeCloseTo(61.6);
    expect(mannWhitney([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [11, 12, 13, 14, 15, 16, 17, 18, 19, 20])!.p).toBeLessThan(0.001);
    expect(mannWhitney([1, 3, 5, 7, 9], [2, 4, 6, 8, 10])!.p).toBeGreaterThan(0.5);
    expect(srm([90, 10], [50, 50]).warn).toBe(true);
    expect(srm([52, 48], [50, 50]).warn).toBe(false);
  });

  test("a reader without read on an intermediate arm channel gets 403; without the router, 404", async () => {
    const hal = await as("hal"), claude = await as("claude");
    await withFiles({ "channels/lab/b2/channel.yaml": restrictRead("channels/lab/b2/channel.yaml") }, async () => {
      for (const who of [hal, claude]) expect((await problem(experimentReport(env.ctx, who, "lab/ab"))).status).toBe(403);
      expect((await problem(listRuns(env.ctx, hal, { arm: "lab/ab:a" }))).status).toBe(403);
    });
    await withFiles({ "channels/lab/ab/channel.yaml": restrictRead("channels/lab/ab/channel.yaml") }, async () => {
      expect((await problem(experimentReport(env.ctx, hal, "lab/ab"))).status).toBe(404);
    });
    for (const who of [hal, claude]) expect((await experimentReport(env.ctx, who, "lab/ab")).channel.path).toBe("lab/ab");
  });

  test("a member row in a channel no longer in the arm, which the reader cannot read, never reaches the aggregates", async () => {
    const id = await inArm("b");
    const lineage = await lineageOf(id);
    const b2 = (await exit(id, "next")).successors[0]!;
    expect((await reportLine(lineage)).stats.threads).toBe(2);
    const hal = await as("hal");
    // b1 now reaches out directly; b2 leaves the arm and becomes admin-only.
    await withFiles({
      "channels/lab/b1/channel.yaml": chan("B1", "ch_lab_b1", settleTo("../ab/out")),
      "channels/lab/b2/channel.yaml": chan("B2", "ch_lab_b2", "process:\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
    }, async () => {
      const line = (await experimentReport(env.ctx, hal, "lab/ab")).lineages.find((l) => l.lineage === lineage)!;
      expect(line.stats.threads).toBe(1);
      expect(JSON.stringify(line)).not.toContain(b2.id);
    });
  });

  test("a pinned lineage the reader cannot read is not pending in their report", async () => {
    const hal = await as("hal");
    const th = await post("lab/private", "secret pin");
    const open = await post("lab/src", "open pin", hal);
    for (const x of [th, open]) await pinArm(env.ctx, ada, { thread: x.id, arm: "a", experiment: "lab/ab" });
    expect((await problem(threadDetail(env.ctx, hal, th.id))).status).toBe(404);
    expect((await experimentReport(env.ctx, ada, "lab/ab")).pending).toContainEqual({ lineage: th.lineage_id, arm: "a", via: "pin" });
    const r = await experimentReport(env.ctx, hal, "lab/ab");
    expect(r.pending).toContainEqual({ lineage: open.lineage_id, arm: "a", via: "pin" });
    expect(JSON.stringify(r)).not.toContain(th.lineage_id);
  });

  test("an escape into a channel the reader cannot read is not shown, nor counted", async () => {
    const hal = await as("hal");
    const id = await inArm("a");
    const lineage = await lineageOf(id);
    const escaped = async (who: Actor) => (await experimentReport(env.ctx, who, "lab/ab")).arms.find((a) => a.id === "a")!.outcomes.escaped;
    const [hal0, ada0] = [await escaped(hal), await escaped(ada)];
    const hidden = (await exit(id, "hop", { to: "lab/private" })).successors[0]!;
    expect((await reportLine(lineage)).outcome).toBe("escaped");
    expect(await escaped(ada)).toBe(ada0 + 1);
    const r = await experimentReport(env.ctx, hal, "lab/ab");
    expect(r.lineages.find((l) => l.lineage === lineage)!.outcome).toBe("ended");
    expect(await escaped(hal)).toBe(hal0);
    expect(JSON.stringify(r)).not.toContain(hidden.id);
  });

  test("a segment with no readable member gives no segment fields, out thread or lead time, and its lineage is left out", async () => {
    const hal = await as("hal");
    const id = await inArm("k", "lab/sk");
    const lineage = await lineageOf(id);
    const out = (await exit(id, "done")).successors[0]!;
    expect((await reportLine(lineage, "lab/sk")).outcome).toBe("out");
    // Arm k's entry moves to a new channel k3; the old entry k1 leaves the arm and becomes admin-only.
    const sk = LAB["channels/lab/sk/channel.yaml"]!;
    await apply({
      "channels/lab/sk/channel.yaml": sk.replace("../k1", "../k3"),
      "channels/lab/k3/channel.yaml": chan("K3", "ch_lab_k3", settleTo("../sk/out")),
      "channels/lab/k1/channel.yaml": chan("K1", "ch_lab_k1", "process:\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
    }, "move k");
    try {
      const r = await experimentReport(env.ctx, hal, "lab/sk");
      expect(r.lineages.find((l) => l.lineage === lineage)).toBeUndefined();
      const text = JSON.stringify(r);
      for (const x of [lineage, id, out.id]) expect(text).not.toContain(x);
      expect(r.arms.find((a) => a.id === "k")!.n_all).toBe(0);
    } finally {
      await apply({ "channels/lab/sk/channel.yaml": sk, "channels/lab/k1/channel.yaml": LAB["channels/lab/k1/channel.yaml"]!, "channels/lab/k3/channel.yaml": null }, "move k back");
    }
  });

  test("a segment closed by a member the reader cannot read is not closed for them: no close time, lead time or out", async () => {
    const hal = await as("hal");
    const id = await inArm("b");
    const lineage = await lineageOf(id);
    const b2 = (await exit(id, "next")).successors[0]!;
    await Bun.sleep(30);
    await exit(b2.id, "done");
    const [seg] = await segments(lineage);
    expect(seg!.out_thread_id).toBe(b2.id);
    const adaLine = await reportLine(lineage);
    expect([adaLine.outcome, adaLine.closed, adaLine.segments[0]!.closed_at?.getTime()]).toEqual(["out", true, seg!.closed_at!.getTime()]);
    // b1 now reaches out directly; b2 (the closing member) leaves the arm and, with out.to, becomes admin-only.
    await withFiles({
      "channels/lab/b1/channel.yaml": chan("B1", "ch_lab_b1", settleTo("../ab/out")),
      "channels/lab/b2/channel.yaml": chan("B2", "ch_lab_b2", "process:\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
      "channels/lab/after/channel.yaml": restrictRead("channels/lab/after/channel.yaml"),
    }, async () => {
      expect((await problem(threadDetail(env.ctx, hal, b2.id))).status).toBe(404);
      const r = await experimentReport(env.ctx, hal, "lab/ab");
      const line = r.lineages.find((l) => l.lineage === lineage)!;
      expect([line.outcome, line.closed]).toEqual(["ended", false]);
      const s = line.segments[0]!;
      expect([s.closed_at, s.out_thread, s.outcome]).toEqual([null, null, "ended"]);
      expect(s.stats.lead_s).toBeUndefined();
      expect(line.stats.lead_s).toBe(0);
      const text = JSON.stringify(r);
      for (const x of [b2.id, seg!.closed_at!.toISOString()]) expect(text).not.toContain(x);
      // Still listed and counted, but no longer an out for this reader.
      const ab = await experimentReport(env.ctx, ada, "lab/ab");
      const b = (x: typeof r) => x.arms.find((a) => a.id === "b")!;
      expect(b(r).n_all).toBe(b(ab).n_all);
      expect(b(r).outcomes.out).toBeLessThan(b(ab).outcomes.out);
    });
  });

  test("the thread page shows a lineage's experiment state only to a report reader, and the same outcome as the report", async () => {
    const hal = await as("hal");
    const id = await inArm("b");
    const lineage = await lineageOf(id);
    const b2 = (await exit(id, "next")).successors[0]!;
    const shown = async (who: Actor) => (await threadDetail(env.ctx, who, id)).experiments;
    expect(await shown(hal)).toEqual([{ channel: "lab/ab", arm: "b", via: "pin", outcome: "open" }]);
    // P2: a reader refused the report (403, no read on b2) learns nothing on the thread page, before or after out.
    await withFiles({ "channels/lab/b2/channel.yaml": restrictRead("channels/lab/b2/channel.yaml") }, async () => {
      expect((await problem(experimentReport(env.ctx, hal, "lab/ab"))).status).toBe(403);
      expect(await shown(hal)).toEqual([]);
      await exit(b2.id, "done");
      expect(await shown(hal)).toEqual([]);
      expect(await shown(ada)).toEqual([{ channel: "lab/ab", arm: "b", via: "pin", outcome: "out" }]);
    });
    // P1: when the closing member is hidden from the reader, the thread page agrees with their report (not out).
    await withFiles({
      "channels/lab/b1/channel.yaml": chan("B1", "ch_lab_b1", settleTo("../ab/out")),
      "channels/lab/b2/channel.yaml": chan("B2", "ch_lab_b2", "process:\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
      "channels/lab/after/channel.yaml": restrictRead("channels/lab/after/channel.yaml"),
    }, async () => {
      const line = (await experimentReport(env.ctx, hal, "lab/ab")).lineages.find((l) => l.lineage === lineage)!;
      expect(line.outcome).toBe("ended");
      expect(await shown(hal)).toEqual([{ channel: "lab/ab", arm: "b", via: "pin", outcome: "ended" }]);
    });
  });

  test("a lineage with an earlier segment not closed for the reader is not in their lead time comparison", async () => {
    const hal = await as("hal");
    const id = await inArm("b");
    const lineage = await lineageOf(id);
    const b2 = (await exit(id, "next")).successors[0]!;
    const after = (await exit(b2.id, "done")).successors[0]!;
    // b1 now reaches out directly; b2 (the first segment's closing member) leaves the arm and becomes admin-only.
    await withFiles({
      "channels/lab/b1/channel.yaml": chan("B1", "ch_lab_b1", settleTo("../ab/out")),
      "channels/lab/b2/channel.yaml": chan("B2", "ch_lab_b2", "process:\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
    }, async () => {
      const again = (await exit(after.id, "back")).successors[0]!;
      await exit(again.id, "done");
      expect((await segments(lineage)).every((s) => s.closed_at)).toBe(true);
      expect((await reportLine(lineage)).closed).toBe(true);
      const line = (await experimentReport(env.ctx, hal, "lab/ab")).lineages.find((l) => l.lineage === lineage)!;
      expect(line.segments.map((s) => !!s.closed_at)).toEqual([false, true]);
      expect(line.closed).toBe(false);
    });
  });

  test("an arm is named lower on a metric only with min_n samples of that metric per arm", async () => {
    await apply({
      "channels/lab/lm/channel.yaml": router("ch_lab_lm", "      - { id: m, channel: ../lm1, weight: 1 }\n      - { id: n, channel: ../lm2, weight: 1 }\n"),
      "channels/lab/lm1/channel.yaml": chan("LM1", "ch_lab_lm1", settleTo("../lm/out")),
      "channels/lab/lm2/channel.yaml": chan("LM2", "ch_lab_lm2", settleTo("../lm/out")),
    }, "lm");
    const byArm: { m: string[]; n: string[] } = { m: [], n: [] };
    for (let i = 0; i < 80 && (byArm.m.length < 10 || byArm.n.length < 10); i++) {
      const th = await post("lab/lm", `lm ${i}`);
      byArm[(await assignment(th.lineage_id, "ch_lab_lm"))!.arm as "m" | "n"].push(th.id);
    }
    // Five closed lineages per arm, with clearly different lead times; the rest stay open.
    for (const [arm, ids] of Object.entries(byArm)) {
      for (const id of ids.slice(0, 5)) {
        await exit(id, "done");
        await env.sql`update experiment_segments set closed_at = opened_at + ${arm === "m" ? "1 minute" : "1 hour"}::interval where lineage_id = ${await lineageOf(id)}`;
      }
    }
    const r = await experimentReport(env.ctx, ada, "lab/lm");
    expect(r.arms.map((a) => a.n).every((n) => n >= 10)).toBe(true);
    expect(r.enough).toBe(true);
    const lead = r.comparisons.find((c) => c.metric === "lead_s")!;
    expect(lead.p!).toBeLessThan(0.05);
    expect(lead.lower).toBeNull();
  });

  test("a segment's open time comes from its earliest readable entry, not from a hidden first entry", async () => {
    const hal = await as("hal");
    const root = await post("lab/fork", "two entries");
    await pinArm(env.ctx, ada, { thread: root.id, arm: "k", experiment: "lab/sk" });
    const [x, y] = (await exit(root.id, "two")).successors;
    const first = (await exit(x!.id, "pick", { to: "lab/sk" })).successors[0]!;
    await Bun.sleep(30);
    // Arm k's entry moves to k3 while the segment is open; k1, with the first entry, leaves the arm and becomes admin-only.
    const sk = LAB["channels/lab/sk/channel.yaml"]!;
    await apply({
      "channels/lab/sk/channel.yaml": sk.replace("../k1", "../k3"),
      "channels/lab/k3/channel.yaml": chan("K3", "ch_lab_k3", settleTo("../sk/out")),
      "channels/lab/k1/channel.yaml": chan("K1", "ch_lab_k1", "process:\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
    }, "move k");
    let second: { id: string } | undefined;
    try {
      second = (await exit(y!.id, "pick", { to: "lab/sk" })).successors[0]!;
      const [seg] = await segments(root.lineage_id, "ch_lab_sk");
      expect([...seg!.entry_thread_ids]).toEqual([first.id, second.id]);
      const created = async (id: string) => (await thread(id)).created_at.getTime();
      expect(seg!.opened_at.getTime()).toBe(await created(first.id));
      expect((await reportLine(root.lineage_id, "lab/sk")).segments[0]!.opened_at.getTime()).toBe(await created(first.id));
      const r = await experimentReport(env.ctx, hal, "lab/sk");
      const s = r.lineages.find((l) => l.lineage === root.lineage_id)!.segments[0]!;
      expect(s.opened_at.getTime()).toBe(await created(second.id));
      expect(s.entry_threads).toEqual([second.id]);
      const text = JSON.stringify(r);
      for (const v of [first.id, seg!.opened_at.toISOString()]) expect(text).not.toContain(v);
    } finally {
      if (second) await exit(second.id, "done");
      await apply({ "channels/lab/sk/channel.yaml": sk, "channels/lab/k1/channel.yaml": LAB["channels/lab/k1/channel.yaml"]!, "channels/lab/k3/channel.yaml": null }, "move k back");
    }
  });

  test("experiment events carry the thread's own channel, so a reader of the router alone never gets the thread's id", async () => {
    const secret = await post("lab/private", "pinned in secret");
    await pinArm(env.ctx, ada, { thread: secret.id, arm: "b", experiment: "lab/ab" });
    const id = await inArm("a");
    await exit(id, "done");
    type Ev = { kind: string; thread_id: string; channel_id: string; payload: { router: string; arm: string } };
    const evs = await env.sql<Ev[]>`select kind, thread_id, channel_id, payload from events where kind like 'experiment.%' and thread_id = any(${[secret.id, id]}) order by id`;
    expect(evs.map((e) => [e.kind, e.thread_id, e.channel_id, e.payload.router])).toEqual([
      ["experiment.pinned", secret.id, "ch_lab_private", "ch_lab_ab"],
      ["experiment.entered", id, "ch_lab_a1", "ch_lab_ab"],
      ["experiment.out", id, "ch_lab_a1", "ch_lab_ab"],
    ]);
    const [n] = await env.sql<{ n: number }[]>`select count(*)::int n from events where kind like 'experiment.%' and channel_id in ('ch_lab_ab', 'ch_lab_px', 'ch_lab_sx', 'ch_lab_sr', 'ch_lab_sk')`;
    expect(n!.n).toBe(0);
  });

  test("closes (the router's id) reaches only a reader of the router, in thread detail and in the flow", async () => {
    const hal = await as("hal");
    const id = await inArm("a");
    await withFiles({ "channels/lab/ab/channel.yaml": restrictRead("channels/lab/ab/channel.yaml") }, async () => {
      const d = await threadDetail(env.ctx, hal, id);
      expect(d.exits.find((e) => e.name === "done")!.create![0]).not.toHaveProperty("closes");
      expect(JSON.stringify(d)).not.toContain("ch_lab_ab");
      const flow = await channelFlow(env.ctx, hal);
      expect(flow.edges.find((e) => e.from === "ch_lab_a1" && e.to === "ch_lab_after")!.exits).toContainEqual({ name: "done", kind: "settle" });
      expect(JSON.stringify(flow)).not.toContain("ch_lab_ab");
      expect((await threadDetail(env.ctx, ada, id)).exits.find((e) => e.name === "done")!.create![0]).toMatchObject({ closes: "ch_lab_ab" });
    });
  });

  test("a seeded two-arm run: per-arm counts, outcomes, comparisons, the runs filter and the flow", async () => {
    const before = await experimentReport(env.ctx, ada, "lab/ab");
    // Level the arms, counting what earlier tests left: a random split is now and then uneven enough to warn. A
    // lineage's ID decides its arm, so one the hash sends to an arm that has its share stays out of the experiment.
    const { a: hadA, b: hadB } = before.srm.observed;
    const each = Math.max(hadA!, hadB!) + 10;
    const missing: Record<string, number> = { a: each - hadA!, b: each - hadB! };
    const ab = (await active(env.ctx)).channels.get("ch_lab_ab")!.experiment!;
    for (let i = 0; missing["a"]! + missing["b"]! > 0; i++) {
      const src = await post("lab/src", `seed ${i}`);
      const arm = armFor(ab, bucketOf("ch_lab_ab", "v1", src.lineage_id));
      if (!missing[arm]) continue;
      missing[arm]!--;
      const th = (await exit(src.id, "go")).successors[0]!;
      await w.claim(env.ctx, ada, th.id);
      if (arm === "a") await exit(th.id, "done");
      else await exit((await exit(th.id, "next")).successors[0]!.id, "done");
    }
    const r = await experimentReport(env.ctx, ada, "lab/ab");
    expect(r.srm.observed).toEqual({ a: each, b: each });
    expect([r.enough, r.tokens, r.srm.warn]).toEqual([true, "n/a", false]);
    const seeded = r.lineages.filter((l) => l.title.startsWith("seed "));
    expect(seeded.filter((l) => l.arm === "b").every((l) => l.stats.threads === 2 && l.outcome === "out")).toBe(true);
    expect(seeded.filter((l) => l.arm === "a").every((l) => l.stats.threads === 1 && l.stats.human_claims === 1)).toBe(true);
    expect(r.comparisons.find((c) => c.metric === "threads")!.lower).toBe("a");
    // Pinned lineages are listed but not compared.
    const a = r.arms.find((x) => x.id === "a")!;
    expect(a.n_all).toBeGreaterThan(a.n);

    const runs = await listRuns(env.ctx, ada, { arm: "lab/ab:a" });
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((x) => ["lab/a1", "lab/a2", "lab/aside"].includes(x.channel))).toBe(true);

    const flow = await channelFlow(env.ctx, ada);
    expect(flow.edges.find((e) => e.from === "ch_lab_ab" && e.to === "ch_lab_b1")!.exits).toEqual([{ name: "arm b", kind: "settle" }]);
    expect(flow.edges.find((e) => e.from === "ch_lab_b2" && e.to === "ch_lab_after")!.exits).toEqual([{ name: "done", kind: "settle", closes: "ch_lab_ab" }]);
    expect(flow.channels.find((c) => c.id === "ch_lab_ab")!.experiment).toBe("lab/ab");
    // The canvas's experiment: arms, weights and out.to, with live counts for a reader of the report.
    const x = flow.experiments.find((e) => e.id === "ch_lab_ab")!;
    expect(x).toMatchObject({ path: "lab/ab", salt: "v1", status: "running", winner: null, to: "ch_lab_after" });
    expect(x.arms.map((y) => [y.id, y.channel, y.weight])).toEqual([["a", "ch_lab_a1", 50], ["b", "ch_lab_b1", 50]]);
    const { flow: live, report } = await flowVsReport(ada, "lab/ab", "ch_lab_ab");
    expect(live).toEqual(report);
    expect(live.n["b"]).toBeGreaterThanOrEqual(10);
    // Threads routed through the router count on source → router → arm, not as a source → arm shortcut.
    const [entered] = await env.sql<{ n: number }[]>`
      select count(*)::int n from experiment_segments s, unnest(s.entry_thread_ids) e(id) join threads t on t.id = e.id join threads p on p.id = t.parent_id
      where s.channel_id = 'ch_lab_ab' and p.channel_id = 'ch_lab_src'`;
    const threads = (from: string, to: string) => flow.edges.find((e) => e.from === from && e.to === to)?.threads ?? 0;
    expect(entered!.n).toBeGreaterThan(0);
    expect(threads("ch_lab_src", "ch_lab_ab")).toBe(entered!.n);
    expect(threads("ch_lab_ab", "ch_lab_a1") + threads("ch_lab_ab", "ch_lab_b1")).toBeGreaterThanOrEqual(entered!.n);
  });

  test("the flow's live experiment counts need read on every arm channel (I6); the shape does not", async () => {
    const hal = await as("hal");
    const counts = async () => (await channelFlow(env.ctx, hal)).experiments.find((e) => e.id === "ch_lab_ab")!;
    expect((await counts()).out_n).not.toBeNull();
    await withFiles({ "channels/lab/b2/channel.yaml": restrictRead("channels/lab/b2/channel.yaml") }, async () => {
      const x = await counts();
      expect([x.out_n, ...x.arms.map((a) => a.n)]).toEqual([null, null, null]);
      expect(x.arms.map((a) => a.weight)).toEqual([50, 50]);
    });
  });

  test("the flow's live counts come from the reader's report rows: a moved entry, a hidden close and pins (I6)", async () => {
    const hal = await as("hal");
    // sk: a lineage that reaches out from k1, a pin hal can read and one only admins can.
    const id = await inArm("k", "lab/sk");
    await exit(id, "done");
    const open = await post("lab/src", "flow pin", hal);
    const hidden = await post("lab/private", "flow secret pin");
    for (const x of [open, hidden]) await pinArm(env.ctx, ada, { thread: x.id, arm: "k", experiment: "lab/sk" });
    const before = await flowVsReport(hal, "lab/sk", "ch_lab_sk");
    expect(before.flow).toEqual(before.report);
    // Arm k's entry moves to k3; the old entry k1 leaves the arm and becomes admin-only.
    const sk = LAB["channels/lab/sk/channel.yaml"]!;
    await apply({
      "channels/lab/sk/channel.yaml": sk.replace("../k1", "../k3"),
      "channels/lab/k3/channel.yaml": chan("K3", "ch_lab_k3", settleTo("../sk/out")),
      "channels/lab/k1/channel.yaml": chan("K1", "ch_lab_k1", "process:\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
    }, "move k");
    try {
      const { flow, report } = await flowVsReport(hal, "lab/sk", "ch_lab_sk");
      expect(flow).toEqual(report);
      // The k1 lineages and their closes are gone for hal; the readable pin still counts, the hidden one never did.
      expect(flow.n["k"]).toBeLessThan(before.flow.n["k"]!);
      expect(flow.out_n).toBeLessThan(before.flow.out_n!);
      const pins = (await experimentReport(env.ctx, hal, "lab/sk")).pending.map((p) => p.lineage);
      expect([pins.includes(open.lineage_id), pins.includes(hidden.lineage_id)]).toEqual([true, false]);
      // The admin's report also counts the hidden pin, and so does their flow.
      const all = await flowVsReport(ada, "lab/sk", "ch_lab_sk");
      expect(all.flow).toEqual(all.report);
      expect(all.flow.n["k"]).toBe(flow.n["k"]! + 1);
    } finally {
      await apply({ "channels/lab/sk/channel.yaml": sk, "channels/lab/k1/channel.yaml": LAB["channels/lab/k1/channel.yaml"]!, "channels/lab/k3/channel.yaml": null }, "move k back");
    }
    // ab: a segment closed by b2, which leaves the arm and becomes admin-only: the lineage still counts, its close does not.
    const b1 = await inArm("b");
    const b2 = (await exit(b1, "next")).successors[0]!;
    await exit(b2.id, "done");
    const ab = await flowVsReport(hal, "lab/ab", "ch_lab_ab");
    await withFiles({
      "channels/lab/b1/channel.yaml": chan("B1", "ch_lab_b1", settleTo("../ab/out")),
      "channels/lab/b2/channel.yaml": chan("B2", "ch_lab_b2", "process:\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    read: [role:admin]\n"),
    }, async () => {
      const { flow, report } = await flowVsReport(hal, "lab/ab", "ch_lab_ab");
      expect(flow).toEqual(report);
      expect(flow.n["b"]).toBe(ab.flow.n["b"]!);
      expect(flow.out_n).toBeLessThan(ab.flow.out_n!);
    });
  });

  test("SRM flags a skewed split and not a near-even one", async () => {
    const add = async (arm: string, n: number) => {
      for (let i = 0; i < n; i++) {
        await env.sql`insert into experiment_assignments (channel_id, lineage_id, arm, via, bucket, shares)
                      values ('ch_lab_sk', ${`th_skew_${arm}${Math.random().toString(36).slice(2)}`}, ${arm}, 'hash', 1, ${env.sql.json({ k: 0.5, l: 0.5 })})`;
      }
    };
    await add("k", 11);
    await add("l", 9);
    const even = (await experimentReport(env.ctx, ada, "lab/sk")).srm;
    expect([Object.values(even.observed), even.warn]).toEqual([[11, 9], false]);
    await add("k", 20);
    const skewed = (await experimentReport(env.ctx, ada, "lab/sk")).srm;
    expect([Object.values(skewed.observed), skewed.warn]).toEqual([[31, 9], true]);
  });

  test("reweighting leaves SRM expected counts unchanged", async () => {
    const th = await post("lab/sr");
    const first = (await assignment(th.lineage_id, "ch_lab_sr"))!;
    expect(first.shares).toEqual({ s: 0.5, t: 0.5 });
    for (let i = 1; i < 36; i++) {
      const arm = i <= 18 ? (first.arm === "s" ? "t" : "s") : first.arm;
      await env.sql`insert into experiment_assignments (channel_id, lineage_id, arm, via, bucket, shares)
                    values ('ch_lab_sr', ${`th_sr${i}`}, ${arm}, 'hash', 1, ${env.sql.json({ s: 0.5, t: 0.5 })})`;
    }
    const before = (await experimentReport(env.ctx, ada, "lab/sr")).srm;
    expect(Object.values(before.observed)).toEqual([18, 18]);
    const sr = LAB["channels/lab/sr/channel.yaml"]!;
    await withFiles({ "channels/lab/sr/channel.yaml": sr.replace("s1, weight: 50", "s1, weight: 99").replace("s2, weight: 50", "s2, weight: 1") }, async () => {
      const after = (await experimentReport(env.ctx, ada, "lab/sr")).srm;
      expect(after.expected).toEqual(before.expected);
      expect([after.warn, after.p]).toEqual([false, before.p]);
    });
  });
});

describe("the canvas's arm membership is the compiler's", () => {
  // Sol's fixture: A and C end at out; B ends through shared. A also starts shared as a new lineage, and C starts side
  // from a task, so neither puts shared or side in its arm.
  const file = (id: string) => `channels/lab/${id}/channel.yaml`;
  const RX: Files = {
    [file("xab")]: router("ch_lab_xab", "      - { id: a, channel: ../xa, weight: 1 }\n      - { id: b, channel: ../xb, weight: 1 }\n      - { id: c, channel: ../xc, weight: 1 }\n", "../xnext"),
    [file("xa")]: chan("XA", "ch_lab_xa", `process:
  exits:
    done:
      kind: settle
      create: [{ id: out, channel: ../xab/out }]
    task:
      kind: settle
      create: [{ id: spin, channel: ../xshared, new_lineage: true }]
`),
    [file("xb")]: chan("XB", "ch_lab_xb", settleTo("../xshared")),
    [file("xc")]: chan("XC", "ch_lab_xc", `process:
  exits:
    done:
      kind: settle
      create: [{ id: out, channel: ../xab/out }]
    plan:
      kind: settle
      create: [{ id: t, channel: ../xside, from_task: next }]
`),
    [file("xshared")]: chan("XShared", "ch_lab_xshared", settleTo("../xab/out")),
    [file("xside")]: chan("XSide", "ch_lab_xside", settleTo("../xnext")),
    [file("xnext")]: chan("XNext", "ch_lab_xnext", "process:\n  exits:\n    ok: { kind: settle }\n"),
  };

  test("removing B over the flow's own routes sends shared straight to out.to, and the save compiles; endings skip new-lineage routes", async () => {
    await apply(RX, "rx");
    try {
      const flow = await channelFlow(env.ctx, ada);
      const snap = await active(env.ctx);
      const routes = new Map(flow.channels.map((d) => [d.id, d] as const));
      const stop = new Set(["ch_lab_xab", "ch_lab_xnext"]);
      // The flow keeps every target for the canvas and says which ones only start a new lineage.
      expect(routes.get("ch_lab_xa")!.exits.find((x) => x.name === "task")).toMatchObject({ targets: ["ch_lab_xshared"], new_lineage: ["ch_lab_xshared"] });
      expect(routes.get("ch_lab_xc")!.exits.find((x) => x.name === "plan")).toMatchObject({ targets: ["ch_lab_xside"], new_lineage: ["ch_lab_xside"] });
      expect(routes.get("ch_lab_xb")!.exits.find((x) => x.name === "done")).toMatchObject({ targets: ["ch_lab_xshared"], new_lineage: [] });

      // An arm's endings: only what its lineage reaches, and no route that starts a new lineage.
      expect(endings(routes, "ch_lab_xa", stop)).toEqual([{ channel: "ch_lab_xa", exit: "done", to: "ch_lab_xnext" }]);
      expect(endings(routes, "ch_lab_xc", stop)).toEqual([{ channel: "ch_lab_xc", exit: "done", to: "ch_lab_xnext" }]);
      expect(endings(routes, "ch_lab_xb", stop)).toContainEqual({ channel: "ch_lab_xshared", exit: "done", to: "ch_lab_xnext" });

      // Remove B as the panel does: rewire, then edit the router.
      const outFrom = [...new Set(flow.edges.filter((e) => e.exits.some((x) => x.closes === "ch_lab_xab")).map((e) => e.from))];
      expect(outFrom.sort()).toEqual(["ch_lab_xa", "ch_lab_xc", "ch_lab_xshared"]);
      const saved: Record<string, string | null> = {};
      const touched = await rewireArms({
        routes, stop, path: (id) => snap.channels.get(id)!.path, ids: (id) => snap.channels.get(id)?.path,
        router: "lab/xab", to: "lab/xnext", outFrom, left: ["ch_lab_xa", "ch_lab_xc"], removed: ["ch_lab_xb"], added: [],
        files: saved, read: async (f) => (typeof saved[f] === "string" ? saved[f]! : snap.files[f]!),
      });
      saved[file("xab")] = editExperiment(snap.files[file("xab")]!, armsEdit([{ id: "a" }, { id: "b" }, { id: "c" }], { weights: {}, removed: ["b"], added: [] }));
      expect(touched).toEqual(["ch_lab_xshared"]);
      expect(parse(saved[file("xshared")]!).process.exits.done.create).toEqual([{ id: "out", channel: "../xnext" }]);
      const after = compile("r", { ...snap.files, ...saved } as Files);
      expect(after.channels.get("ch_lab_xab")!.experiment!.arms.map((a) => a.id)).toEqual(["a", "c"]);
    } finally {
      await apply(Object.fromEntries(Object.keys(RX).map((k) => [k, null])), "un-rx");
    }
  });
});
