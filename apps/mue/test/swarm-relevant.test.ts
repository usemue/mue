// Swarms (ADR 0017 addendum): targeted board delivery. A worker hunts blind first; then each turn boundary carries the
// relevant board changes by others since its last turn, once; a late seat (`--context-slice`, a verifier, a fork) starts
// with the relevant items already there. Against the real database, through real offers (test/swarm-mock.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { globMatch } from "../src/domain/glob.ts";
import {
  BRIEF_MATCH_MAX, GLOB_MAX, itemPaths, KEYWORDS_MAX, keywordsOf, PATH_MAX, PATHS_MAX, pathsIn, pathsOverlap, relevant, TARGET_PATHS_MAX, targetPaths, type SeatFocus,
} from "../src/domain/swarm.ts";
import { authenticate } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { tx } from "../src/server/db.ts";
import * as board from "../src/server/swarm-board.ts";
import * as swarm from "../src/server/swarm-core.ts";
import { boardShared, focusOf } from "../src/server/swarm-relevant.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { cpuMs } from "./cpu-time.ts";
import { fails, take, threadState, world, type Run, type World } from "./swarm-mock.ts";

const DELTA = "## Relevant board updates since your last turn";
const SLICE = "## Relevant prior board items";

/**
 * The worst a seat's managers may set (finding security-swarm-target-glob-cost): a target of BRIEF_MATCH_MAX characters
 * naming as many of the longest globs as fit (`n` of them), none failing early ("**a**a…"), each starting with a star
 * and ending in `*.ts` so the free prefix and suffix checks pass every hostile path (the budget pays for every pair), and
 * none matching one (a `q`); and keywords as many as count.
 */
const hostileTarget = (n = TARGET_PATHS_MAX) => {
  const len = Math.min(GLOB_MAX, Math.floor((BRIEF_MATCH_MAX - (n - 1)) / n));
  return Array.from({ length: n }, (_, k) => `${"**a".repeat(len).slice(0, len - 6)}${k}q*.ts`).join(" ");
};
const hostileKeywords = Array.from({ length: KEYWORDS_MAX }, (_, k) => `aaaa${k}`).join(",");
/** The worst member text: a path of PATH_MAX characters in the title, and PATHS_MAX of them in the summary. */
const longPath = (k: number) => `${"a".repeat(PATH_MAX - 8)}/${String(k).padStart(4, "0")}.ts`;
const hostileItem = (k: number) => ({ title: longPath(k * 100), summary: Array.from({ length: PATHS_MAX }, (_, j) => longPath(k * 100 + j + 1)).join(" ") });

