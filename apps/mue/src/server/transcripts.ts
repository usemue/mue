// Run transcripts at a channel's level (ADR 0006): what the owning host uploads when a run ends, how
// it is read back, and the run list a retrospective workflow chooses from. Mue stores and serves;
// which runs get reviewed, and when, is workflow config.
import { gunzipSync } from "node:zlib";
import { adminActor, visible, type Actor } from "../domain/access.ts";
import { parseDuration, runTranscript } from "../domain/config.ts";
import { conflict, invalid, notFound } from "../domain/problem.ts";
import { fromRunItem, renderNormal, storable, toRunItem, type RunItem } from "../domain/transcript.ts";
import { TRANSCRIPT_LEVELS, type TranscriptLevel } from "../schema/config.ts";
import { active, snapshotFor } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { armFilter } from "./experiments.ts";
import { scrubberForClaim, scrubJson } from "./secrets.ts";
import { claimChannel } from "./leadlane.ts";
import * as w from "./work.ts";

/** T3 refuses transcripts over 50 MiB; anything decompressing past this is refused here. */
const MAX_ITEMS_BYTES = 64 * 1024 * 1024;
const RANK: Record<TranscriptLevel, number> = { maximum: 2, normal: 1, none: 0 };
const BATCH = 1000;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const badTranscript = () => invalid("bad_transcript", "items_gz must be base64 of gzipped T3 transcript JSON (an object per item, positions unique), at most 64 MiB uncompressed");

/**
 * What a claim's items add up to: their text columns, `extra` and `source`, and one per row, so
 * deleting a row without text still counts. Stored as `transcript_bytes` when the upload lands; a
 * later delete or redaction in SQL lowers it, which the reader reports as trimmed.
 */
const keptBytes = (sql: Sql | Tx, claimId: string) => sql<{ b: number }[]>`
  select coalesce(sum(1 + octet_length(type) + coalesce(octet_length(tool_name), 0) + coalesce(octet_length(title), 0)
    + coalesce(octet_length(input), 0) + coalesce(octet_length(output), 0) + coalesce(octet_length(text), 0)
    + coalesce(octet_length(extra::text), 0) + coalesce(octet_length(source::text), 0)), 0)::int b
  from run_items where claim_id = ${claimId}`.then((r) => r[0]!.b);

/** T3's transcript items from an upload's `items_gz` (base64 of gzipped `{ items }` or a bare array). */
function decodeItems(b64: string): unknown[] {
  let items: unknown;
  try {
    const parsed = JSON.parse(gunzipSync(Buffer.from(b64, "base64"), { maxOutputLength: MAX_ITEMS_BYTES }).toString("utf8"));
    items = Array.isArray(parsed) ? parsed : parsed?.items;
  } catch {
    throw badTranscript();
  }
  if (!Array.isArray(items)) throw badTranscript();
  return items;
}

/** The items as rows, at T3's positions (the upload order where an item has none); throws 422 on a malformed one. */
function toRows(items: unknown[]): RunItem[] {
  const seen = new Set<number>();
  return items.map((row, index) => {
    const p = (row as { position?: unknown } | null)?.position;
    const position = Number.isInteger(p) && Math.abs(p as number) < 2 ** 31 ? (p as number) : index;
    if (seen.has(position)) throw badTranscript();
    seen.add(position);
    try {
      return toRunItem(row, position);
    } catch {
      throw badTranscript();
    }
  });
}

/**
 * `PUT /v1/claims/:id/transcript` from the claim's host. The level stored is the lower of what was
 * sent and what the channel allows (a sensitive tree: none); a body without `level` (an older
 * wrapper) is normal when it carries text. A level that is present but not one of the three, or
 * items that are not T3's, are refused before anything is written. Secret values are scrubbed before
 * anything is stored. A maximum transcript lands as `run_items` rows in the summary's transaction; an
 * upload replaces the claim's earlier rows. Sensitivity is the active channel's or the one the claim
 * ran under (a re-pin since does not change it), and only ever turns on: a re-upload after the
 * channel turned sensitive hides the summary, and one after it stopped being sensitive never shows it.
 */
