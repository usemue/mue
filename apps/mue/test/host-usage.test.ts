// Swarm spend on the wrapper (ADR 0017, L5): the provider log reader and its meter, then `serve` reporting
// `usage_delta` on heartbeats against a stubbed Mue server and a fake T3, and parking a run its budget paused.
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { weighted } from "../src/domain/swarm.ts";
import { serve } from "../src/host/main.ts";
import { turnUsageOf } from "../src/host/t3.ts";
import { SpendMeter, type Spend } from "../src/host/usage.ts";
import type { Offer } from "../src/server/work.ts";
import { providerLogs, type ClaudeUsage, type CodexTotal } from "./provider-log-mock.ts";
import { fakeT3 } from "./t3-usage-mock.ts";

const cw = (u: ClaudeUsage) => weighted({ uncached_input: u.input_tokens, cache_write: u.cache_creation_input_tokens, cache_read: u.cache_read_input_tokens, output: u.output_tokens });
const U1: ClaudeUsage = { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 1000, output_tokens: 20 }; // 270
const U2: ClaudeUsage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }; // 15
const U3: ClaudeUsage = { input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 4 }; // 7
const prompt = (claim: string) => `You are working a Mue thread.\nexport MUE_CLAIM_TOKEN_FILE=/home/x/.mue/host/claims/${claim}/token\n`;
const spend = (key: string): Spend => ({ key, since: Date.now() - 1000, reported: 0 });

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});
const logs = () => {
  const l = providerLogs();
  cleanup.push(() => rmSync(l.root, { recursive: true, force: true }));
  return l;
};

test("Claude: each message ID counts once however many lines repeat it; subagent logs count, even ones that appear later", () => {
  const l = logs();
  const s = l.claudeSession("/repo", "s1", prompt("cl_one"));
  s.assistant("msg_1", U1, 3);
  const m = new SpendMeter(spend("cl_one"), "claudeAgent", l.roots);
  expect(m.logTotal()).toBe(270);
  s.assistant("msg_1", U1, 2); // more lines of the same message
  s.assistant("msg_2", U2, 2);
  expect(m.logTotal()).toBe(270 + 15);
  s.subagent("a1").assistant("msg_s1", U3, 2);
  expect(m.logTotal()).toBe(270 + 15 + 7);
});

test("Codex: cumulative counts are diffed, not summed, and uncached input excludes cache reads and writes", () => {
  const l = logs();
  const r = l.codexRollout(new Date(), "r1", prompt("cl_cx"));
  const t1: CodexTotal = { input_tokens: 500, cached_input_tokens: 300, cache_write_input_tokens: 0, output_tokens: 10 };
  const t2: CodexTotal = { input_tokens: 1000, cached_input_tokens: 700, cache_write_input_tokens: 100, output_tokens: 50 };
  r.tokenCount(t1);
  const m = new SpendMeter(spend("cl_cx"), "codex", l.roots);
  expect(m.logTotal()).toBe(200 + 10 + 30);
  r.tokenCount(t2);
  r.tokenCount(t2); // repeated as Codex does after a turn
  expect(m.logTotal()).toBe(200 + 100 + 50 + 70);
  expect(m.take()).toEqual({ seq: 1, n: 420 });
});

test("a partial last line waits for its newline", () => {
  const l = logs();
  const s = l.claudeSession("/repo", "s1", prompt("cl_p"));
  const whole = JSON.stringify({ type: "assistant", message: { id: "msg_1", usage: U1 } });
  s.partial(whole.slice(0, 40));
  const m = new SpendMeter(spend("cl_p"), "claudeAgent", l.roots);
  expect(m.logTotal()).toBe(0);
  s.partial(`${whole.slice(40)}\n`);
  expect(m.logTotal()).toBe(270);
  const r = l.codexRollout(new Date(), "r1", prompt("cl_q"));
  const c = new SpendMeter(spend("cl_q"), "codex", l.roots);
  const tc = JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1 } } } });
  r.partial(tc.slice(0, 30));
  expect(c.logTotal()).toBe(0);
  r.partial(`${tc.slice(30)}\n`);
  expect(c.logTotal()).toBe(11);
});