describe("the matcher", () => {
  const focus = (o: Partial<SeatFocus>): SeatFocus => ({ paths: [], keywords: [], items: new Set(), ...o });
  const item = (title: string, o: { id?: string; summary?: string; adder_target?: string | null } = {}) => ({ id: o.id ?? "it_x", title, summary: o.summary ?? "", adder_target: o.adder_target ?? null });

  test("paths in text: slashes and file names, normalized; globs only in a target; plain words are not paths", () => {
    const t = "Look at ./apps/mue/src/server/, then swarm-core.ts and src/**/*.sql. Is it work.ts? Nothing else.";
    expect(pathsIn(t, true)).toEqual(["apps/mue/src/server", "swarm-core.ts", "src/**/*.sql", "work.ts"]);
    // Member text names no glob: a star makes no path.
    expect(pathsIn(t)).toEqual(["apps/mue/src/server", "swarm-core.ts", "work.ts"]);
    expect(targetPaths("src/**/*.sql")).toEqual(["src/**/*.sql"]);
    expect(pathsIn("the checkout database is slow, v1.2")).toEqual([]);
  });

  test("prose is not a path: URLs, dotted abbreviations, short word pairs", () => {
    expect(pathsIn("see e.g. the retry, i.e. v2 and node.js")).toEqual(["node.js"]);
    expect(pathsIn("E.g., a.m. and U.S.A.")).toEqual([]);
    expect(pathsIn("see https://example.com/src/thing, git+ssh://host/x.git and (//cdn.example.com/a.js)")).toEqual([]);
    expect(pathsIn("as in <https://x.io/a> and src/a.ts")).toEqual(["src/a.ts"]);
    expect(pathsIn("and/or N/A I/O w/o yes/no on/off he/she")).toEqual([]);
    // Any other pair is a path, short or not.
    expect(pathsIn("src/web src/db ui/x lib/a.ts apps/mue")).toEqual(["src/web", "src/db", "ui/x", "lib/a.ts", "apps/mue"]);
    // QA's repros (F2): prose leaves the adder's target in place.
    const f = focus({ paths: targetPaths("apps/mue/src/server") });
    const adder_target = "apps/mue/src/server/work.ts";
    expect(relevant(f, item("Claims are never released after a crash", { adder_target }))).toBe(true);
    expect(relevant(f, item("Claims are never released, e.g. after a crash", { adder_target }))).toBe(true);
    expect(relevant(f, item("Claims leak, i.e. never released", { adder_target }))).toBe(true);
    expect(relevant(f, item("Retry and/or give up, N/A", { adder_target }))).toBe(true);
    expect(relevant(focus({ paths: ["src"] }), item("see https://example.com/src/thing"))).toBe(false);
  });

  test("bare file names keep the adder's target; a module name matches a file by its stem", () => {
    const f = focus({ paths: targetPaths("apps/mue/src/server") });
    expect(relevant(f, item("Lock order bug in swarm-core.ts", { adder_target: "apps/mue/src/server/swarm-core.ts" }))).toBe(true);
    // QA's live case (F3).
    expect(relevant(f, item("My own find in work.ts", { adder_target: "apps/mue/src/server/work.ts" }))).toBe(true);
    expect(itemPaths(item("work.ts and db.ts", { adder_target: "apps/mue/src/server" }))).toEqual(["work.ts", "db.ts", "apps/mue/src/server"]);
    // A folder in the text still stands alone.
    expect(relevant(f, item("In apps/mue/src/web/app.css and work.ts", { adder_target: "apps/mue/src/server" }))).toBe(false);
    expect(relevant(f, item("Only in work.ts", { adder_target: "apps/mue/src/web" }))).toBe(false);
    const billing = focus({ paths: targetPaths("billing") });
    expect(relevant(billing, item("Rounding in src/billing.ts"))).toBe(true);
    expect(relevant(billing, item("Rounding in src/billings.ts"))).toBe(false);
  });

  test("hostile text never stalls the matcher (linear glob, bounded tokens)", () => {
    // CPU time, best of 3: the slowest case takes ~30 ms idle. Each `fn` checks its own answer.
    const within = (ms: number, fn: () => unknown) => {
      let best = Infinity;
      for (let i = 0; i < 3 && best >= ms; i++) best = Math.min(best, cpuMs(fn));
      expect(best).toBeLessThan(ms);
    };
    // First, small enough that a backtracking matcher fails here (~500 ms) instead of hanging on the cases below.
    within(100, () => expect(globMatch(`${"**a".repeat(4)}b`, "a".repeat(300))).toBe(false));
    const f = focus({ paths: targetPaths("apps/mue/src/**/*.ts"), keywords: ["deadlock"] });
    const long = Array.from({ length: 25_000 }, (_, i) => `src/m${i}.ts`).join(" ");
    expect(long.length).toBeGreaterThan(200_000);
    within(100, () => expect(relevant(f, item(`${"*".repeat(30)}x`, { adder_target: "apps/mue/src/server/work.ts" }))).toBe(true));
    within(100, () => expect(relevant(f, item("**a".repeat(12), { summary: "a".repeat(250) }))).toBe(false));
    within(100, () => expect(relevant(f, item(long))).toBe(false));
    within(100, () => expect(relevant(f, item("x".repeat(200_000)))).toBe(false));
    // A glob in a target against a long value: linear in the value.
    const g = focus({ paths: targetPaths("**a".repeat(12)) });
    within(100, () => expect(relevant(g, item(`${"a".repeat(240)}/b.ts`))).toBe(false));
    within(100, () => expect(globMatch("**a".repeat(12), "a".repeat(100_000))).toBe(true));
    within(100, () => expect(globMatch(`${"*a".repeat(20)}b`, "a".repeat(10_000))).toBe(false));
  });

  test("the target side is capped too: a few short globs, a few keywords; an item stands for a bounded number of paths", () => {
    for (const n of [TARGET_PATHS_MAX, TARGET_PATHS_MAX - 1]) {
      const t = hostileTarget(n);
      expect(t.length).toBeLessThanOrEqual(BRIEF_MATCH_MAX);
      expect(targetPaths(t)).toHaveLength(n);
      expect(targetPaths(t).every((p) => p.length <= GLOB_MAX)).toBe(true);
    }
    // More paths than TARGET_PATHS_MAX: the first count; a glob longer than GLOB_MAX is not a path; a plain long path is.
    expect(targetPaths(Array.from({ length: 12 }, (_, i) => `src/m${i}`).join(" "))).toEqual(Array.from({ length: TARGET_PATHS_MAX }, (_, i) => `src/m${i}`));
    expect(targetPaths(`src/${"*a".repeat(GLOB_MAX)} lib/x`)).toEqual(["lib/x"]);
    expect(targetPaths(`src/${"a".repeat(GLOB_MAX)}`)).toEqual([`src/${"a".repeat(GLOB_MAX)}`]);
    expect(keywordsOf({ keywords: Array.from({ length: 20 }, (_, i) => `k${i}`).join(",") })).toHaveLength(KEYWORDS_MAX);
    const it = hostileItem(1);
    expect(pathsIn(it.summary)).toHaveLength(PATHS_MAX);
    expect(itemPaths({ ...it, adder_target: null })).toHaveLength(PATHS_MAX);
    expect(itemPaths({ title: "a.ts", summary: Array.from({ length: 40 }, (_, i) => `f${i}.ts`).join(" "), adder_target: hostileTarget() })).toHaveLength(PATHS_MAX);
  });

  test("relevant's total work is bounded: the worst target against 100 of the worst items, every seat focus shape", () => {
    const items = Array.from({ length: 100 }, (_, k) => ({ id: `it_h${k}`, ...hostileItem(k), adder_target: hostileTarget() }));
    // Bare file names only: the adder's target (globs) counts too, glob against glob.
    const bare = Array.from({ length: 100 }, (_, k) => ({ id: `it_b${k}`, title: "x", summary: Array.from({ length: PATHS_MAX }, (_, j) => `${"a".repeat(PATH_MAX - 8)}${j}.ts`).join(" "), adder_target: hostileTarget() }));
    const own = new Set(Array.from({ length: 500 }, (_, k) => `it_own${k}`));
    for (const target of [hostileTarget(), hostileTarget(TARGET_PATHS_MAX - 1)]) {
      // A seat's delta (its own items too), and a fork's focus (its item's paths and its adder's target).
      const seat = focusOf({ target, keywords: hostileKeywords }, null, own);
      const fork = focusOf(null, null, ["it_b0"], itemPaths(bare[0]!));
      expect([seat.paths.length, seat.keywords.length, fork.paths.length]).toEqual([targetPaths(target).length, KEYWORDS_MAX, TARGET_PATHS_MAX]);
      for (const f of [seat, fork]) {
        for (const list of [items, bare]) {
          const t0 = performance.now();
          for (const i of list) relevant(f, i);
          expect(performance.now() - t0).toBeLessThan(200);
        }
      }
    }
  });

  test("one glob matcher: `*` within a segment, `**` across", () => {
    expect(globMatch("mue/*", "mue/fix")).toBe(true);
    expect(globMatch("mue/*", "mue/our-work/fix")).toBe(false);
    expect(globMatch("mue/**", "mue/our-work/fix")).toBe(true);
    expect(globMatch("mue/***", "mue/our-work/fix")).toBe(true);
    expect(globMatch("**/fix", "mue/our-work/fix")).toBe(true);
    expect(globMatch("agent-*", "agent-7")).toBe(true);
    expect(globMatch("a.c", "abc")).toBe(false);
    expect(globMatch("*", "")).toBe(true);
    expect(globMatch("", "x")).toBe(false);
  });

  test("paths overlap by folder, glob or file name, not by a shared stem", () => {
    expect(pathsOverlap("src/server", "src/server/swarm-core.ts")).toBe(true);
    expect(pathsOverlap("src/server/swarm-core.ts", "src/server")).toBe(true);
    expect(pathsOverlap("src/**/*.ts", "src/server/work.ts")).toBe(true);
    expect(pathsOverlap("src/*.ts", "src/server/work.ts")).toBe(false);
    expect(pathsOverlap("apps/mue/src/server/work.ts", "work.ts")).toBe(true);
    expect(pathsOverlap("src/server", "src/serverless")).toBe(false);
    expect(pathsOverlap("src/server", "test/server")).toBe(false);
  });

  test("an item is relevant by its paths, its adder's target, the seat's own items, or a keyword", () => {
    const f = focus({ paths: pathsIn("apps/mue/src/server/swarm-core.ts"), keywords: keywordsOf({ keywords: "Deadlock, pool size" }), items: new Set(["it_mine"]) });
    expect(relevant(f, item("Lock order in swarm-core.ts"))).toBe(true);
    expect(relevant(f, item("Looks unrelated", { adder_target: "apps/mue/src/server" }))).toBe(true);
    expect(relevant(f, item("anything", { id: "it_mine" }))).toBe(true);
    expect(relevant(f, item("Duplicate of IT_MINE"))).toBe(true);
    expect(relevant(f, item("A deadlock under load"))).toBe(true);
    expect(relevant(f, item("x", { summary: "the pool size is 10" }))).toBe(true);
    expect(relevant(f, item("deadlocks are words, not keywords"))).toBe(false);
    expect(relevant(f, item("CSS in apps/mue/src/web/app.css"))).toBe(false);
    expect(relevant(focus({}), item("anything at all in src/server"))).toBe(false);
    // An adder's target counts only when the item's own text names no path.
    expect(relevant(f, item("CSS in apps/mue/src/web/app.css", { adder_target: "apps/mue/src/server" }))).toBe(false);
  });

  test("in a target, `**/` matches zero or more folders; the configuration's globs keep needing one", () => {
    expect(pathsOverlap("dir/**/*.ts", "dir/x.ts")).toBe(true);
    expect(pathsOverlap("dir/**/*.ts", "dir/a/b/x.ts")).toBe(true);
    expect(pathsOverlap("**/*.ts", "src/x.ts")).toBe(true);
    expect(pathsOverlap("**/*.ts", "x.ts")).toBe(true);
    expect(pathsOverlap("dir/**/*.ts", "dirx/y.ts")).toBe(false);
    expect(pathsOverlap("dir/**/*.ts", "dir/x.sql")).toBe(false);
    expect(globMatch("a**/b", "ab", true)).toBe(false); // only a `**` that fills a segment
    expect(globMatch("dir/**/*.ts", "dir/x.ts")).toBe(false); // the configuration's semantics are unchanged
    expect(relevant(focus({ paths: targetPaths("apps/mue/src/server/**/*.ts") }), item("Race in apps/mue/src/server/work.ts"))).toBe(true);
  });

  test("in a target, `**/` skips folders only at a segment boundary, never into the middle of a name", () => {
    expect(globMatch("**/auth/*.ts", "src/oauth/x.ts", true)).toBe(false);
    expect(globMatch("apps/mue/src/**/work.ts", "apps/mue/src/server/framework.ts", true)).toBe(false);
    expect(globMatch("**/work.ts", "homework.ts", true)).toBe(false);
    expect(globMatch("a/**/b", "a/xb", true)).toBe(false);
    expect(globMatch("**/auth/*.ts", "src/auth/x.ts", true)).toBe(true);
    expect(globMatch("a/**/b", "a/x/b", true)).toBe(true);
  });

  test("the glob matcher agrees with a regex reference on every short glob and value (seeded fuzz)", () => {
    // Reference: `**/` at a segment start → `(?:.*/)?` (zeroDirs only), other `**` → `.*`, `*` → `[^/]*`.
    const reference = (glob: string, zeroDirs: boolean) => {
      let re = "";
      for (let i = 0; i < glob.length; ) {
        let j = i;
        while (glob[j] === "*") j++;
        if (j === i) re += glob[j++];
        else if (j - i === 1) re += "[^/]*";
        else if (zeroDirs && glob[j] === "/" && (i === 0 || glob[i - 1] === "/")) re += "(?:.*/)?", j++;
        else re += ".*";
        i = j;
      }
      return new RegExp(`^${re}$`, "s");
    };
    let seed = 0x5eed;
    const rand = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
    const word = (alphabet: string) => Array.from({ length: rand(9) }, () => alphabet[rand(alphabet.length)]).join("");
    for (let k = 0; k < 20_000; k++) {
      const g = word("ab/*");
      const v = word("ab/");
      for (const zeroDirs of [false, true]) {
        if (globMatch(g, v, zeroDirs) !== reference(g, zeroDirs).test(v)) throw new Error(`globMatch(${JSON.stringify(g)}, ${JSON.stringify(v)}, ${zeroDirs})`);
      }
    }
  });

  test("the glob budget is charged only where a glob can match: realistic multi-glob targets find a hit named last", () => {
    // Repo-relative paths an item may name (a review finding, a stack trace): 32 of them, about 47 characters each.
    const named = (n: number, hit: string) => [...Array.from({ length: n - 1 }, (_, k) => `packages/boomer-css/src/runtime/module-${String(k).padStart(3, "0")}.ts`), hit];
    const five = "apps/mue/src/server/**/*.ts apps/mue/src/domain/**/*.ts apps/mue/src/web/**/*.tsx apps/mue/src/cli/**/*.ts apps/mue/test/**/*.test.ts";
    for (const n of [9, 13, 17, PATHS_MAX]) {
      const it = item("Several files", { summary: named(n, "apps/mue/test/unit/swarm-relevant.test.ts").join(" ") });
      expect(itemPaths(it)).toHaveLength(n);
      expect(relevant(focus({ paths: targetPaths(five) }), it)).toBe(true);
    }
    const eight = `${five} apps/mue/migrations/*.sql **/*.md packages/boomer-css/src/**/*.test.ts`;
    expect(targetPaths(eight)).toHaveLength(TARGET_PATHS_MAX);
    const last = item("Several files", { summary: named(PATHS_MAX, "apps/mue/src/web/pages/swarm/board-panel.tsx").join(" ") });
    expect(relevant(focus({ paths: targetPaths(eight) }), last)).toBe(true);
    // The real migration file named before a 31-line stack trace.
    const trace = Array.from({ length: 31 }, (_, k) => `at handler (node_modules/.pnpm/hono@4.6.1/node_modules/hono/dist/hono-base-${k}.js:12:34)`);
    const migration = item("Migration fails", { summary: ["apps/mue/migrations/0045_swarm_seen.sql", ...trace].join("\n") });
    expect(relevant(focus({ paths: targetPaths(eight) }), migration)).toBe(true);
    // The free checks keep what `**/` may stand for: a leading glob, and none in the file's folder.
    expect(relevant(focus({ paths: targetPaths("**/work.ts") }), item("Race in work.ts"))).toBe(true);
    expect(relevant(focus({ paths: targetPaths("apps/mue/src/server/**/work.ts") }), item("Race in apps/mue/src/server/work.ts"))).toBe(true);
    // A miss is still a miss.
    expect(relevant(focus({ paths: targetPaths(eight) }), item("x", { summary: named(PATHS_MAX, "apps/other/src/a.ts").join(" ") }))).toBe(false);
  });

  test("a one-word target is a module name, matched against path segments", () => {
    expect(targetPaths("billing")).toEqual(["billing"]);
    expect(targetPaths("the checkout database")).toEqual([]);
    expect(targetPaths("src/billing and invoice.ts")).toEqual(["src/billing", "invoice.ts"]);
    const f = focus({ paths: targetPaths("billing") });
    expect(relevant(f, item("Timeouts in services/billing/invoice.ts"))).toBe(true);
    expect(relevant(f, item("billing is slow"))).toBe(false);
    expect(relevant(f, item("services/billingx/a.ts"))).toBe(false);
  });
});

