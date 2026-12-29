// ops.hard_concurrency: a channel's cap on the wrapper its step runs on, whatever the wrapper's capacity. A thread
// there waits for the wrapper to drain below it, nothing new starts on a wrapper at its running claims' lowest cap,
// the first thread held back by its own cap stops the work ranked below it there, and lead wakes stay outside it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { visible, type Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { why } from "../src/server/ops.ts";
import { channelFlow } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const id = (handle: string) => env.snap.byHandle.get(handle)!;
const RUN = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
/** A channel claude works and bob reads, ranked by `priority` (lower first), with more `ops` lines. */
const chan = (key: string, priority: number, ops = "", readers = "member:claude, member:bob") =>
  `schema: 1\nid: ch_hc_${key}\ntitle: ${key}\nprocess:\n  run: ${JSON.stringify(RUN)}\n  exits:\n    done: { kind: settle }\nops:\n  priority: ${priority}\n${ops}access:\n  grants:\n    read: [${readers}]\n    work: [member:claude]\n`;
/** A hard_concurrency 1 channel ranked between urgent and bench that bob cannot read, by a name nothing else uses. */
const SECRET = "zq-classified";
const post = (ch: string, title: string) => w.postRoot(env.ctx, ada, ch, { title, body: "" });
const offer = () => w.offer(env.ctx, id("claude"));
/** The offer poll of a wrapper that still runs `tracked` (ended claims winding down included), `nowOnly` when it is full. */
const poll = (tracked: string[], nowOnly = false) => w.offer(env.ctx, id("claude"), null, nowOnly, "work", tracked);
const bob = (): Actor => ({ memberId: id("bob"), sessionKind: "cli" });
const cancel = (th: string) => w.threadVerb(env.ctx, ada, th, "cancel");
const live = async () => (await env.sql<{ n: number }[]>`
  select count(*)::int n from claims where host_id = ${id("claude")} and kind in ('agent','script') and status in ('offered','active')`)[0]!.n;

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "hard concurrency test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

async function capacity(n: number) {
  await env.sql`insert into hosts (member_id, adverts) values (${id("claude")}, ${env.sql.json({
    workspaces: ["monorepo"], capacity: n, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
  } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
}

/** End every live claim and cancel every open thread, so each test starts with an idle wrapper and an empty queue. */
async function reset() {
  for (const t of await env.sql<{ id: string }[]>`select id from threads where state in ('ready','blocked','waiting','claimed') and lead_of is null`) {
    await cancel(t.id).catch(() => {});
  }
  await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'test' where status <> 'ended'`;
}

/** Problems compiling the active files with these changes. */
function problems(files: Record<string, string>): string[] {
  try {
    compile("t", { ...env.snap.files, ...files });
    return [];
  } catch (e) {
    return (e as { problems?: { message: string }[] }).problems?.map((p) => p.message) ?? [String(e)];
  }
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  await apply({
    // Ranked: urgent before bench before bench2 before normal before low.
    "people/members/bob.yaml": "id: mb_hcbob\nname: Bob\nkind: human\nrole: member\n",
    "channels/urgent/channel.yaml": chan("urgent", 10),
    [`channels/${SECRET}/channel.yaml`]: chan(SECRET, 15, "  hard_concurrency: 1\n", "member:claude"),
    "channels/bench/channel.yaml": chan("bench", 20, "  hard_concurrency: 1\n"),
    "channels/bench2/channel.yaml": chan("bench2", 30, "  hard_concurrency: 2\n"),
    "channels/normal/channel.yaml": chan("normal", 40),
    "channels/low/channel.yaml": chan("low", 50),
    // A lead's wake (ADR 0009) for the lead lane test.
    "channels/leads/channel.yaml": "schema: 1\nid: ch_hc_leads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n",
  });
  await capacity(3);
});
afterAll(() => env.close());