export async function putTranscript(ctx: Ctx, hostId: string, claimId: string, body: Record<string, unknown>) {
  // `seen_in`: the channel the claim is seen through (claimChannel; a lead's is its thread's current one).
  const [c] = await ctx.sql<{ host_id: string | null; channel_id: string; seen_in: string; ended_at: Date | null; status: string; thread_id: string; t3_thread_id: string | null; created_at: Date; config_rev: string }[]>`
    select c.host_id, c.channel_id, ${claimChannel(ctx.sql)} seen_in, c.ended_at, c.status, c.thread_id, c.t3_thread_id, c.created_at, coalesce(c.config_rev, t.config_rev) config_rev
    from claims c join threads t on t.id = c.thread_id where c.id = ${claimId}`;
  if (!c || c.host_id !== hostId) throw notFound("claim");
  if (c.status === "ended" && c.ended_at && Date.now() - c.ended_at.getTime() > 86_400_000) throw conflict("too_late", "transcripts are accepted for 24 h after the claim ends");
  const raw = body["level"];
  if (raw !== undefined && !(typeof raw === "string" && (TRANSCRIPT_LEVELS as readonly string[]).includes(raw))) {
    throw invalid("bad_level", "level is maximum, normal or none (or absent, from an older wrapper)");
  }
  const sent: TranscriptLevel = raw !== undefined ? (raw as TranscriptLevel) : str(body["transcript"]) ? "normal" : "none";
  // Sensitive under either the current policy of the channel it is seen through or the pinned policy of the one it
  // started in (a lead claim's differ once leads: moves).
  const { sensitive, level: allowed } = runTranscript((await active(ctx)).channels.get(c.seen_in), (await snapshotFor(ctx, c.config_rev)).channels.get(c.channel_id));
  let level: TranscriptLevel = RANK[sent] <= RANK[allowed] ? sent : allowed;

  const scrub = await scrubberForClaim(ctx, claimId);
  // Values delivered to the claim never land in storage, whatever the agent repeated. Every string is
  // made storable (no NUL, no lone surrogate): Postgres refusing one would lose the summary too.
  // Scrubbed before it is cut: a cut first could leave a secret's start that no longer matches.
  const text = (s: string, n: number) => storable(scrub(s).slice(0, n)) as string;
  const summary = text(str(body["summary"]) ?? "", 8000);
  let transcript: string | null = null;
  let rows: RunItem[] = [];
  if (sent === "maximum") {
    // Checked whatever the channel keeps, so a bad upload never replaces a stored one.
    const clean = storable(scrubJson(decodeItems(str(body["items_gz"]) ?? ""), scrub)) as unknown[];
    rows = toRows(clean);
    // The channel allows less than was sent: the normal level's own text, without tool output.
    if (level === "normal") transcript = renderNormal(clean).slice(0, 2_000_000);
    if (level !== "maximum") rows = [];
  } else if (level === "normal") transcript = text(str(body["transcript"]) ?? "", 2_000_000);
  if (level === "normal" && !transcript) level = "none";

  await tx(ctx.sql, async (t) => {
    await t`insert into session_summaries (claim_id, summary, transcript, transcript_level, transcript_bytes, sensitive, provider, model, t3_thread_id, duration_s)
            values (${claimId}, ${summary}, ${transcript}, ${level}, ${transcript === null ? null : Buffer.byteLength(transcript)}, ${sensitive}, ${str(body["provider"]) ?? null}, ${str(body["model"]) ?? null}, ${str(body["t3_thread_id"]) ?? null}, ${Number(body["duration_s"] ?? 0) || null})
            on conflict (claim_id) do update set summary = excluded.summary, transcript = excluded.transcript, transcript_level = excluded.transcript_level,
              transcript_bytes = excluded.transcript_bytes, duration_s = excluded.duration_s,
              sensitive = session_summaries.sensitive or excluded.sensitive`;
    await t`delete from run_items where claim_id = ${claimId}`;
    if (level === "maximum") {
      // A continuation of the same T3 conversation keeps only what came after the earlier claims' items.
      const [prev] = c.t3_thread_id ? await t<{ m: number | null }[]>`
        select max(i.position) m from run_items i join claims p on p.id = i.claim_id
        where p.thread_id = ${c.thread_id} and p.t3_thread_id = ${c.t3_thread_id} and p.id <> ${claimId} and p.created_at < ${c.created_at}` : [];
      const after = prev?.m ?? null;
      const kept = after === null ? rows : rows.filter((r) => r.position > after);
      for (let i = 0; i < kept.length; i += BATCH) {
        const batch = kept.slice(i, i + BATCH).map((r) => ({ claim_id: claimId, ...r, extra: r.extra ? t.json(r.extra as never) : null, source: r.source ? t.json(r.source as never) : null }));
        await t`insert into run_items ${t(batch as never)}`;
      }
      await t`update session_summaries set transcript_bytes = ${await keptBytes(t, claimId)} where claim_id = ${claimId}`;
    }
    await emit(t, { kind: "run.summarized", thread_id: c.thread_id, channel_id: c.seen_in, claim_id: claimId });
  });
  return { level };
}