let env: TestEnv;
let wd: World;
const ctx = () => env.ctx;
const huddle = async (title: string) => (await w.postRoot(ctx(), wd.as("ada"), "room", { title, body: "What is happening?" })).id;
const seatRow = async (seat: string) => (await env.sql<{ last_seen_seq: string; blind_done: boolean }[]>`select last_seen_seq, blind_done from swarm_seats where id = ${seat}`)[0]!;
/** The engine posts in a seat's thread carrying a delta. */
const deltas = async (thread: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${thread} and kind = 'post' and body like ${`${DELTA}%`} order by id`).map((m) => m.body);
/** A seat's run waits, a brief wakes it, and its agent takes the next turn: the offer's full prompt and continuation. */
async function nextTurn(r: Run, seat: string, message = "Go on.") {
  await swarm.wait(ctx(), r.actor, r.threadId, { summary: "done" });
  await swarm.brief(ctx(), wd.as("ada"), seat, { message });
  expect(await threadState(wd, r.threadId)).toBe("ready");
  const o = (await w.offer(ctx(), wd.id(r.agent), r.threadId))!;
  const actor = (await authenticate(ctx(), o.claim_token)).actor;
  await w.claim(ctx(), actor, r.threadId);
  return { prompt: o.prompt, continuation: o.continuation?.prompt ?? "", run: { ...r, claimId: o.claim_id, actor: (await authenticate(ctx(), o.claim_token)).actor } };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  wd = await world(env, 6, 30);
});
afterAll(() => env.close());

describe("between-turn board delta", () => {
  test("a worker hunts blind until its first wait; then its next turn carries matching moves by others, once", async () => {
    const h = await huddle("delta");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "Find the leak", seat_channel: "inc", max_running: 20 });
    const peer = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { target: "apps/mue/src/server" } });
    const p = (await take(wd, "agent1", peer.thread_id))!;
    const hunter = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", brief: { target: "apps/mue/src/server/work.ts", keywords: "deadlock" } });
    // A peer's matching item before the hunter's first turn: not in its root, and no delta (it hunts blind).
    const early = await board.addItem(ctx(), p.actor, h, { title: "Leak in apps/mue/src/server/work.ts" });
    const r = (await take(wd, "agent2", hunter.thread_id))!;
    expect(r.prompt).not.toContain(DELTA);
    expect(r.prompt).not.toContain("Leak in apps/mue");
    expect(await deltas(hunter.thread_id!)).toEqual([]);
    expect((await seatRow(hunter.seat_id)).blind_done).toBe(false);

    // While it works: a matching move, a keyword match, an item that does not touch it, and its own item.
    await board.moveItem(ctx(), p.actor, early.id, { status: "investigating" });
    const kw = await board.addItem(ctx(), p.actor, h, { title: "A deadlock under retries" });
    const other = await board.addItem(ctx(), p.actor, h, { title: "CSS drift in apps/mue/src/web/app.css" });
    const mine = await board.addItem(ctx(), r.actor, h, { title: "My own find in work.ts" });

    const t2 = await nextTurn(r, hunter.seat_id);
    expect((await seatRow(hunter.seat_id)).blind_done).toBe(true);
    for (const text of [t2.prompt, t2.continuation]) {
      expect(text).toContain(DELTA);
      expect(text).toContain(`item ${early.id}, now investigating: added by seat ${peer.seat_id}; moved open → investigating by seat ${peer.seat_id}`);
      expect(text).toContain(`item ${kw.id}, now open: added by seat ${peer.seat_id}`);
      expect(text).not.toContain(other.id);
      expect(text).not.toContain(`item ${mine.id}`);
      // The brief's wake is there too, in the same turn.
      expect(text).toContain("Go on.");
    }
    // Member text is quoted under the fence.
    const [d] = await deltas(hunter.thread_id!);
    expect(d).toContain(`${swarm.FENCE}\n> Leak in apps/mue/src/server/work.ts`);

    // Nothing new: the next turn carries no delta (last_seen_seq), and a peer's move on its own item does.
    const t3 = await nextTurn(t2.run, hunter.seat_id, "Again.");
    expect(t3.continuation).not.toContain(DELTA);
    expect(await deltas(hunter.thread_id!)).toHaveLength(1);
    await board.moveItem(ctx(), p.actor, mine.id, { status: "dead_end" });
    const t4 = await nextTurn(t3.run, hunter.seat_id, "Once more.");
    expect(t4.continuation).toContain(`item ${mine.id}, now dead_end: moved open → dead_end by seat ${peer.seat_id}`);
    expect(t4.continuation).not.toContain(`item ${early.id}`);
  });

  test("a board read through its claim ends hunting blind and counts as seen; the lead is never given a delta", async () => {
    const h = await huddle("board read");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const lead = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent3", role: "lead", brief: { target: "src" } });
    const lr = (await take(wd, "agent3", lead.thread_id))!;
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", brief: { target: "src/db" } });
    const r = (await take(wd, "agent4", inv.thread_id))!;
    const seen = await board.addItem(ctx(), wd.as("ada"), h, { title: "src/db/pool.ts leaks" });
    await board.board(ctx(), r.actor, h);
    expect((await seatRow(inv.seat_id)).blind_done).toBe(true);
    const after = await board.addItem(ctx(), wd.as("ada"), h, { title: "src/db/query.ts is slow" });
    const t2 = await nextTurn(r, inv.seat_id);
    expect(t2.continuation).toContain(`item ${after.id}, now open: added by the owner`);
    expect(t2.continuation).not.toContain(`item ${seen.id}`);
    // The owner's read (no claim) changes no seat.
    await board.board(ctx(), wd.as("ada"), h);
    expect(await deltas(lr.threadId)).toEqual([]);
  });

  test("a delta is capped: the most recent items first, and where the rest are", async () => {
    const h = await huddle("cap");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", brief: { target: "lib" } });
    const r = (await take(wd, "agent5", inv.thread_id))!;
    await swarm.wait(ctx(), r.actor, r.threadId, {});
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push((await board.addItem(ctx(), wd.as("ada"), h, { title: `lib/m${i}.ts broke`, summary: "x".repeat(1000) })).id);
    await swarm.brief(ctx(), wd.as("ada"), inv.seat_id, { message: "go" });
    await take(wd, "agent5", inv.thread_id);
    const [d] = await deltas(inv.thread_id!);
    expect(d).toContain(`(8 of 11; the whole board: \`mue board ${h}\`)`);
    expect(ids.filter((id) => d!.includes(`item ${id},`))).toEqual(ids.slice(3));
    expect(d!.indexOf(ids[10]!)).toBeLessThan(d!.indexOf(ids[3]!));
    // Summaries are cut.
    expect(d).not.toContain("x".repeat(400));
  });
});

