// Experiments (ADR 0008): a router channel sends each lineage to one arm (a weighted, sticky hash of the
// lineage). An arm's static exit names `<router>/out`, a compile-time label for `out.to` that closes the
// lineage's segment. The step that routes into the router names only the router; nothing else knows a test
// exists. Segments have two writers (entry and out, both under the assignment row lock); outcomes and the
// report are derived on read.
import { admissionOf, can, hasCapability, isChannelAdmin, type Actor } from "../domain/access.ts";
import { resolveChannelRef, type Channel, type Experiment, type ExperimentArm, type Snapshot } from "../domain/config.ts";
import { newId, sha256 } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound } from "../domain/problem.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { emit } from "./events.ts";

export const BUCKETS = 10_000;
/** Below this many hash-assigned lineages per arm, the report names no difference. */
export const MIN_N = 10;

export type Via = "hash" | "pin" | "paused" | "concluded";

export interface AssignmentRow {
  channel_id: string;
  lineage_id: string;
  arm: string;
  via: Via;
  bucket: number;
  /** Each arm's share of the weights when the lineage was assigned (SRM tests against these). */
  shares: Record<string, number>;
  created_at: Date;
}

export interface SegmentRow {
  id: string;
  /** Order within the lineage: taken under the assignment lock, so it follows lock order, unlike `opened_at`. */
  seq: string;
  channel_id: string;
  lineage_id: string;
  arm: string;
  entry_thread_ids: string[];
  opened_at: Date;
  /** The member whose exit closed the segment (its closing successor is that thread's child in `out.to`). */
  out_thread_id: string | null;
  closed_at: Date | null;
}

/** The lineage's bucket in this experiment: deterministic, 0..9999. */
export function bucketOf(channelId: string, salt: string, lineageId: string): number {
  return Number.parseInt(sha256(`${channelId}\u0000${salt}\u0000${lineageId}`).slice(0, 12), 16) % BUCKETS;
}

/** The arm a bucket falls in, on the cumulative weights. */
export function armFor(exp: Pick<Experiment, "arms">, bucket: number): string {
  const total = exp.arms.reduce((s, a) => s + a.weight, 0);
  const point = (bucket / BUCKETS) * total;
  let acc = 0;
  for (const a of exp.arms) {
    acc += a.weight;
    if (point < acc) return a.id;
  }
  return exp.arms[exp.arms.length - 1]!.id;
}

/** Each arm's share of the weights now. */
function sharesOf(exp: Pick<Experiment, "arms">): Record<string, number> {
  const total = exp.arms.reduce((s, a) => s + a.weight, 0);
  return Object.fromEntries(exp.arms.map((a) => [a.id, a.weight / total]));
}

/** Where a new lineage goes, and how: the hash while running, else the first arm (paused) or the winner. */
function assign(router: Channel, lineageId: string): { arm: string; bucket: number; via: Via; shares: Record<string, number> } {
  const exp = router.experiment!;
  const bucket = bucketOf(router.id, exp.salt, lineageId);
  const shares = sharesOf(exp);
  if (exp.status === "paused") return { arm: exp.arms[0]!.id, bucket, via: "paused", shares };
  if (exp.status === "concluded") return { arm: exp.winner!, bucket, via: "concluded", shares };
  return { arm: armFor(exp, bucket), bucket, via: "hash", shares };
}

/**
 * Authority for a caller-chosen router target (a hand post, a `fields.*` successor): post on the router and on
 * every arm's entry. It never depends on the arm the lineage would get, so it neither leaks the arm nor lets a
 * poster re-roll lineages until one lands where they may post.
 */
export function mayPost(snap: Snapshot, actor: Actor, ch: Channel): boolean {
  if (!can(snap, actor, "post", ch)) return false;
  return (ch.experiment?.arms ?? []).every((a) => {
    const entry = snap.channels.get(a.channelId);
    return !!entry && can(snap, actor, "post", entry);
  });
}

/** The lineage's assignment in a router, inserted once (the loser of a race takes the winner's arm) and locked:
 *  that row lock serialises every segment write for the experiment and lineage. */
async function lockAssignment(t: Tx, router: Channel, lineageId: string): Promise<AssignmentRow> {
  const a = assign(router, lineageId);
  await t`insert into experiment_assignments (channel_id, lineage_id, arm, via, bucket, shares)
          values (${router.id}, ${lineageId}, ${a.arm}, ${a.via}, ${a.bucket}, ${t.json(a.shares)})
          on conflict (channel_id, lineage_id) do nothing`;
  const [row] = await t<AssignmentRow[]>`select * from experiment_assignments where channel_id = ${router.id} and lineage_id = ${lineageId} for update`;
  return row!;
}