describe("configuration", () => {
  test("a whole number of at least 1, inherited through extends, and shown with the channel's design", async () => {
    for (const bad of ["0", "-1", "1.5"]) {
      expect(problems({ "channels/bench/channel.yaml": chan("bench", 20, `  hard_concurrency: ${bad}\n`) }).join()).toContain("ops.hard_concurrency is a whole number of at least 1");
    }
    expect(problems({ "channels/bench/channel.yaml": chan("bench", 20, "  hard_concurrency: \"2\"\n") })).not.toEqual([]);
    expect(problems({ "channels/bench/channel.yaml": chan("bench", 20, "  hard_concurrency: 3\n") })).toEqual([]);
    const snap = compile("t", {
      ...env.snap.files,
      "channels/_bench.yaml": "ops:\n  hard_concurrency: 1\n",
      "channels/inherits/channel.yaml": chan("inherits", 60).replace("ops:\n", "extends: ../_bench.yaml\nops:\n"),
    });
    expect([...snap.channels.values()].find((c) => c.path === "inherits")?.ops.hard_concurrency).toBe(1);
    // Like max_concurrent, it is the channel's own: a child channel does not inherit it down the tree.
    const tree = compile("t", { ...env.snap.files, "channels/bench/sub/channel.yaml": chan("sub", 60) });
    expect([...tree.channels.values()].find((c) => c.path === "bench/sub")?.ops.hard_concurrency).toBeUndefined();
    const design = (await channelFlow(env.ctx, ada)).channels;
    expect(design.find((d) => d.id === "ch_hc_bench")?.hard_concurrency).toBe(1);
    expect(design.find((d) => d.id === "ch_hc_normal")?.hard_concurrency).toBeNull();
  });
});