test("the log is the one with the claim ID in its first 64 KB, touched since the claim started", () => {
  const l = logs();
  l.claudeSession("/repo", "other", prompt("cl_other")).assistant("msg_o", U1);
  const late = l.claudeSession("/repo", "late", "x".repeat(70 * 1024));
  late.assistant("msg_l", U1);
  late.partial(`${JSON.stringify({ type: "user", message: { content: prompt("cl_mine") } })}\n`); // the ID, past the window
  const old = l.claudeSession("/elsewhere", "old", prompt("cl_mine"));
  old.assistant("msg_old", U1);
  const past = new Date(Date.now() - 3_600_000);
  utimesSync(old.path, past, past);
  const m = new SpendMeter(spend("cl_mine"), "claudeAgent", l.roots);
  expect(m.logTotal()).toBe(0);
  l.claudeSession("/elsewhere", "mine", prompt("cl_mine")).assistant("msg_m", U2);
  expect(m.logTotal()).toBe(15);
  l.codexRollout(new Date(), "r-other", prompt("cl_other")).tokenCount({ input_tokens: 9, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 });
  expect(new SpendMeter(spend("cl_mine"), "codex", l.roots).logTotal()).toBe(0);
  expect(new SpendMeter(spend("cl_mine"), "antigravity", l.roots).logTotal()).toBe(0); // no log read for others
});

test("reconcile adds only T3's shortfall over the log; deltas never go negative, and one in flight is resent as it was, under its number", () => {
  const l = logs();
  const s = l.claudeSession("/repo", "s1", prompt("cl_r"));
  s.assistant("msg_1", U1);
  const sp = spend("cl_r");
  const m = new SpendMeter(sp, "claudeAgent", l.roots);
  m.reconcile(200); // less than the log: nothing more owed
  expect(m.take()).toEqual({ seq: 1, n: 270 });
  s.assistant("msg_2", U2);
  expect(m.take()).toEqual({ seq: 1, n: 270 }); // that beat failed (or its answer was lost): the same delta, the same number
  // A crash before its answer: the persisted Spend resends it under the same number (the server counts a number once).
  const restarted = new SpendMeter(JSON.parse(JSON.stringify(sp)) as Spend, "claudeAgent", l.roots);
  expect(restarted.take()).toEqual({ seq: 1, n: 270 });
  m.commit();
  expect(sp.reported).toBe(270);
  expect(m.take()).toEqual({ seq: 2, n: 15 });
  m.commit();
  m.reconcile(500);
  expect(m.take()).toEqual({ seq: 3, n: 215 });
  m.commit();
  m.reconcile(400); // a smaller read later never takes back
  m.reconcile(null);
  expect(m.take()).toBeNull();
  expect(sp.reported).toBe(500);
  expect(cw(U1)).toBe(270);
});

// ── the wrapper ────────────────────────────────────────────────────────────

type Status = { claim_status: string; end_reason: string | null; state: string; cancel?: boolean; pause?: boolean };