describe("cold-start slice", () => {
  test("a verifier starts with the matching items already on the board, bounded and fenced; an initial worker with none unless asked", async () => {
    const h = await huddle("slice");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await board.addItem(ctx(), wd.as("ada"), h, { title: `api/routes/r${i}.ts returns 500` })).id);
    const off = await board.addItem(ctx(), wd.as("ada"), h, { title: "web/app.css colours" });
    const ver = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", role: "verifier", brief: { target: "api/routes" } });
    const v = (await take(wd, "agent1", ver.thread_id))!;
    expect(v.prompt).toContain(SLICE);
    expect(v.prompt).toContain(`(10 of 12; the whole board: \`mue board ${h}\`)`);
    expect(v.prompt).not.toContain(off.id);
    expect(v.prompt).toContain(`- item ${ids[11]} (open)\n${swarm.FENCE}\n> api/routes/r11.ts returns 500`);
    expect(v.prompt).not.toContain(`item ${ids[0]} `);
    expect(await seatRow(ver.seat_id)).toEqual({ last_seen_seq: expect.any(String), blind_done: true });

    const blind = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", brief: { target: "api/routes" } });
    expect((await take(wd, "agent2", blind.thread_id))!.prompt).not.toContain(SLICE);
    const late = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent3", brief: { target: "web" }, context_slice: true });
    const lp = (await take(wd, "agent3", late.thread_id))!.prompt;
    expect(lp).toContain(`- item ${off.id} (open)`);
    expect(lp).not.toContain(ids[0]!);
    const plain = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "verifier", brief: { target: "api/routes" }, context_slice: false });
    expect((await take(wd, "agent4", plain.thread_id))!.prompt).not.toContain(SLICE);
    expect((await fails(swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", context_slice: "yes" }))).code).toBe("bad_field");
  });

  test("a fork starts with the other items that touch its item", async () => {
    const h = await huddle("fork slice");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const it = await board.addItem(ctx(), wd.as("ada"), h, { title: "Timeouts in billing/invoice.ts" });
    const near = await board.addItem(ctx(), wd.as("ada"), h, { title: "billing/invoice.ts retries forever" });
    const names = await board.addItem(ctx(), wd.as("ada"), h, { title: `Same root cause as ${it.id}` });
    const far = await board.addItem(ctx(), wd.as("ada"), h, { title: "Login page typo" });
    const fk = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "fix it", agent: "agent6" });
    const f = (await take(wd, "agent6", fk.thread_id))!.prompt;
    expect(f).toContain(SLICE);
    expect(f).toContain(`- item ${near.id} (open)`);
    expect(f).toContain(`- item ${names.id} (open)`);
    expect(f).not.toContain(far.id);
    expect(f).not.toContain(`- item ${it.id} (`);
  });

  test("hostile board text does not stall a slice", async () => {
    const h = await huddle("hostile slice");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    for (const title of [`${"*".repeat(30)}x`, "**a".repeat(12), "big"]) await board.addItem(ctx(), wd.as("ada"), h, { title, summary: "a".repeat(250) });
    await env.sql`update board_items set title = ${Array.from({ length: 25_000 }, (_, i) => `src/m${i}.ts`).join(" ")} where swarm_thread = ${h} and title = 'big'`;
    const t0 = performance.now();
    const ver = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", role: "verifier", brief: { target: "src/**/*.sql" } });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect((await take(wd, "agent2", ver.thread_id))!.prompt).not.toContain(SLICE);
  });

  test("the worst on both sides through the real entry points: a slice (invite, fork) and a delta stay fast", async () => {
    const h = await huddle("hostile both sides");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const brief = { target: hostileTarget(), keywords: hostileKeywords };
    expect(brief.target.length).toBeLessThanOrEqual(BRIEF_MATCH_MAX);
    // A worker with the worst target hunts, then waits: its next turn is given a delta.
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent3", brief });
    const r = (await take(wd, "agent3", inv.thread_id))!;
    // The item to fork: named by bare file names only, so its focus takes its adder's (worst) target too.
    const target = await board.addItem(ctx(), r.actor, h, { title: "x.ts and y.ts", summary: hostileItem(0).summary.replaceAll("/", "") });
    await swarm.wait(ctx(), r.actor, r.threadId, {});
    for (let k = 1; k <= 100; k++) await board.addItem(ctx(), wd.as("ada"), h, hostileItem(k));
    const timed = async <T>(p: () => Promise<T>) => {
      const t0 = performance.now();
      const out = await p();
      return { out, ms: performance.now() - t0 };
    };
    const ver = await timed(() => swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "verifier", brief }));
    expect(ver.ms).toBeLessThan(200);
    const fk = await timed(() => board.fork(ctx(), wd.as("ada"), target.id, { channel: "inc", brief: "fix it", agent: "agent6" }));
    expect(fk.ms).toBeLessThan(200);
    // The delta: 100 changed items, matched at the claim (the offer), in its transaction.
    await swarm.brief(ctx(), wd.as("ada"), inv.seat_id, { message: "go" });
    const offer = await timed(() => w.offer(ctx(), wd.id("agent3"), inv.thread_id));
    expect(offer.out).not.toBeNull();
    expect(offer.ms).toBeLessThan(400);
  });

  test("a brief's target and keywords are short: what the matcher reads is bounded where it is set", async () => {
    const h = await huddle("long target");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const long = `src/${"a".repeat(BRIEF_MATCH_MAX)}`;
    for (const b of [{ target: long }, { keywords: long }]) {
      const e = await fails(swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", brief: b }));
      expect([e.code, e.message]).toEqual(["bad_field", `brief.${Object.keys(b)[0]} is at most ${BRIEF_MATCH_MAX} characters`]);
    }
    const ok = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", brief: { target: "src/db" } });
    expect((await fails(swarm.brief(ctx(), wd.as("ada"), ok.seat_id, { brief: { target: long } }))).code).toBe("bad_field");
  });

  test("a fork or seat in a channel with readers outside the huddle gets no board items, only how many", async () => {
    // The huddle in #vault (agents read it, bob and carol do not); seats and the fork run in #inc, which everyone reads.
    const h = (await w.postRoot(ctx(), wd.as("ada"), "vault", { title: "vault swarm", body: "What is happening?" })).id;
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const it = await board.addItem(ctx(), wd.as("ada"), h, { title: "Secret in vault/keys.ts" });
    const near = await board.addItem(ctx(), wd.as("ada"), h, { title: "vault/keys.ts rotated by hand" });
    const fk = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "fix it", agent: "agent6" });
    const f = (await take(wd, "agent6", fk.thread_id))!.prompt;
    expect(f).toContain(`${SLICE}\n1 relevant board item is not quoted here: this thread's channel has readers who may not read the huddle. Read them with \`mue board ${h}\`.`);
    expect(f).not.toContain(near.id);
    expect(f).not.toContain("rotated by hand");

    // A verifier's slice and its deltas, the same.
    const ver = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", role: "verifier", brief: { target: "vault" } });
    const v = (await take(wd, "agent1", ver.thread_id))!;
    expect(v.prompt).toContain("2 relevant board items are not quoted here");
    expect(v.prompt).not.toContain("rotated by hand");
    await board.moveItem(ctx(), wd.as("ada"), near.id, { status: "investigating" });
    const t2 = await nextTurn(v, ver.seat_id);
    expect(t2.continuation).toContain(`${DELTA}\n1 relevant board item is not quoted here`);
    expect(t2.continuation).not.toContain("rotated by hand");

    // A seat in the huddle's own channel is given the items.
    const own = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent3", role: "verifier", brief: { target: "vault" }, channel: "vault" });
    expect((await take(wd, "agent3", own.thread_id))!.prompt).toContain(`${swarm.FENCE}\n> vault/keys.ts rotated by hand`);
  });
});