describe("offers", () => {
  test("admission: a hard_concurrency 1 thread waits for an idle wrapper, then starts", async () => {
    await reset();
    const busy = await post("normal", "busy");
    expect((await offer())?.thread.id).toBe(busy.id);
    const b = await post("bench", "benchmark");
    expect(await offer()).toBeNull();
    expect((await why(env.ctx, ada, b.id)).reasons).toContain("@claude has 1 live claim; bench requires hard_concurrency 1: it starts once that wrapper is idle");
    await cancel(busy.id);
    expect((await offer())?.thread.id).toBe(b.id);
  });

  test("exclusion: a running hard_concurrency 1 claim keeps everything else off its wrapper, even higher ranked and now runs", async () => {
    await reset();
    const b = await post("bench", "benchmark");
    expect((await offer())?.thread.id).toBe(b.id);
    const urgent = await post("urgent", "urgent");
    const now = await post("low", "now");
    await w.runThread(env.ctx, ada, now.id, { for: "claude", mode: "now" });
    expect(await offer()).toBeNull();
    const r = await why(env.ctx, ada, urgent.id);
    expect(r.candidates).toEqual([]);
    expect(r.reasons).toContain(`@claude is running ${b.id} in bench (hard_concurrency 1): nothing else starts on that wrapper until it ends`);
    expect((await why(env.ctx, ada, now.id)).run?.blockers.some((x) => x.includes(`is running ${b.id} in bench`))).toBe(true);
    await cancel(b.id);
    expect((await offer())?.thread.id).toBe(now.id);
    expect((await offer())?.thread.id).toBe(urgent.id);
  });

  test("exclusion: hard_concurrency 2 on a capacity 3 wrapper allows two claims in all and refuses the third", async () => {
    await reset();
    const b = await post("bench2", "two at most");
    expect((await offer())?.thread.id).toBe(b.id);
    const n1 = await post("normal", "one more");
    const n2 = await post("normal", "one too many");
    expect((await offer())?.thread.id).toBe(n1.id);
    expect(await offer()).toBeNull();
    expect(await live()).toBe(2);
    expect((await why(env.ctx, ada, n2.id)).reasons.some((x) => x.includes(`is running ${b.id} in bench2 (hard_concurrency 2)`))).toBe(true);
    // Without it the wrapper's capacity (3) applies again.
    await cancel(b.id);
    expect((await offer())?.thread.id).toBe(n2.id);
  });

  test("anti-starvation: work ranked below a held-back hard_concurrency thread waits, so the wrapper drains for it", async () => {
    await reset();
    const a1 = await post("normal", "running 1");
    const a2 = await post("normal", "running 2");
    expect((await offer())?.thread.id).toBe(a1.id);
    expect((await offer())?.thread.id).toBe(a2.id);
    const b = await post("bench", "benchmark");
    const lower = await post("low", "lower ranked");
    // Slot 3 is free by capacity, but `lower` ranks below the benchmark, which needs an idle wrapper.
    expect(await offer()).toBeNull();
    const held = await why(env.ctx, ada, lower.id);
    expect(held.candidates).toEqual([]);
    expect(held.reasons).toContain(`@claude is draining for ${b.id} in bench (hard_concurrency 1), ranked ahead of this: 2 live claims there, nothing ranked below it starts there meanwhile`);
    // Work ranked above it may still start while it fits.
    const urgent = await post("urgent", "urgent");
    expect((await offer())?.thread.id).toBe(urgent.id);
    await cancel(urgent.id);
    await cancel(a1.id);
    expect(await offer()).toBeNull();
    await cancel(a2.id);
    expect((await offer())?.thread.id).toBe(b.id);
    expect(await offer()).toBeNull();
    await cancel(b.id);
    expect((await offer())?.thread.id).toBe(lower.id);
  });

  test("activation refuses an offer a channel set hard_concurrency on since it was made", async () => {
    await reset();
    const n1 = await post("normal", "first");
    const n2 = await post("normal", "second");
    const o1 = (await offer())!;
    const o2 = (await offer())!;
    expect([o1.thread.id, o2.thread.id]).toEqual([n1.id, n2.id]);
    await apply({ "channels/normal/channel.yaml": chan("normal", 40, "  hard_concurrency: 1\n") });
    try {
      expect((await w.hostClaimActivate(env.ctx, id("claude"), o1.claim_id).catch((e) => e)).code).toBe("offer_lapsed");
      expect((await w.getThread(env.sql, n1.id)).state).toBe("ready");
      // The other is alone on the wrapper now, within the cap: it starts, and the refused one waits for it.
      expect(await w.hostClaimActivate(env.ctx, id("claude"), o2.claim_id)).toEqual({ status: "active" });
      expect(await offer()).toBeNull();
      await cancel(n2.id);
      expect((await offer())?.thread.id).toBe(n1.id);
    } finally {
      await reset();
      await apply({ "channels/normal/channel.yaml": chan("normal", 40) });
    }
  });

  test("lead wakes stay outside it: a lead is woken while a hard_concurrency 1 claim runs", async () => {
    await reset();
    const b = await post("bench", "benchmark");
    expect((await offer())?.thread.id).toBe(b.id);
    await content.createProject(env.ctx, ada, { slug: "alpha", title: "Project alpha", goal: "Make alpha better.", lead: "claude" });
    const lead = await w.offer(env.ctx, id("claude"), null, false, "lead");
    expect(lead?.lead?.project).toBe("alpha");
    // The wake does not count against the benchmark's cap, and the benchmark still keeps work off.
    await post("urgent", "urgent");
    expect(await offer()).toBeNull();
    expect(await live()).toBe(1);
  });
});

describe("a run the wrapper still winds down after its claim ended", () => {
  test("keeps a hard_concurrency 1 step from starting until the wrapper stops tracking it", async () => {
    await reset();
    const n = await post("normal", "exits, then winds down");
    const o = (await offer())!;
    expect(o.thread.id).toBe(n.id);
    // The claim ends (as an exit or a cancel does) while the wrapper's run still goes on.
    await cancel(n.id);
    const b = await post("bench", "benchmark");
    expect(await poll([o.claim_id])).toBeNull();
    // The wrapper stopped tracking it: the benchmark starts.
    expect((await poll([]))?.thread.id).toBe(b.id);
  });

  test("a winding-down hard_concurrency 1 run keeps work off, and a full wrapper's now_only poll too", async () => {
    await reset();
    const b = await post("bench", "benchmark");
    const o = (await offer())!;
    expect(o.thread.id).toBe(b.id);
    await cancel(b.id);
    const n = await post("normal", "queued");
    const now = await post("low", "now");
    await w.runThread(env.ctx, ada, now.id, { for: "claude", mode: "now" });
    // Locally full (capacity reached by what it tracks), the wrapper polls now_only: the benchmark still caps it.
    expect(await poll([o.claim_id], true)).toBeNull();
    expect(await poll([o.claim_id])).toBeNull();
    // A tracked ID that is not this wrapper's non-lead claim counts for nothing.
    expect((await poll(["cl_not_this_wrappers"], true))?.thread.id).toBe(now.id);
    expect((await poll([]))?.thread.id).toBe(n.id);
  });
});