function wrapper() {
  const l = logs();
  const home = `${l.root}/home`;
  const sessions = new Map<string, ReturnType<typeof l.claudeSession>>();
  // T3 starting a run is Claude Code starting its session log, the prompt first.
  const fake = fakeT3(home, (threadId, text) => {
    if (!sessions.has(threadId)) sessions.set(threadId, l.claudeSession(home, threadId, text));
  });
  const offers: Offer[] = [];
  const status = new Map<string, Status>();
  // Heartbeat bodies' claim entries, and whether the server took that beat.
  const beats: { ok: boolean; claims: { claim_id: string; usage_delta?: number; usage_seq?: number }[] }[] = [];
  const down = { on: false };
  const c = {
    call: async (id: string, _params: Record<string, string> = {}, body?: any): Promise<any> => {
      switch (id) {
        case "host.hello":
          return { member: "claude", skill: null, recommended_version: null };
        case "host.offer": {
          const o = offers.shift();
          if (o) return o;
          await Bun.sleep(5);
          return { offer: null };
        }
        case "host.heartbeat":
          beats.push({ ok: !down.on, claims: body.claims });
          if (down.on) throw new Error("server down");
          return { lease_remaining_s: 300, release: [], claims: (body.claims as { claim_id: string }[]).map((x) => ({ claim_id: x.claim_id, cancel: false, follow_ups: [], ...(status.get(x.claim_id) ?? { claim_status: "active", end_reason: null, state: "claimed" }) })) };
        default:
          return {};
      }
    },
  };
  const drain = new AbortController();
  const lines: string[] = [];
  const spy = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  cleanup.push(() => void (console.log = spy));
  const serving = serve({ conf: { server: "http://mue.test", t3: { url: "http://t3.test" }, runtime_mode: "full-access", capacity: 2 }, c, t3: fake.t3, home, scratch: `${home}/scratch`, signal: drain.signal, timing: { beat: 20, idlePoll: 5, idleWait: 5_000, quietSpend: 100 }, usageRoots: l.roots });
  cleanup.unshift(async () => {
    drain.abort();
    await serving;
  });
  const offer = (claim: string): Offer => ({
    claim_id: claim, claim_token: `tok-${claim}`, status: "offered", offered_until: null,
    thread: { id: `th_${claim}`, title: "Swarm seat", channel: "ch", channel_path: "dev/swarm", config_rev: "r1", trust: "trusted", sensitive: false },
    prompt: "PROMPT", run: { workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", worktree: false },
    secrets: [], skill: {},
  });
  /** What the server took for a claim, summed over the beats it acknowledged. */
  const reported = (claim: string) => beats.filter((b) => b.ok).flatMap((b) => b.claims).filter((x) => x.claim_id === claim).reduce((n, x) => n + (x.usage_delta ?? 0), 0);
  const parked = () => (existsSync(`${home}/parked.json`) ? (JSON.parse(readFileSync(`${home}/parked.json`, "utf8")) as { claimId: string; spend?: Spend }[]) : []);
  return { ...fake, sessions, offers, status, beats, down, offer, reported, parked, lines };
}

async function until(check: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

test("heartbeats carry usage_delta, only the increment, omitted at 0, numbered; a failed beat's delta is resent as it was before anything newer", async () => {
  const w = wrapper();
  w.offers.push(w.offer("cl_beat"));
  await until(() => w.sessions.size === 1, "the run's session log");
  const s = [...w.sessions.values()][0]!;
  await until(() => w.beats.some((b) => b.ok && b.claims.some((x) => x.claim_id === "cl_beat")), "a beat for the claim");
  expect(w.beats.filter((b) => b.ok).flatMap((b) => b.claims).every((x) => !("usage_delta" in x))).toBe(true); // nothing spent yet
  s.assistant("msg_1", U1, 3);
  await until(() => w.reported("cl_beat") === 270, "the first spend");
  w.down.on = true;
  s.assistant("msg_2", U2);
  await until(() => w.beats.some((b) => !b.ok && b.claims.some((x) => x.usage_delta === 15)), "a failed beat carrying it");
  s.assistant("msg_3", U3, 2);
  const failed = w.beats.length;
  await until(() => w.beats.slice(failed).some((b) => !b.ok && b.claims.some((x) => x.claim_id === "cl_beat")), "the next failed beat");
  // The failed one again, as it was and under its number (the server may have taken it): the newer spend waits.
  expect(w.beats.slice(failed).filter((b) => !b.ok).flatMap((b) => b.claims).map((x) => [x.usage_delta, x.usage_seq])).toContainEqual([15, 2]);
  w.down.on = false;
  await until(() => w.reported("cl_beat") === 292, "both, once the server is back");
  const ok = w.beats.filter((b) => b.ok).flatMap((b) => b.claims).filter((x) => x.usage_delta);
  expect(ok.map((x) => [x.usage_delta, x.usage_seq])).toEqual([[270, 1], [15, 2], [7, 3]]);
  await Bun.sleep(60);
  expect(w.reported("cl_beat")).toBe(292); // never again
});

for (const [why, st] of [
  ["a pause answer (budget_paused)", { claim_status: "ended", end_reason: "budget_paused", state: "waiting", cancel: true, pause: true }],
  ["a swarm pause", { claim_status: "ended", end_reason: "swarm_paused", state: "waiting", cancel: true }],
  ["a seat's own pause", { claim_status: "ended", end_reason: "seat_paused", state: "waiting", cancel: true }],
] as const) {
  test(`${why} interrupts the run and parks the conversation; its last spend is reconciled with T3's finished turns`, async () => {
    const w = wrapper();
    w.offers.push(w.offer("cl_p"));
    await until(() => w.sessions.size === 1, "the run's session log");
    const conv = [...w.sessions.keys()][0]!;
    [...w.sessions.values()][0]!.assistant("msg_1", U1);
    await until(() => w.reported("cl_p") === 270, "the logged spend");
    w.turn(conv, "running", { inputTokens: 99_999, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0 }); // a snapshot, not spend
    await Bun.sleep(60);
    expect(w.reported("cl_p")).toBe(270);
    w.status.set("cl_p", st);
    // T3's finished turn holds more than the log showed: 300 uncached + 100 written + 50 out + 600/10 read = 510.
    w.turn(conv, "completed", { inputTokens: 1000, cachedInputTokens: 600, cacheCreationTokens: 100, outputTokens: 50 });
    await until(() => w.parked().some((p) => p.claimId === "cl_p"), "the park");
    expect(w.log.some((x) => x.op === "interrupt" && x.threadId === conv)).toBe(true);
    expect(w.log.some((x) => x.op === "settle")).toBe(false);
    expect(w.reported("cl_p")).toBe(510);
    expect(w.parked().find((p) => p.claimId === "cl_p")!.spend).toMatchObject({ key: "cl_p", reported: 510 });
  });
}

test("T3's turn usage is read when a turn finishes, not on every beat", async () => {
  const w = wrapper();
  w.offers.push(w.offer("cl_t3"));
  await until(() => w.sessions.size === 1, "the run's session log");
  const conv = [...w.sessions.keys()][0]!;
  await until(() => w.beats.filter((b) => b.ok).length > 5, "a few beats while the turn runs");
  expect(w.log.filter((x) => x.op === "turnUsage")).toEqual([]);
  // The turn ends: T3 holds 510 the log never showed; read once, reported on the next beat.
  w.turn(conv, "completed", { inputTokens: 1000, cachedInputTokens: 600, cacheCreationTokens: 100, outputTokens: 50 });
  w.running.delete(conv);
  await until(() => w.reported("cl_t3") === 510, "the finished turn's spend");
  const reads = w.log.filter((x) => x.op === "turnUsage").length;
  await Bun.sleep(80);
  expect(w.log.filter((x) => x.op === "turnUsage").length).toBe(reads);
});

test("a run whose session log is never found says so once: running N min, 0 spend read", async () => {
  const w = wrapper();
  const o = w.offer("cl_quiet");
  w.offers.push({ ...o, run: { ...o.run, provider: "codex", model: "gpt-5" } }); // the fake writes no Codex rollout
  await until(() => w.lines.some((x) => x.includes("claim cl_quiet, running") && x.includes("0 spend read")), "the log line");
  await Bun.sleep(80);
  expect(w.lines.filter((x) => x.includes("claim cl_quiet, running")).length).toBe(1);
});

test("T3's turns count their subagents' usage (otherUsage): input as cache reads when T3 gives no split", () => {
  const main = { inputTokens: 2_150_733, cachedInputTokens: 2_134_322, cacheCreationTokens: 16_387, outputTokens: 8_865 };
  const base = turnUsageOf({ projection: { providerTurns: [{ status: "completed", turnTokenUsage: { ...main, otherUsage: { inputTokens: 0, outputTokens: 0 } } }] } })!;
  expect(base).toBe(weighted({ uncached_input: 24, cache_write: 16_387, cache_read: 2_134_322, output: 8_865 }));
  const sub = turnUsageOf({ projection: { providerTurns: [{ status: "completed", turnTokenUsage: { ...main, otherUsage: { inputTokens: 8_280_000, outputTokens: 12_000 } } }] } })!;
  expect(sub - base).toBe(828_000 + 12_000);
  // A split, when given, is weighted as the main usage is.
  const split = turnUsageOf({ projection: { providerTurns: [{ status: "completed", turnTokenUsage: { ...main, otherUsage: { inputTokens: 1000, cachedInputTokens: 900, cacheCreationTokens: 0, outputTokens: 10 } } }] } })!;
  expect(split - base).toBe(100 + 90 + 10);
});