/**
 * Resolve a creation target before any other check on it (I2). An ordinary channel is returned as it is. A
 * router assigns the lineage (or keeps its stored arm), records the entry and returns the arm's entry channel:
 * the thread `threadId` (pre-minted) is created there. An arm no longer configured is refused, never rewritten.
 */
export async function resolveTarget(t: Tx, snap: Snapshot, ch: Channel, lineageId: string, threadId: string): Promise<Channel> {
  const exp = ch.experiment;
  if (!exp) return ch;
  const row = await lockAssignment(t, ch, lineageId);
  const arm = exp.arms.find((a) => a.id === row.arm);
  const entry = arm ? snap.channels.get(arm.channelId) : undefined;
  if (!arm || !entry) throw conflict("arm_retired", `this lineage's arm '${row.arm}' of ${ch.path} is no longer configured`, { hint: "Put the arm back, or route the work somewhere else." });
  // Entry: join the open segment (consecutive entries with no out between them), or open one.
  const joined = await t`update experiment_segments set entry_thread_ids = array_append(entry_thread_ids, ${threadId}), opened_at = least(opened_at, now())
                         where channel_id = ${ch.id} and lineage_id = ${lineageId} and closed_at is null returning 1`;
  if (!joined.length) {
    await t`insert into experiment_segments (id, channel_id, lineage_id, arm, entry_thread_ids)
            values (${newId("sg")}, ${ch.id}, ${lineageId}, ${arm.id}, ${[threadId]})`;
  }
  // Experiment events carry the thread's own channel (the router is in the payload): the sync feed shows a thread
  // id only to a reader of that channel (ADR 0008 I6), never to a reader of the router alone.
  await emit(t, { kind: "experiment.entered", thread_id: threadId, lineage_id: lineageId, channel_id: entry.id, payload: { router: ch.id, arm: arm.id } });
  return entry;
}

type Node = { id: string; parent_id: string | null; channel_id: string; lineage_id: string };

/**
 * Membership (I5): walk the `parent_id` chain up from a thread to the nearest entry thread of any segment of this
 * experiment and lineage. The thread is a member of that entry's segment when every thread on the way (itself and
 * the entry included) has the lineage and is in the arm channel set. Creation times never decide it.
 */
export function segmentOf(start: string, byId: ReadonlyMap<string, Node>, lineageId: string, armSet: ReadonlySet<string>, entryOf: ReadonlyMap<string, string>, memo = new Map<string, string | null>()): string | null {
  const walked: string[] = [];
  let found: string | null = null;
  for (let cur: string | null = start; cur;) {
    if (memo.has(cur)) {
      found = memo.get(cur)!;
      break;
    }
    const x = byId.get(cur);
    if (!x || x.lineage_id !== lineageId || !armSet.has(x.channel_id)) break;
    walked.push(cur);
    const seg = entryOf.get(cur);
    if (seg) {
      found = seg;
      break;
    }
    cur = x.parent_id;
  }
  for (const w of walked) memo.set(w, found);
  return found;
}

/**
 * Out (I5): an exit of `source` created a successor tagged `closes: <router>`. Under the assignment row lock,
 * close the lineage's open segment only if the source is a member of it. A source in a closed segment, in no
 * segment, or in a lineage that never entered changes nothing. Called at most once per exit and router.
 */
export async function closeSegment(t: Tx, snap: Snapshot, routerId: string, source: Node): Promise<boolean> {
  const router = snap.channels.get(routerId);
  const exp = router?.experiment;
  if (!router || !exp) return false;
  const [row] = await t<AssignmentRow[]>`select * from experiment_assignments where channel_id = ${routerId} and lineage_id = ${source.lineage_id} for update`;
  if (!row) return false;
  const segments = await t<SegmentRow[]>`select * from experiment_segments where channel_id = ${routerId} and lineage_id = ${source.lineage_id}`;
  const open = segments.find((s) => !s.closed_at);
  const arm = exp.arms.find((a) => a.id === row.arm);
  if (!open || !arm) return false;
  const chain = await t<Node[]>`
    with recursive up(id, parent_id, channel_id, lineage_id, depth) as (
      select id, parent_id, channel_id, lineage_id, 0 from threads where id = ${source.id}
      union all
      select p.id, p.parent_id, p.channel_id, p.lineage_id, up.depth + 1 from threads p join up on p.id = up.parent_id
      where up.lineage_id = ${source.lineage_id} and up.depth < 10000)
    select id, parent_id, channel_id, lineage_id from up`;
  const entryOf = new Map(segments.flatMap((s) => s.entry_thread_ids.map((id) => [id, s.id] as const)));
  if (segmentOf(source.id, new Map(chain.map((x) => [x.id, x])), source.lineage_id, new Set(arm.channels), entryOf) !== open.id) return false;
  await t`update experiment_segments set out_thread_id = ${source.id}, closed_at = now() where id = ${open.id} and closed_at is null`;
  await emit(t, { kind: "experiment.out", thread_id: source.id, lineage_id: source.lineage_id, channel_id: source.channel_id, payload: { router: routerId, arm: arm.id, segment: open.id } });
  return true;
}