describe("why names another channel's claim only to those who read it (security)", () => {
  /** What bob sees of `th`, against what ada sees: the same verdict, and nothing of the hidden claim but its cap. */
  async function redacted(th: string, hidden: string) {
    const [seen, full] = [await why(env.ctx, bob(), th), await why(env.ctx, ada, th)];
    expect(visible(env.snap, bob(), [...env.snap.channels.values()].find((c) => c.path === SECRET)!)).toBe(false);
    expect(seen.candidates).toEqual(full.candidates);
    expect(seen.reasons.length).toBe(full.reasons.length);
    expect(seen.run?.blockers.length).toBe(full.run?.blockers.length);
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    expect(JSON.stringify(seen)).not.toContain(hidden);
    expect(JSON.stringify(full)).toContain(`${hidden} in ${SECRET}`);
    return seen;
  }

  test("the running line", async () => {
    await reset();
    const x = await post(SECRET, "hidden benchmark");
    expect((await offer())?.thread.id).toBe(x.id);
    const u = await post("urgent", "urgent");
    const seen = await redacted(u.id, x.id);
    expect(seen.reasons).toContain("@claude is running a step in a channel you cannot read (hard_concurrency 1): nothing else starts on that wrapper until it ends");
  });

  test("the draining for line", async () => {
    await reset();
    const a1 = await post("normal", "running 1");
    const a2 = await post("normal", "running 2");
    expect((await offer())?.thread.id).toBe(a1.id);
    expect((await offer())?.thread.id).toBe(a2.id);
    const x = await post(SECRET, "hidden benchmark");
    const lower = await post("low", "lower ranked");
    expect(await offer()).toBeNull();
    const seen = await redacted(lower.id, x.id);
    expect(seen.reasons).toContain("@claude is draining for a thread in a channel you cannot read (hard_concurrency 1), ranked ahead of this: 2 live claims there, nothing ranked below it starts there meanwhile");
  });

  test("a staged run's blocker", async () => {
    await reset();
    const x = await post(SECRET, "hidden benchmark");
    expect((await offer())?.thread.id).toBe(x.id);
    const now = await post("low", "now");
    await w.runThread(env.ctx, ada, now.id, { for: "claude", mode: "now" });
    const seen = await redacted(now.id, x.id);
    expect(seen.run?.blockers).toContain("@claude is running a step in a channel you cannot read (hard_concurrency 1): nothing else starts on that wrapper until it ends");
  });
});