describe("who may be given board items: one gate per clause (boardShared, boardReader)", () => {
  // #locked: agent1 reads it (and admins); #vault: agents; #pair: bob and agent2 only. Bob and carol read neither #vault
  // nor #locked.
  beforeAll(async () => {
    const pair = "schema: 1\nid: ch_pair\ntitle: Pair\naccess:\n  grants:\n    read: [member:bob, member:agent2]\n    post: [member:bob, member:agent2]\n";
    const d = await createDraft(ctx(), wd.id("ada"), { "channels/pair/channel.yaml": pair }, "pair channel");
    await mergeDraft(ctx(), { memberId: wd.id("ada"), sessionKind: "cli" }, d.id, d.version, d.diff_hash);
  });
  const shared = async (h: string, ch: string) => tx(env.sql, async (t) => boardShared(t, await active(ctx(), t), (await swarm.swarmRow(t, h, false))!, ch));
  const swarmIn = async (channel: string, title: string) => {
    const h = (await w.postRoot(ctx(), wd.as("ada"), channel, { title, body: "What is happening?" })).id;
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    return h;
  };

  test("(a) another channel whose readers all read the huddle's channel, or not that channel at all: items quoted", async () => {
    // Every reader of #locked (agent1, admins) reads #vault; bob reads neither (that is what lets him be).
    const h = await swarmIn("vault", "gate a");
    expect(await shared(h, "ch_locked")).toBe(true);
    expect(await shared(h, "ch_inc")).toBe(false);
    const it = await board.addItem(ctx(), wd.as("ada"), h, { title: "vault/keys.ts rotated by hand" });
    const ver = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", role: "verifier", brief: { target: "vault" }, channel: "locked" });
    expect((await take(wd, "agent1", ver.thread_id))!.prompt).toContain(`- item ${it.id} (open)\n${swarm.FENCE}\n> vault/keys.ts rotated by hand`);
  });

  // Huddle in #locked, seats' channel #pair: bob and agent2 read #pair, not #locked. Both exemptions are needed at once.
  const pairCase = async (title: string) => {
    const h = await swarmIn("locked", title);
    const seat = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", brief: { target: "src" } });
    // The owner whose own access no longer reaches the huddle's channel (a config change after the start).
    await env.sql`update swarms set owner_id = ${wd.id("bob")} where thread_id = ${h}`;
    return { h, seat };
  };

  test("(b) the swarm's owner may read the board wherever it reads", async () => {
    const { h } = await pairCase("gate b");
    expect(await shared(h, "ch_pair")).toBe(true);
    await env.sql`update swarms set owner_id = ${wd.id("ada")} where thread_id = ${h}`;
    expect(await shared(h, "ch_pair")).toBe(false);
  });

  test("(c) a member holding a seat may read the board; a released seat may not", async () => {
    const { h, seat } = await pairCase("gate c");
    expect(await shared(h, "ch_pair")).toBe(true);
    await env.sql`update swarm_seats set state = 'released' where id = ${seat.seat_id}`;
    expect(await shared(h, "ch_pair")).toBe(false);
  });

  test("boardReader admits no one readable refuses: each member it admits reads the board through one of its sessions", async () => {
    const { h, seat } = await pairCase("pin");
    const r = (await take(wd, "agent2", seat.thread_id))!;
    const snap = await active(ctx());
    const s = (await tx(env.sql, (t) => swarm.swarmRow(t, h, false)))!;
    const seated = new Set((await env.sql<{ member_id: string }[]>`select member_id from swarm_seats where swarm_thread = ${h} and state <> 'released'`).map((x) => x.member_id));
    const runs = new Map([[r.actor.memberId, r.actor]]);
    let admitted = 0;
    for (const m of snap.members.values()) {
      if (m.kind !== "human" && m.kind !== "agent") continue;
      // An agent acts in a swarm only through its runs: its seat's claim.
      const session = runs.get(m.id) ?? { memberId: m.id, sessionKind: "cli" as const };
      const read = await board.board(ctx(), session, h).then(() => true, () => false);
      if (swarm.boardReader(snap, s, seated, m.id)) {
        admitted++;
        expect([m.handle, read]).toEqual([m.handle, true]);
      }
    }
    // The owner (bob), the seat (agent2), and readers of #locked (agent1, admins) at least.
    expect(admitted).toBeGreaterThanOrEqual(3);
    expect(await board.board(ctx(), wd.as("carol"), h).then(() => true, () => false)).toBe(false);
  });
});

describe("the claim hook", () => {
  test("a seat thread claimed without the active snapshot is refused (the turn-boundary delta needs it)", async () => {
    const h = await huddle("no snap");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", brief: { target: "src" } });
    const th = await w.getThread(env.sql, inv.thread_id!);
    await expect(tx(env.sql, (t) => w.swarmHooks.state!(t, th, "claimed"))).rejects.toThrow("without the active snapshot");
    expect(await take(wd, "agent5", inv.thread_id)).not.toBeNull();
  });
});