/** The level a stored row kept; rows from before levels: normal with text, else none. */
function storedLevel(r: { transcript_level: string | null; transcript: string | null }): TranscriptLevel {
  return (r.transcript_level as TranscriptLevel | null) ?? (r.transcript !== null ? "normal" : "none");
}

/**
 * `GET /v1/claims/:id/transcript`: the summary for readers of the thread; the raw transcript (text,
 * or a maximum one's items) for the lineage owner and admins, never for a sensitive tree's other
 * readers. `trimmed`: items were deleted or shortened in storage after the upload.
 * `continues`: the earlier run of the same conversation that holds the items before these.
 */
export async function getTranscript(ctx: Ctx, actor: Actor, claimId: string) {
  const [r] = await ctx.sql<{ thread_id: string; t3_thread_id: string | null; created_at: Date; summary: string; transcript: string | null; transcript_level: string | null; transcript_bytes: number | null; sensitive: boolean; model: string | null }[]>`
    select c.thread_id, c.t3_thread_id, c.created_at, s.summary, s.transcript, s.transcript_level, s.transcript_bytes, s.sensitive, s.model
    from session_summaries s join claims c on c.id = s.claim_id where s.claim_id = ${claimId}`;
  if (!r) throw notFound("transcript");
  const snap = await active(ctx);
  const th = await w.getThread(ctx.sql, r.thread_id);
  w.channelOf(snap, actor, th);
  const [l] = await ctx.sql<{ owner_id: string | null }[]>`select owner_id from lineages where root_id = ${th.lineage_id}`;
  const privileged = !actor.untrusted && (l?.owner_id === actor.memberId || adminActor(snap, actor));
  if (r.sensitive && !privileged) throw notFound("transcript");
  const level = storedLevel(r);
  let items: unknown[] | null = null;
  let trimmed = false;
  let continues: string | null = null;
  if (privileged && level === "maximum") {
    const rows = await ctx.sql<RunItem[]>`
      select position, type, status, started_at, completed_at, title, tool_name, exit_code, input, output, text, extra, source
      from run_items where claim_id = ${claimId} order by position`;
    items = rows.map(fromRunItem);
    trimmed = (await keptBytes(ctx.sql, claimId)) < (r.transcript_bytes ?? 0);
    if (r.t3_thread_id) {
      const [p] = await ctx.sql<{ id: string }[]>`
        select p.id from claims p where p.thread_id = ${r.thread_id} and p.t3_thread_id = ${r.t3_thread_id} and p.id <> ${claimId} and p.created_at < ${r.created_at}
          and exists (select 1 from run_items i where i.claim_id = p.id)
        order by p.created_at desc limit 1`;
      continues = p?.id ?? null;
    }
  }
  return {
    thread_id: r.thread_id, summary: r.summary, sensitive: r.sensitive, model: r.model,
    level, bytes: r.transcript_bytes,
    transcript: privileged ? r.transcript : null,
    items, trimmed, continues,
  };
}