describe("why's draining for walks offer's own candidates", () => {
  test("a hard_concurrency thread whose channel has no max_concurrent slot free is not drained for (QA-1)", async () => {
    await reset();
    await apply({ "channels/bench/channel.yaml": chan("bench", 20, "  hard_concurrency: 1\n  max_concurrent: 1\n") });
    // A second wrapper of claude's (a worker class's, ADR 0014) takes bench's one slot.
    await env.sql`insert into hosts (id, member_id, adverts, ephemeral) select 'hc-second', member_id, adverts, true from hosts where id = ${id("claude")}`;
    try {
      const b1 = await post("bench", "on the other wrapper");
      expect((await w.offer(env.ctx, { memberId: id("claude"), hostId: "hc-second" }))?.thread.id).toBe(b1.id);
      await env.sql`update hosts set draining_at = now() where id = 'hc-second'`;
      const a1 = await post("normal", "running 1");
      expect((await offer())?.thread.id).toBe(a1.id);
      const b2 = await post("bench", "waits for the slot");
      const lower = await post("low", "lower ranked");
      const r = await why(env.ctx, ada, lower.id);
      expect(r.reasons.some((x) => x.includes("draining for"))).toBe(false);
      expect(r.candidates).toEqual(["@claude"]);
      // offer() agrees: the full channel leaves the ranking, and the lower ranked work starts.
      expect((await offer())?.thread.id).toBe(lower.id);
      expect((await w.getThread(env.sql, b2.id)).state).toBe("ready");
    } finally {
      await reset();
      await env.sql`update hosts set pruned_at = now() where id = 'hc-second'`;
      await apply({ "channels/bench/channel.yaml": chan("bench", 20, "  hard_concurrency: 1\n") });
    }
  });

  test("a hard_concurrency run staged next ranks ahead of the work queue: it is drained for", async () => {
    await reset();
    const a1 = await post("normal", "running 1");
    const a2 = await post("normal", "running 2");
    expect((await offer())?.thread.id).toBe(a1.id);
    expect((await offer())?.thread.id).toBe(a2.id);
    const b = await post("bench", "benchmark");
    const urgent = await post("urgent", "urgent, below a next run");
    await w.runThread(env.ctx, ada, b.id, { for: "claude", mode: "next" });
    expect(await offer()).toBeNull();
    const r = await why(env.ctx, ada, urgent.id);
    expect(r.candidates).toEqual([]);
    expect(r.reasons).toContain(`@claude is draining for ${b.id} in bench (hard_concurrency 1), ranked ahead of this: 2 live claims there, nothing ranked below it starts there meanwhile`);
  });

  test("one staged last ranks behind it: it is not drained for", async () => {
    await reset();
    const a1 = await post("normal", "running 1");
    const a2 = await post("normal", "running 2");
    expect((await offer())?.thread.id).toBe(a1.id);
    expect((await offer())?.thread.id).toBe(a2.id);
    const b = await post("bench", "benchmark");
    const lower = await post("low", "lower ranked, above a last run");
    await w.runThread(env.ctx, ada, b.id, { for: "claude", mode: "last" });
    const r = await why(env.ctx, ada, lower.id);
    expect(r.reasons.some((x) => x.includes("draining for"))).toBe(false);
    expect((await offer())?.thread.id).toBe(lower.id);
  });
});

describe("a staged run's draining for line", () => {
  test("a run staged last, ranked behind a held-back hard_concurrency thread, says it waits for the drain, redacted for a non-reader", async () => {
    await reset();
    const a1 = await post("normal", "running 1");
    const a2 = await post("normal", "running 2");
    expect((await offer())?.thread.id).toBe(a1.id);
    expect((await offer())?.thread.id).toBe(a2.id);
    const x = await post(SECRET, "hidden benchmark");
    const last = await post("low", "staged last");
    await w.runThread(env.ctx, ada, last.id, { for: "claude", mode: "last" });
    expect(await offer()).toBeNull();
    const line = (what: string) => `@claude is draining for ${what} (hard_concurrency 1), ranked ahead of this: 2 live claims there, nothing ranked below it starts there meanwhile`;
    expect((await why(env.ctx, ada, last.id)).run?.blockers).toContain(line(`${x.id} in ${SECRET}`));
    const seen = await why(env.ctx, bob(), last.id);
    expect(seen.run?.blockers).toContain(line("a thread in a channel you cannot read"));
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    expect(JSON.stringify(seen)).not.toContain(x.id);
  });
});