// ---- pin ---------------------------------------------------------------------------------------

/** Who may pin a lineage's arm in router `r` (pinArm's rule): a reader of it who is its channel admin or an operator. */
export const mayPin = (snap: Snapshot, actor: Actor, r: Channel): boolean =>
  !actor.untrusted && can(snap, actor, "read", r) && (isChannelAdmin(snap, actor, r) || hasCapability(snap, actor, "operator"));

/**
 * Force a lineage's arm before it enters (`mue experiment pin`): a `via=pin` assignment, only if the lineage has
 * none (I4). Channel admins of the router and operators. Authority comes before any lookup, so a refusal reveals
 * no private experiment or lineage.
 */
export async function pinArm(ctx: Ctx, actor: Actor, input: { thread: string; arm: string; experiment?: string }) {
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const refused = () => forbidden("pinning an arm needs a channel admin of the experiment or an operator");
    if (actor.untrusted) throw refused();
    const pinnable = [...snap.channels.values()].filter((c) => c.experiment && mayPin(snap, actor, c));
    if (!pinnable.length && !hasCapability(snap, actor, "operator")) throw refused();
    const [th] = await t<{ id: string; lineage_id: string; channel_id: string }[]>`select id, lineage_id, channel_id from threads where id = ${input.thread}`;
    const thCh = th ? snap.channels.get(th.channel_id) : undefined;
    if (!th || !thCh || !can(snap, actor, "read", thCh)) throw notFound("thread");
    let router: Channel;
    if (input.experiment) {
      const id = resolveChannelRef(snap, "", input.experiment.replace(/^\/+|\/+$/g, ""));
      const ch = id ? snap.channels.get(id) : undefined;
      if (!ch?.experiment || !can(snap, actor, "read", ch)) throw notFound("experiment");
      if (!mayPin(snap, actor, ch)) throw refused();
      router = ch;
    } else if (pinnable.length === 1) router = pinnable[0]!;
    else if (!pinnable.length) throw notFound("experiment");
    else throw invalid("which_experiment", "name the experiment", { try: `--experiment <channel> (one of: ${pinnable.map((r) => r.path).join(", ")})` });
    const exp = router.experiment!;
    const arm = exp.arms.find((a) => a.id === input.arm);
    if (!arm) throw invalid("unknown_arm", `${router.path} has no arm '${input.arm}' (arms: ${exp.arms.map((a) => a.id).join(", ")})`);
    const ins = await t`insert into experiment_assignments (channel_id, lineage_id, arm, via, bucket, shares)
                        values (${router.id}, ${th.lineage_id}, ${arm.id}, 'pin', ${bucketOf(router.id, exp.salt, th.lineage_id)}, ${t.json(sharesOf(exp))})
                        on conflict (channel_id, lineage_id) do nothing returning 1`;
    if (!ins.length) throw conflict("already_assigned", `this lineage already has an arm in ${router.path}: pin before it enters`);
    await emit(t, { kind: "experiment.pinned", thread_id: th.id, lineage_id: th.lineage_id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { router: router.id, arm: arm.id } });
    return { experiment: router.path, lineage: th.lineage_id, arm: arm.id };
  });
}

// ---- report ------------------------------------------------------------------------------------

export const METRICS = [
  { key: "lead_s", label: "Lead time", unit: "s" },
  { key: "pickup_s", label: "Pick-up wait", unit: "s" },
  { key: "claimed_s", label: "Claimed time", unit: "s" },
  { key: "run_s", label: "Agent run time", unit: "s" },
  { key: "waiting_s", label: "Waiting on a person", unit: "s" },
  { key: "threads", label: "Threads", unit: "count" },
  { key: "claims", label: "Claims", unit: "count" },
  { key: "loops", label: "Loops", unit: "count" },
  { key: "lost", label: "Lost or retried claims", unit: "count" },
  { key: "questions", label: "Questions asked", unit: "count" },
  { key: "human_posts", label: "Human posts and replies", unit: "count" },
  { key: "human_claims", label: "Human claims", unit: "count" },
] as const;
export type MetricKey = (typeof METRICS)[number]["key"];
export type Stats = Record<MetricKey, number>;
export type Outcome = "out" | "open" | "escaped" | "failed" | "cancelled" | "ended";

const LOST = ["lost", "run_failed", "run_ended_without_exit", "limit_exhausted", "auth_failed", "host_terminating", "prepare_interrupted", "wrapper_restarted"];
const TERMINAL = ["settled", "failed", "cancelled", "migrated"];

export interface Summary { median: number; p90: number; mean: number }