/** `--since`: an ISO time or a duration back from now (7d, 12h), in the years 1000 to 9999, which Postgres reads; without one, `days` back. */
export function sinceOf(v: string | undefined, days = 7): Date {
  if (!v) return new Date(Date.now() - days * 86_400_000);
  const d = /^\d+(\.\d+)?[smhd]$/.test(v.trim()) ? new Date(Date.now() - parseDuration(v)) : new Date(v), year = d.getUTCFullYear();
  if (!(year >= 1000 && year <= 9999)) throw invalid("bad_since", "--since takes an ISO time or a duration such as 7d");
  return d;
}

/**
 * `GET /v1/runs`: ended claims in channels the caller can read, newest first (at most 500: narrow
 * `since` to see older ones), with what a workflow needs to choose runs to review. `state` is the
 * thread's state now, not when the run ended. No ranking or scoring here. A channel path
 * nothing readable is under is not found, the same as a path that does not exist.
 */
export async function listRuns(ctx: Ctx, actor: Actor, q: Record<string, string | undefined>) {
  const snap = await active(ctx);
  const since = sinceOf(q["since"]);
  const path = q["channel"]?.replace(/^\/+|\/+$/g, "");
  const state = q["state"];
  if (state && !["settled", "failed", "cancelled"].includes(state)) throw invalid("bad_state", "--state is settled, failed or cancelled");
  const chans = [...snap.channels.values()].filter((ch) => visible(snap, actor, ch) && (!path || ch.path === path || ch.path.startsWith(`${path}/`)));
  if (path && !chans.length) throw notFound("channel");
  // --arm <experiment>:<arm> (ADR 0008): runs of that arm's lineages in the arm's channels.
  const arm = q["arm"] ? await armFilter(ctx, snap, actor, q["arm"]) : null;
  const ids = chans.map((ch) => ch.id).filter((id) => !arm || arm.channels.includes(id));
  const rows = await ctx.sql<{ claim: string; thread: string; title: string; channel_id: string; lineage: string; state: string; exit: string | null; end_reason: string | null; kind: string; member_id: string; ended_at: Date; model: string | null; duration_s: number | null; transcript_level: string | null; transcript: string | null; has_summary: boolean; transcript_bytes: number | null }[]>`
    select c.id claim, c.thread_id thread, t.title, ${claimChannel(ctx.sql)} channel_id, t.lineage_id lineage, t.state, t.exit, c.end_reason, c.kind, c.member_id, c.ended_at,
           s.model, s.duration_s, s.transcript_level, case when s.transcript is null then null else '' end transcript, s.claim_id is not null has_summary, s.transcript_bytes
    from claims c join threads t on t.id = c.thread_id left join session_summaries s on s.claim_id = c.id
    where c.status = 'ended' and c.ended_at >= ${since} and ${claimChannel(ctx.sql)} = any(${ids}) ${state ? ctx.sql`and t.state = ${state}` : ctx.sql``}
      ${arm ? ctx.sql`and t.lineage_id = any(${arm.lineages})` : ctx.sql``}
    order by c.ended_at desc limit 500`;
  return rows.map((r) => ({
    claim: r.claim, thread: r.thread, title: r.title, channel: snap.channels.get(r.channel_id)?.path ?? r.channel_id, lineage: r.lineage,
    state: r.state, exit: r.exit, end_reason: r.end_reason, kind: r.kind, member: snap.members.get(r.member_id)?.handle ?? r.member_id,
    ended_at: r.ended_at, model: r.model, duration_s: r.duration_s,
    transcript: r.has_summary ? storedLevel(r) : null, transcript_bytes: r.transcript_bytes,
  }));
}