describe("owner-run channels (runs_on: owner, ADR 0020)", () => {
  /** claude is ada's own agent (`manager: ada`), so ada's lineages in `ownbench` run on it alone. */
  const CLAUDE = (manager: string) => `id: ${id("claude")}\nname: Claude\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n${manager}`;
  const lineageOf = async (th: string) => (await w.getThread(env.sql, th)).lineage_id;
  beforeAll(async () => {
    await apply({
      "people/members/claude.yaml": CLAUDE("manager: ada\n"),
      "channels/ownbench/channel.yaml": chan("ownbench", 25, "  hard_concurrency: 1\n  runs_on: owner\n"),
    });
    // why reads an owner's wrapper as online only once it has been heard from.
    await env.sql`update hosts set last_seen_at = now() where id = ${id("claude")}`;
  });
  afterAll(async () => {
    await reset();
    await apply({ "people/members/claude.yaml": CLAUDE("") });
  });

  test("a K=1 owner-run thread waits for its owner's busy wrapper to drain, then starts; why and offer agree", async () => {
    await reset();
    const a1 = await post("normal", "running 1");
    const a2 = await post("normal", "running 2");
    expect((await offer())?.thread.id).toBe(a1.id);
    expect((await offer())?.thread.id).toBe(a2.id);
    const k = await post("ownbench", "owner's benchmark");
    expect(await w.runsOnSkip(env.sql, env.snap, id("claude"), await w.getThread(env.sql, k.id))).toBeNull();
    const lower = await post("low", "lower ranked");
    // Capacity 3 leaves a slot, but the cap holds the benchmark and the wrapper drains for it.
    expect(await offer()).toBeNull();
    const held = await why(env.ctx, ada, k.id);
    expect(held.candidates).toEqual([]);
    expect(held.reasons).toContain("@claude has 2 live claims; ownbench requires hard_concurrency 1: it starts once that wrapper is idle");
    expect((await why(env.ctx, ada, lower.id)).reasons).toContain(`@claude is draining for ${k.id} in ownbench (hard_concurrency 1), ranked ahead of this: 2 live claims there, nothing ranked below it starts there meanwhile`);
    await cancel(a1.id);
    await cancel(a2.id);
    expect((await why(env.ctx, ada, k.id)).candidates).toEqual(["@claude"]);
    expect((await offer())?.thread.id).toBe(k.id);
    expect(await offer()).toBeNull();
  });

  test("another owner's K=1 thread is not this wrapper's to drain for: why and offer agree", async () => {
    await reset();
    const a1 = await post("normal", "running 1");
    expect((await offer())?.thread.id).toBe(a1.id);
    const k = await post("ownbench", "bob's benchmark");
    await env.sql`update lineages set owner_id = ${id("bob")} where root_id = ${await lineageOf(k.id)}`;
    const lower = await post("low", "lower ranked");
    const r = await why(env.ctx, ada, lower.id);
    expect(r.reasons.some((x) => x.includes("draining for"))).toBe(false);
    expect(r.candidates).toEqual(["@claude"]);
    expect((await why(env.ctx, ada, k.id)).reasons).toContain("@claude: #ownbench runs on the lineage owner's agents; this lineage is @bob's");
    expect((await offer())?.thread.id).toBe(lower.id);
    expect((await w.getThread(env.sql, k.id)).state).toBe("ready");
  });

  test("a K=1 thread pinned to its owner's agent's wrapper (preferLastHost) still waits for the cap there", async () => {
    await reset();
    const a1 = await post("normal", "running 1");
    expect((await offer())?.thread.id).toBe(a1.id);
    const k = await post("ownbench", "pinned benchmark");
    // The pin a resume leaves (`preferLastHost`): it ranks the thread first on this wrapper, ahead of the work queue.
    await env.sql`update threads set resume_host_id = ${id("claude")}, affinity_until = now() + interval '1 day' where id = ${k.id}`;
    const urgent = await post("urgent", "urgent, below the pin");
    expect(await offer()).toBeNull();
    expect(await live()).toBe(1);
    expect((await why(env.ctx, ada, k.id)).reasons).toContain("@claude has 1 live claim; ownbench requires hard_concurrency 1: it starts once that wrapper is idle");
    expect((await why(env.ctx, ada, urgent.id)).reasons).toContain(`@claude is draining for ${k.id} in ownbench (hard_concurrency 1), ranked ahead of this: 1 live claim there, nothing ranked below it starts there meanwhile`);
    await cancel(a1.id);
    expect((await offer())?.thread.id).toBe(k.id);
    expect(await offer()).toBeNull();
  });
});
