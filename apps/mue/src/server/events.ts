// Events: exactly one per state change, in the same transaction; payloads hold IDs, enums,
// numbers and hashes, never free text. Live delivery is a tail over the xid watermark, no LISTEN/NOTIFY.
import type { Sql, Tx } from "./db.ts";

export interface EventInput {
  kind: string;
  thread_id?: string | null;
  lineage_id?: string | null;
  channel_id?: string | null;
  from_state?: string | null;
  to_state?: string | null;
  exit?: string | null;
  actor_id?: string | null;
  via?: string | null;
  claim_id?: string | null;
  payload?: Record<string, unknown>;
}

export async function emit(t: Tx, e: EventInput): Promise<void> {
  await t`insert into events (kind, thread_id, lineage_id, channel_id, from_state, to_state, exit, actor_id, via, claim_id, payload)
          values (${e.kind}, ${e.thread_id ?? null}, ${e.lineage_id ?? null}, ${e.channel_id ?? null}, ${e.from_state ?? null},
                  ${e.to_state ?? null}, ${e.exit ?? null}, ${e.actor_id ?? null}, ${e.via ?? null}, ${e.claim_id ?? null},
                  ${e.payload ? t.json(e.payload as never) : null})`;
}

export interface TailEvent {
  id: number;
  kind: string;
  thread_id: string | null;
  channel_id: string | null;
  to_state: string | null;
  actor_id: string | null;
  payload: Record<string, unknown> | null;
}

export interface Cursor {
  xid: string;
  id: number;
}

/**
 * Read committed events after the cursor in (xid, id) order, below the oldest in-flight
 * transaction: every later commit has a larger xid, so nothing is skipped.
 */
export async function tail(sql: Sql, after: Cursor, limit = 500): Promise<(TailEvent & { xid: string })[]> {
  const rows = await sql<(TailEvent & { id: string; xid: string })[]>`
    select e.id, e.xid::text xid, e.kind, e.thread_id, e.channel_id, e.to_state, e.actor_id, e.payload from events e
    where (e.xid, e.id) > (${after.xid}::xid8, ${after.id}) and e.xid < pg_snapshot_xmin(pg_current_snapshot())
    order by e.xid, e.id limit ${limit}`;
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

/** Ordered by the column (`e.xid`), never the text it is selected as: "998" sorts after "1373". */
export async function headCursor(sql: Sql): Promise<Cursor> {
  const [r] = await sql<{ xid: string | null; id: string | null }[]>`
    select e.xid::text xid, e.id from events e where e.xid < pg_snapshot_xmin(pg_current_snapshot()) order by e.xid desc, e.id desc limit 1`;
  return { xid: r?.xid ?? "0", id: Number(r?.id ?? 0) };
}

/**
 * Whether an event may let a wrapper take something its poll was just refused (`host.offer`), so the polls look again. The
 * sweeper wakes them only for what falls due by time (`offersDue`): a kind that changes what is offered belongs here, or its
 * writer calls `ctx.wake`. `claim.*` free capacity, a channel's slot or a provider's probe; `project.*` change who leads,
 * `own_agent.run` what a person's own agent runs.
 */
const OFFER_KINDS = new Set(["thread.state", "thread.created", "thread.tagged", "thread.untagged", "claim.stale", "claim.ended", "wrapper.pruned", "member.restored", "config.activated", "own_agent.run"]);
export const mayOffer = (kind: string): boolean => OFFER_KINDS.has(kind) || kind.startsWith("kill.") || kind.startsWith("project.") || kind.startsWith("reroute.") || kind.startsWith("runner.");

/** Kinds that end a member's sessions before their time: what they have open, sockets and previews, is looked at again at once. */
const CUT_KINDS = new Set(["member.suspended", "identity.unlinked", "identity.refused"]);
export const cutsSessions = (kind: string): boolean => CUT_KINDS.has(kind);

/** Polls the tail and fans out to subscribers. One per node. */
export class Tailer {
  private last: Cursor = { xid: "0", id: 0 };
  private timer: ReturnType<typeof setInterval> | null = null;
  private subs = new Set<(e: (TailEvent & { xid: string })[]) => void>();
  private busy = false;

  constructor(private readonly sql: Sql, private readonly everyMs = 400) {}

  async start(): Promise<void> {
    this.last = await headCursor(this.sql);
    this.timer = setInterval(() => void this.poll(), this.everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  subscribe(fn: (e: (TailEvent & { xid: string })[]) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  async poll(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const events = await tail(this.sql, this.last);
      const end = events[events.length - 1];
      if (end) {
        this.last = { xid: end.xid, id: end.id };
        for (const s of this.subs) s(events);
      }
    } catch {
      // Transient; next tick retries.
    } finally {
      this.busy = false;
    }
  }
}