export function summarize(xs: number[]): Summary | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => {
    const i = (s.length - 1) * p;
    const lo = Math.floor(i);
    return s[lo]! + (s[Math.min(lo + 1, s.length - 1)]! - s[lo]!) * (i - lo);
  };
  return { median: q(0.5), p90: q(0.9), mean: s.reduce((a, b) => a + b, 0) / s.length };
}

/** Standard normal CDF (Abramowitz and Stegun 7.1.26, error below 1.5e-7). */
function phi(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** Two-sided Mann-Whitney U test (normal approximation with tie and continuity corrections). */
export function mannWhitney(x: number[], y: number[]): { u: number; p: number } | null {
  const n1 = x.length, n2 = y.length;
  if (!n1 || !n2) return null;
  const all = [...x.map((v) => ({ v, g: 0 })), ...y.map((v) => ({ v, g: 1 }))].sort((a, b) => a.v - b.v);
  const n = all.length;
  let r1 = 0, ties = 0;
  for (let i = 0; i < n;) {
    let j = i;
    while (j + 1 < n && all[j + 1]!.v === all[i]!.v) j++;
    const rank = (i + j + 2) / 2;
    for (let k = i; k <= j; k++) if (all[k]!.g === 0) r1 += rank;
    const tc = j - i + 1;
    ties += tc ** 3 - tc;
    i = j + 1;
  }
  const u = r1 - (n1 * (n1 + 1)) / 2;
  const mu = (n1 * n2) / 2;
  const sigma = Math.sqrt(((n1 * n2) / 12) * (n + 1 - ties / (n * (n - 1) || 1)));
  if (!sigma) return { u, p: 1 };
  const z = (Math.abs(u - mu) - 0.5) / sigma;
  return { u, p: Math.min(1, 2 * (1 - phi(Math.max(0, z)))) };
}

function lnGamma(z: number): number {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = z, x = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (const c of g) ser += c / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

/** Regularized upper incomplete gamma Q(a, x) (Numerical Recipes gammq). */
function gammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  const gln = lnGamma(a);
  if (x < a + 1) {
    let ap = a, sum = 1 / a, del = sum;
    for (let i = 0; i < 500; i++) {
      del *= x / ++ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * 1e-14) break;
    }
    return 1 - sum * Math.exp(-x + a * Math.log(x) - gln);
  }
  let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c;
    if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return Math.exp(-x + a * Math.log(x) - gln) * h;
}

/**
 * Sample-ratio mismatch: chi-square goodness of fit of the observed split against the expected counts. An arm
 * with no expected count (added after every compared lineage was assigned) is left out.
 */
export function srm(observed: number[], expectedWeights: number[]): { chi2: number; p: number; warn: boolean; expected: number[] } {
  const n = observed.reduce((a, b) => a + b, 0);
  const w = expectedWeights.reduce((a, b) => a + b, 0);
  const expected = expectedWeights.map((x) => (w ? (n * x) / w : 0));
  const tested = expected.flatMap((e, i) => (e > 0 ? [i] : []));
  if (!n || tested.length < 2) return { chi2: 0, p: 1, warn: false, expected };
  const chi2 = tested.reduce((s, i) => s + (observed[i]! - expected[i]!) ** 2 / expected[i]!, 0);
  const p = gammaQ((tested.length - 1) / 2, chi2 / 2);
  return { chi2, p, warn: p < 0.01, expected };
}

/** Seconds spent in each state by one thread, clipped to [from, to]. */
function stateTimes(events: { to_state: string | null; created_at: Date }[], from: number, to: number): Record<string, number> {
  const out: Record<string, number> = {};
  events.forEach((e, i) => {
    if (!e.to_state) return;
    const a = Math.max(e.created_at.getTime(), from);
    const b = Math.min(events[i + 1]?.created_at.getTime() ?? to, to);
    if (b > a) out[e.to_state] = (out[e.to_state] ?? 0) + (b - a) / 1000;
  });
  return out;
}

const routerFor = (snap: Snapshot, ref: string) => {
  const id = resolveChannelRef(snap, "", ref.replace(/^\/+|\/+$/g, ""));
  const ch = id ? snap.channels.get(id) : undefined;
  return ch?.experiment ? ch : undefined;
};

/** Every channel of every arm is readable: with read on the router, what reading any experiment state needs (I6). */
export function readsArms(snap: Snapshot, actor: Actor, router: Channel): boolean {
  return router.experiment!.arms.every((a) => a.channels.every((c) => {
    const ch = snap.channels.get(c);
    return !!ch && can(snap, actor, "read", ch);
  }));
}

/** I6: read on the router (else it is not found) and on every channel of every arm (else 403). */
function authorise(snap: Snapshot, actor: Actor, ref: string): Channel {
  const router = routerFor(snap, ref);
  if (!router || !can(snap, actor, "read", router)) throw notFound("experiment");
  if (!readsArms(snap, actor, router)) throw forbidden("reading this experiment needs read on every channel of every arm");
  return router;
}

type ThreadData = Node & { title: string; state: string; system_grant: unknown; created_at: Date };

/**
 * The one source of experiment state for a reader (ADR 0008 I6): the router's lineages (or one lineage), derived
 * only from rows the reader can read now. Every surface that shows experiment state (the report, the thread page)
 * goes through it, after `authorise` or the same check. Everything is derived on read.
 */
async function readableLineages(ctx: Ctx, snap: Snapshot, actor: Actor, router: Channel, only?: string, since?: Date) {
  const exp = router.experiment!;
  const sql = ctx.sql;
  const now = new Date();
  const readable = (chId: string) => {
    const ch = snap.channels.get(chId);
    return !!ch && can(snap, actor, "read", ch);
  };
  const path = (chId: string) => snap.channels.get(chId)?.path ?? "(retired)";
  // `since` narrows to the lineages assigned or closing a segment after it (the flow's window). A lineage's state
  // depends only on its own rows, so the narrowing changes nothing for the lineages kept.
  const one = only !== undefined ? sql`and lineage_id = ${only}`
    : since ? sql`and lineage_id in (select lineage_id from experiment_assignments where channel_id = ${router.id} and created_at > ${since}
        union select lineage_id from experiment_segments where channel_id = ${router.id} and closed_at > ${since})`
    : sql``;
  const assignments = await sql<AssignmentRow[]>`select * from experiment_assignments where channel_id = ${router.id} ${one} order by created_at`;
  const segments = await sql<SegmentRow[]>`select * from experiment_segments where channel_id = ${router.id} ${one} order by seq`;
  const lineageIds = [...new Set(assignments.map((a) => a.lineage_id))];
  // I6 (ADR 0008), applied once: only thread rows in channels the reader can read now exist for the report.
  // Members, children, outcomes, titles, entry and out threads, lead time and pending all derive from this view.
  const threads = (await sql<ThreadData[]>`
    select id, parent_id, channel_id, lineage_id, title, state, system_grant, created_at from threads where lineage_id = any(${lineageIds})`)
    .filter((x) => readable(x.channel_id));
  const byId = new Map(threads.map((x) => [x.id, x]));
  const children = new Map<string, ThreadData[]>();
  const ofLineage = new Map<string, ThreadData[]>();
  for (const x of threads) {
    if (x.parent_id) children.set(x.parent_id, [...(children.get(x.parent_id) ?? []), x]);
    ofLineage.set(x.lineage_id, [...(ofLineage.get(x.lineage_id) ?? []), x]);
  }
  const assignmentOf = new Map(assignments.map((a) => [a.lineage_id, a]));
  const segsBy = new Map<string, SegmentRow[]>();
  for (const s of segments) segsBy.set(s.lineage_id, [...(segsBy.get(s.lineage_id) ?? []), s]);

  // Members of each segment, by nearest entry within the arm channel set (current revision), over readable rows.
  const members = new Map<string, ThreadData[]>();
  for (const [lineage, segs] of segsBy) {
    const arm = exp.arms.find((a) => a.id === assignmentOf.get(lineage)?.arm);
    if (!arm) continue;
    const armSet = new Set(arm.channels);
    const entryOf = new Map(segs.flatMap((s) => s.entry_thread_ids.map((id) => [id, s.id] as const)));
    const memo = new Map<string, string | null>();
    for (const x of ofLineage.get(lineage) ?? []) {
      const seg = segmentOf(x.id, byId, lineage, armSet, entryOf, memo);
      if (seg) members.set(seg, [...(members.get(seg) ?? []), x]);
    }
  }
  const ids = [...members.values()].flat().map((x) => x.id);
  const [events, claims, questions, posts] = await Promise.all([
    sql<{ thread_id: string; to_state: string | null; created_at: Date }[]>`
      select thread_id, to_state, created_at from events where thread_id = any(${ids}) and kind in ('thread.created','thread.state') order by id`,
    sql<{ id: string; thread_id: string; channel_id: string; kind: string; created_at: Date; started_at: Date | null; end_reason: string | null; duration_s: number | null; has_summary: boolean }[]>`
      select c.id, c.thread_id, c.channel_id, c.kind, c.created_at, c.started_at, c.end_reason, s.duration_s, s.claim_id is not null has_summary
      from claims c left join session_summaries s on s.claim_id = c.id where c.thread_id = any(${ids}) order by c.created_at`,
    sql<{ thread_id: string; created_at: Date; answered_at: Date | null }[]>`
      select thread_id, created_at, answered_at from questions where thread_id = any(${ids}) and blocking and to_kind <> 'system'`,
    sql<{ thread_id: string; author_id: string | null; kind: string; created_at: Date }[]>`
      select thread_id, author_id, kind, created_at from messages where thread_id = any(${ids}) and author_kind = 'member' and kind in ('post','root')`,
  ]);
  const by = <T extends { thread_id: string }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) m.set(x.thread_id, [...(m.get(x.thread_id) ?? []), x]);
    return m;
  };
  const evBy = by(events), clBy = by(claims), qBy = by(questions), pBy = by(posts);
  const human = (id: string | null) => !!id && snap.members.get(id)?.kind === "human";

  const zero = (): Stats => ({ lead_s: 0, pickup_s: 0, claimed_s: 0, run_s: 0, waiting_s: 0, threads: 0, claims: 0, loops: 0, lost: 0, questions: 0, human_posts: 0, human_claims: 0 });
  /** One segment's line, or null when it has no (readable) member: such a segment contributes nothing (I6). */
  const segmentLine = (s: SegmentRow, armSet: ReadonlySet<string>) => {
    const mine = members.get(s.id) ?? [];
    if (!mine.length) return null;
    const isMember = new Set(mine.map((x) => x.id));
    // I6: the segment's times come from readable rows only. It is closed for this reader only when the member
    // whose exit closed it is readable; otherwise it reads as open or ended, ending at its members' last
    // readable activity, with no lead time. It opens no earlier than its earliest readable entry.
    const closedAt = s.closed_at && s.out_thread_id && byId.has(s.out_thread_id) ? s.closed_at : null;
    const hiddenClose = !!s.closed_at && !closedAt;
    const readableEntries = s.entry_thread_ids.flatMap((id) => byId.get(id)?.created_at.getTime() ?? []);
    const openedAt = new Date(Math.max(s.opened_at.getTime(), Math.min(...readableEntries)));
    const lastActivity = () => mine.some((x) => !TERMINAL.includes(x.state)) ? now.getTime()
      : Math.max(...mine.flatMap((x) => [x.created_at, ...(evBy.get(x.id) ?? []).map((e) => e.created_at)]).map((d) => d.getTime()));
    const from = openedAt.getTime(), to = closedAt ? closedAt.getTime() : hiddenClose ? lastActivity() : now.getTime();
    const inWindow = (d: Date) => d.getTime() >= from && d.getTime() <= to;
    // A closed segment counts the members created inside its window; a later rework of a member stays causal
    // (it cannot close anything: the segment is closed) but is not counted.
    const counted = closedAt ? mine.filter((x) => inWindow(x.created_at)) : mine;
    const st: Omit<Stats, "lead_s"> & { lead_s?: number } = zero();
    if (hiddenClose) delete st.lead_s;
    else st.lead_s = (to - from) / 1000;
    st.threads = counted.length;
    st.loops = counted.length - new Set(counted.map((x) => x.channel_id)).size;
    const runs: { claim: string; thread: string; channel: string; kind: string; duration_s: number | null; transcript: boolean }[] = [];
    for (const x of counted) {
      const times = stateTimes(evBy.get(x.id) ?? [], from, to);
      st.pickup_s += times["ready"] ?? 0;
      st.claimed_s += times["claimed"] ?? 0;
      // Claims made inside the window count, with their run's summary even when it arrives later.
      for (const c of (clBy.get(x.id) ?? []).filter((c) => inWindow(c.created_at) && readable(c.channel_id))) {
        if (c.started_at) st.claims++;
        if (c.kind === "human") st.human_claims++;
        if (c.end_reason && LOST.includes(c.end_reason)) st.lost++;
        st.run_s += c.duration_s ?? 0;
        if (c.started_at && c.kind !== "human") runs.push({ claim: c.id, thread: x.id, channel: path(x.channel_id), kind: c.kind, duration_s: c.duration_s, transcript: c.has_summary });
      }
      for (const q of (qBy.get(x.id) ?? []).filter((q) => inWindow(q.created_at))) {
        st.questions++;
        st.waiting_s += Math.max(0, (Math.min(q.answered_at?.getTime() ?? to, to) - q.created_at.getTime()) / 1000);
      }
      // A root counts only for an entry thread posted by hand (no parent), never for a generated successor.
      const rootCounts = s.entry_thread_ids.includes(x.id) && !x.parent_id;
      st.human_posts += (pBy.get(x.id) ?? []).filter((m) => human(m.author_id) && inWindow(m.created_at) && (m.kind === "post" || rootCounts)).length;
    }
    // Outcome, first match wins; only an out mark is final.
    const kids = (x: ThreadData) => (children.get(x.id) ?? []).filter((c) => c.lineage_id === x.lineage_id);
    let outcome: Outcome;
    if (closedAt) outcome = "out";
    else if (mine.some((x) => !TERMINAL.includes(x.state))) outcome = "open";
    else if (mine.some((x) => kids(x).some((c) => !c.system_grant && !armSet.has(c.channel_id)))) outcome = "escaped";
    else {
      const leaves = mine.filter((x) => !kids(x).some((c) => isMember.has(c.id)));
      outcome = leaves.some((x) => x.state === "failed") ? "failed" : leaves.some((x) => x.state === "cancelled") ? "cancelled" : "ended";
    }
    return {
      id: s.id, opened_at: openedAt, closed_at: closedAt, out_thread: closedAt ? s.out_thread_id : null, outcome, stats: st,
      entry_threads: s.entry_thread_ids.filter((id) => isMember.has(id)),
      threads: counted.map((x) => ({ id: x.id, channel: path(x.channel_id), state: x.state })), runs,
    };
  };

  // The unit of analysis is the lineage: its metrics sum over its segments, its outcome is its last one's.
  const list = [...segsBy].flatMap(([lineage, segs]) => {
    const a = assignmentOf.get(lineage);
    const arm = exp.arms.find((x) => x.id === a?.arm);
    if (!a || !arm) return [];
    // A lineage with no segment left (none has a readable member) is not in the report at all.
    const lines = segs.flatMap((s) => segmentLine(s, new Set(arm.channels)) ?? []);
    if (!lines.length) return [];
    const stats = zero();
    for (const l of lines) for (const k of Object.keys(stats) as MetricKey[]) stats[k] += l.stats[k] ?? 0;
    const last = lines[lines.length - 1]!;
    const entered = lines.find((l) => l.entry_threads.length)?.entry_threads[0] ?? null;
    return [{
      lineage, arm: a.arm, via: a.via, title: (entered && byId.get(entered)?.title) ?? lineage,
      entered_thread: entered,
      // Closed only when every segment is closed for this reader: a segment whose close is hidden adds no lead
      // time, so a later readable close must not put a partial sum into the comparison.
      outcome: last.outcome, closed: lines.every((l) => l.closed_at), stats, segments: lines,
    }];
  });
  // Pinned lineages that have not entered yet, when the reader can read one of their threads now.
  const pending = assignments.filter((a) => !segsBy.has(a.lineage_id) && ofLineage.has(a.lineage_id));
  return { assignments, list, pending };
}

/** The comparison for one router (`mue experiment`, the experiment page). */
export async function experimentReport(ctx: Ctx, actor: Actor, ref: string) {
  const snap = await active(ctx);
  const router = authorise(snap, actor, ref);
  const exp = router.experiment!;
  const path = (chId: string) => snap.channels.get(chId)?.path ?? "(retired)";
  const { assignments, list, pending } = await readableLineages(ctx, snap, actor, router);

  // Compared: lineages the hash assigned. Pinned, paused and concluded ones are listed, not compared. Lead time
  // compares only lineages whose segments are all closed; open ones are listed and counted.
  const compared = (arm: string) => list.filter((l) => l.arm === arm && l.via === "hash");
  const sample = (arm: string, key: MetricKey) => compared(arm).filter((l) => key !== "lead_s" || l.closed).map((l) => l.stats[key]);
  const counts = exp.arms.map((a) => compared(a.id).length);
  const enough = counts.every((n) => n >= MIN_N);
  // Each metric is gated on its own samples: lead time has fewer (closed lineages only) than the lineage count.
  const enoughFor = (key: MetricKey) => exp.arms.every((a) => sample(a.id, key).length >= MIN_N);
  const OUTCOMES: Outcome[] = ["out", "open", "escaped", "failed", "cancelled", "ended"];
  const arms = exp.arms.map((a) => {
    const all = list.filter((l) => l.arm === a.id);
    return {
      id: a.id, channel: { id: a.channelId, path: path(a.channelId) }, weight: a.weight, channels: a.channels.map(path),
      n: compared(a.id).length, n_all: all.length,
      outcomes: Object.fromEntries(OUTCOMES.map((o) => [o, all.filter((l) => l.outcome === o).length])) as Record<Outcome, number>,
      stats: Object.fromEntries(METRICS.map((m) => [m.key, summarize(sample(a.id, m.key))])) as Record<MetricKey, Summary | null>,
    };
  });
  const control = arms[0]!;
  const comparisons = arms.slice(1).flatMap((a) => METRICS.map((m) => {
    const t = mannWhitney(sample(a.id, m.key), sample(control.id, m.key));
    const ma = a.stats[m.key]?.median, mc = control.stats[m.key]?.median;
    // Lower is better on every metric; only named with enough samples of that metric per arm and p < 0.05.
    const lower = t && enoughFor(m.key) && t.p < 0.05 && ma !== undefined && mc !== undefined && ma !== mc ? (ma < mc ? a.id : control.id) : null;
    return { arm: a.id, vs: control.id, metric: m.key, u: t?.u ?? null, p: t?.p ?? null, lower };
  }));
  // SRM counts hash assignments against the shares stored with each, so a reweight never shifts old lineages.
  const hashed = assignments.filter((r) => r.via === "hash" && exp.arms.some((a) => a.id === r.arm));
  const observed = exp.arms.map((a) => hashed.filter((r) => r.arm === a.id).length);
  const ratio = srm(observed, exp.arms.map((a) => hashed.reduce((s, r) => s + (r.shares[a.id] ?? 0), 0)));
  return {
    channel: { id: router.id, path: router.path, title: router.title },
    status: exp.status, winner: exp.winner, salt: exp.salt, unit: "lineage" as const,
    to: { id: exp.toId, path: path(exp.toId) },
    metrics: METRICS, min_n: MIN_N, enough, tokens: "n/a",
    arms, comparisons,
    srm: { observed: Object.fromEntries(exp.arms.map((a, i) => [a.id, observed[i]!])), expected: Object.fromEntries(exp.arms.map((a, i) => [a.id, ratio.expected[i]!])), chi2: ratio.chi2, p: ratio.p, warn: ratio.warn },
    pending: pending.map((a) => ({ lineage: a.lineage_id, arm: a.arm, via: a.via })),
    lineages: list,
    // Whether the viewer may pin a thread's arm here (experiments.pin), by pinArm's own rule; the web only renders it.
    can: { pin: mayPin(snap, actor, router) },
  };
}

/**
 * The flow canvas's live counts for one router (ADR 0008 I6), from the same reader-filtered lineages as the report:
 * per arm, the lineages assigned in the last `days` that the report lists or holds pending for this reader; and the
 * segments closed in that window that are closed for this reader (the member whose exit closed them is readable).
 * The caller checks read on the router and `readsArms` first, as for the report.
 */
export async function flowCounts(ctx: Ctx, snap: Snapshot, actor: Actor, router: Channel, days = 30) {
  const since = new Date(Date.now() - days * 86_400_000);
  const { assignments, list, pending } = await readableLineages(ctx, snap, actor, router, undefined, since);
  const recent = new Set(assignments.filter((a) => a.created_at > since).map((a) => a.lineage_id));
  const arms: Record<string, number> = {};
  for (const x of [...list.map((l) => ({ lineage: l.lineage, arm: l.arm })), ...pending.map((p) => ({ lineage: p.lineage_id, arm: p.arm }))]) {
    if (recent.has(x.lineage)) arms[x.arm] = (arms[x.arm] ?? 0) + 1;
  }
  const out = list.flatMap((l) => l.segments).filter((s) => s.closed_at && s.closed_at > since).length;
  return { arms, out };
}

/** `mue runs --arm <channel>:<arm>`: the arm's lineages and channel set, for the runs filter (same access as the report). */
export async function armFilter(ctx: Ctx, snap: Snapshot, actor: Actor, spec: string): Promise<{ lineages: string[]; channels: string[] }> {
  const i = spec.lastIndexOf(":");
  if (i < 1) throw invalid("bad_arm", "--arm takes <experiment channel>:<arm>");
  const router = authorise(snap, actor, spec.slice(0, i));
  const arm: ExperimentArm | undefined = router.experiment!.arms.find((a) => a.id === spec.slice(i + 1));
  if (!arm) throw invalid("unknown_arm", `${router.path} has no arm '${spec.slice(i + 1)}'`);
  const rows = await ctx.sql<{ lineage_id: string }[]>`select lineage_id from experiment_assignments where channel_id = ${router.id} and arm = ${arm.id}`;
  return { lineages: rows.map((r) => r.lineage_id), channels: arm.channels };
}

/**
 * The experiments a lineage is in, for the thread page. A router is listed only to a reader of its report, and its
 * state comes from the same reader-filtered lineage as the report (I6): the outcome they would see there, or "not
 * entered" for a pinned lineage. A lineage the report leaves out (no readable member) is not listed.
 */
export async function lineageExperiments(ctx: Ctx, snap: Snapshot, actor: Actor, lineageId: string) {
  const rows = await ctx.sql<{ channel_id: string }[]>`select channel_id from experiment_assignments where lineage_id = ${lineageId} order by created_at`;
  const out: { channel: string; arm: string; via: Via; outcome: Outcome | "not entered" }[] = [];
  for (const r of rows) {
    const router = snap.channels.get(r.channel_id);
    if (!router?.experiment || !can(snap, actor, "read", router) || !readsArms(snap, actor, router)) continue;
    const { list, pending } = await readableLineages(ctx, snap, actor, router, lineageId);
    const line = list[0];
    if (line) out.push({ channel: router.path, arm: line.arm, via: line.via, outcome: line.outcome });
    else if (pending[0]) out.push({ channel: router.path, arm: pending[0].arm, via: pending[0].via, outcome: "not entered" });
  }
  return out;
}
