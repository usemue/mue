// Email (ADR 0019): mail to an address the routing table (ADR 0021) maps to a channel lands as untrusted contact text on
// one of its threads (inbound pipeline);
// people and agents draft replies; only a person holding the channel's `send` grant, in their own session, sends one; SES
// bounces and complaints suppress addresses. The transport is reached only through the drain (email-send.ts).
import PostalMime from "postal-mime";
import postgres from "postgres";
import { adminActor, adminInOwnSession, admissionOf, can, holds, ownSession, refuse, type Actor } from "../domain/access.ts";
import { isMap, isScalar, stringify, type Pair } from "yaml";
import { canonical, emailRoutesFile, type Channel, type EmailSetup, type Snapshot } from "../domain/config.ts";
import { parse as parseYaml, parseDocument } from "../domain/config-yaml.ts";
import { EMAIL_LOCAL, explainMatch, primaryOf, routeFor, type EmailRoute } from "../domain/email-routes.ts";
import {
  addressList, domainOf, followUpAt, followUpSpec, hiddenChar, loopReason, MAX_ATTACHMENTS, messageIds, normAddress, oneLine, projection, sanitize, senderAllowed,
  splitRecipient, titleOf, junkVerdict, verdictPolicy, verifyToken, type Header,
} from "../domain/email.ts";
import { cleanMime, cleanName } from "./files.ts";
import { newId, sha256 } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import { mayRead as mayReadContacts, namesFor } from "./contacts.ts";
import { active, createDraft as createConfigDraft, type Changes } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { drain, failStuck } from "./email-send.ts";
import { MAX_SNS_BODY, SesProvider, stagedVerdicts, within, type InboundEmail, type ProviderEvent } from "./email-ses.ts";
import { emit } from "./events.ts";
import { putCapped, slidingWindow } from "./ratelimit.ts";
import { derivedKey, scrubForClaim, serverSecret } from "./secrets.ts";
import {
  channelOf, claimReaches, createRoot, defaultOwner, endClaim, follow, getThread, insertMessage, ownerOfLineage, preferLastHost, reopenForMail, setState, swarmHooks, type ThreadRow,
} from "./work.ts";

export { MAX_SNS_BODY };

/**
 * Past this the parse is given up and the mail quarantined (§5.3). It cannot preempt postal-mime, which runs on the event
 * loop: what bounds the work is the size cap checked before (25 MB at most) and the parser's nesting and header limits.
 */
const PARSE_MS = 10_000;
/** A staged object with no receipt this old is ingested by the sweep (the SNS notification was lost). */
const SWEEP_AFTER_MS = 2 * 60_000;
const DRAFT_BODY_MAX = 256 * 1024;
const MAX_RECIPIENTS = 50;
/** The email tick's budget (it runs under the sweeper's lock): each step ends within it, and the next one still runs. */
const TICK_MS = 60_000;
/** A mail whose ingest fails this many times (a poison input) is quarantined, its bytes kept, and never retried. */
const MAX_INGEST_FAILURES = 3;
/** A mail still over the per-address limit this long after it arrived is quarantined, bytes kept (S3 drops staging at a day). */
const DEFER_MAX_MS = 6 * 60 * 60_000;

// ---- the provider ------------------------------------------------------------------------------------------------

let cached: { key: string; provider: SesProvider } | null = null;

/** The SES adapter for the active setup (static keys from its secret, else the instance role). Null with no setup. */
export async function provider(ctx: Ctx, snap: Snapshot): Promise<SesProvider | null> {
  const setup = snap.email;
  if (!setup) return null;
  const secret = setup.secret ? await serverSecret(ctx, setup.secret) : null;
  const key = `${snap.rev}:${secret ? sha256(secret) : ""}:${ctx.dataDir}`;
  if (cached?.key === key) return cached.provider;
  const [id, ...rest] = (secret ?? "").split(":");
  const credentials = secret && id && rest.length ? async () => ({ accessKeyId: id, secretAccessKey: rest.join(":"), expires: Infinity }) : undefined;
  const p = new SesProvider(setup, { ...(credentials ? { credentials } : {}), ...ctx.emailOptions });
  cached = { key, provider: p };
  return p;
}

const tokenKey = (ctx: Ctx) => derivedKey(ctx, "mue-email-reply-v1");
/** The address mail to a channel goes to: `<address>@<inbound>`. */
const fullAddress = (setup: EmailSetup, local: string) => `${local}@${setup.inbound}`;

// ---- SNS in ------------------------------------------------------------------------------------------------------

/** `POST /email/ses`: a verified SNS message (§5.1). Subscriptions are confirmed; notifications are mail or events. */
export async function snsPost(ctx: Ctx, body: string): Promise<{ ok: true; disposition?: string; thread?: string | null; duplicate?: boolean }> {
  if (Buffer.byteLength(body) > MAX_SNS_BODY) throw new Problem(413, "too_large", "an SNS message is at most 256 KB");
  const snap = await active(ctx);
  const p = await provider(ctx, snap);
  if (!p) throw notFound("route");
  const m = await p.verifySns(body);
  if (m.Type === "SubscriptionConfirmation") {
    await p.confirm(m);
    // What `mue email status` shows per topic: whether SNS may deliver to Mue yet.
    await tx(ctx.sql, (t) => emit(t, { kind: "email.subscription_confirmed", payload: { topic: m.TopicArn } }));
    return { ok: true };
  }
  if (m.Type !== "Notification") return { ok: true };
  if (m.TopicArn === snap.email!.inbound_topic) {
    const mail = p.receipt(m);
    if (!mail) return { ok: true };
    const r = await ingest(ctx, p, mail);
    return { ok: true, disposition: r.disposition, thread: r.thread, duplicate: r.duplicate };
  }
  const ev = p.event(m);
  if (ev) await recordEvent(ctx, ev);
  return { ok: true };
}

// ---- the inbound pipeline (plan §6 step 4) -------------------------------------------------------------------------

const perAddress = slidingWindow(60_000);
const perSender = slidingWindow(60 * 60_000);
/**
 * Mail read for an address in the last minute, whatever became of it (FJ): `perAddress` counts only what posted, so
 * this bounds the downloads, parses and quarantine copies of mail that never posts (loops, spam, the sender list).
 */
const perAddressWork = slidingWindow(60_000);
/** How many times `per_address_minute` an address may have read in a minute before more mail to it waits. */
const WORK_FACTOR = 4;

type Disposition = "posted" | "quarantined" | "rejected" | "loop";
/**
 * `missing`: the staged object is gone. `deferred`: over the per-address limit or its read cap (checked before any
 * download), left staged and unrecorded; the sweep retries it once the window has room, without downloading it again.
 */
export interface IngestResult { disposition: Disposition | "missing" | "deferred"; reason: string | null; thread: string | null; duplicate: boolean }

interface Parsed {
  headers: Header[];
  from: { name: string; address: string };
  to: string[];
  cc: string[];
  subject: string;
  date: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  text: string | null;
  html: string | null;
  attachments: { name: string; mime: string; bytes: Uint8Array }[];
}

/** postal-mime with bounds: nesting, header size and parts capped, and a time limit. */
async function parse(raw: Uint8Array): Promise<Parsed> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("parse timed out")), PARSE_MS)));
  try {
    const e = await Promise.race([PostalMime.parse(raw, { maxNestingDepth: 32, maxHeadersSize: 512 * 1024, attachmentEncoding: "arraybuffer" }), timeout]);
    const list = (a: typeof e.to) => (a ?? []).flatMap((x) => ("group" in x && x.group ? x.group : [x])).map((x) => ("address" in x ? x.address ?? "" : "")).filter(Boolean);
    const from = e.from && "address" in e.from ? { name: e.from.name ?? "", address: e.from.address ?? "" } : { name: "", address: "" };
    return {
      headers: e.headers.map((h) => ({ key: h.key, value: h.value })), from, to: list(e.to), cc: list(e.cc), subject: e.subject ?? "", date: e.date ?? null,
      messageId: e.messageId ?? null, inReplyTo: e.inReplyTo ?? null, references: e.references ?? null, text: e.text ?? null, html: e.html ?? null,
      // The stored name is the projection's (FN): `mue thread` prints it outside the untrusted fence.
      attachments: e.attachments.map((a) => ({ name: cleanName(oneLine(a.filename ?? (a.mimeType === "message/rfc822" ? "forwarded.eml" : "attachment"), 255)), mime: cleanMime(a.mimeType), bytes: new Uint8Array(a.content as ArrayBuffer) })).filter((a) => a.bytes.byteLength > 0),
    };
  } finally {
    clearTimeout(timer);
  }
}

interface Bound { local: string; token: string | null; ch: Channel; route: EmailRoute }

/**
 * The channel a delivery is for: the first recipient on the inbound domain that a route takes (ADR 0021: its exact
 * address, else the pattern with the longest literal part, else the catch-all). One thread per mail, no fan-out.
 */
function boundRecipient(snap: Snapshot, recipients: readonly string[]): Bound | null {
  const setup = snap.email!;
  for (const r of recipients) {
    const s = splitRecipient(r, setup.inbound);
    const m = s && routeFor(setup.routes, s.local);
    const ch = m ? snap.channels.get(m.route.channel) : undefined;
    if (s && m && ch) return { ...s, ch, route: m.route };
  }
  return null;
}

/** Why mail to a reserved local part (the CA's addresses on the domain itself, ADR 0021) is never taken in. */
const reservedWhy = (setup: EmailSetup, local: string) =>
  `${local}@${setup.inbound} is reserved: a certificate authority may mail it to prove control of ${setup.domain} and every subdomain (CA/B Forum BR 3.2.2.4.4), so no route takes it`;

/** The address an unrouted delivery was for, for its receipt: its first recipient on the inbound domain, token dropped. */
function unrouted(setup: EmailSetup, recipients: readonly string[]): string {
  for (const r of recipients) {
    const s = splitRecipient(r, setup.inbound);
    if (s) return fullAddress(setup, s.local);
  }
  return oneLine(recipients[0] ?? "", 254) || "no recipient";
}

/**
 * The rate-limit keys a delivery takes (ADR 0021): its concrete address, and for a pattern or the catch-all the route
 * too, so one route cannot be sprayed across endless addresses to dodge `per_address_minute`.
 */
function slots(b: Bound): { key: string; name: string }[] {
  const own = { key: b.local, name: b.local };
  if (b.route.kind === "exact") return [own];
  return [own, { key: `route:${b.route.file}#${b.route.at}`, name: b.route.kind === "catch_all" ? "the catch-all" : `pattern '${b.route.match}'` }];
}

/** Ingest failures per provider message ID on this node (a poison mail is quarantined after `MAX_INGEST_FAILURES`). */
const ingestFailures = new Map<string, number>();
/**
 * Mail deferred over the per-address limit on this node, by provider message ID: the notification (or what the sweep read
 * from the object) and when to look again. The sweep retries it from here, so a deferred mail is never downloaded again
 * while it waits; after a restart the sweep finds it under the prefix and reads it once more.
 */
const deferredMail = new Map<string, { mail: InboundEmail; notBefore: number }>();

/**
 * One delivered mail, once (§2 Concurrency): dedupe on the provider message ID, size cap before download, policy, thread
 * match, files, post, taint, and the staging object deleted only after the receipt committed. Never a bounce. A mail over
 * a rate limit stays staged and unrecorded (the sweep retries it once the window has room); a quarantined mail's bytes
 * are copied to `email-quarantine/` (kept 30 days) before the staged object goes. `swept` is the sweep's object size: its
 * recipients come from the mail's own headers, so mail it cannot bind is quarantined with its bytes, never rejected (FS).
 */
export async function ingest(ctx: Ctx, p: SesProvider, mail: InboundEmail, staged?: Uint8Array, swept?: { size: number }): Promise<IngestResult> {
  deferredMail.delete(mail.providerMessageId);
  const snap = await active(ctx);
  const setup = snap.email;
  if (!setup) return { disposition: "missing", reason: "email is not configured", thread: null, duplicate: false };
  const [seen] = await ctx.sql<{ disposition: Disposition; thread_id: string | null; staging_deleted_at: Date | null }[]>`
    select disposition, thread_id, staging_deleted_at from email_inbound where provider = ${mail.provider} and provider_message_id = ${mail.providerMessageId}`;
  if (seen) {
    if (!seen.staging_deleted_at) await dropStaged(ctx, p, mail);
    return { disposition: seen.disposition, reason: null, thread: seen.thread_id, duplicate: true };
  }
  const record = async (disposition: Disposition, reason: string, extra: { channel?: string; size?: number; sha?: string; from?: string | undefined; subject?: string } = {}): Promise<IngestResult> => {
    // Quarantined bytes are kept (a copy fails → this throws, and the mail stays staged for a retry).
    const kept = disposition === "quarantined" ? await p.keep(mail.key) : null;
    const ins = await ctx.sql`insert into email_inbound (id, provider, provider_message_id, recipient, channel_id, s3_key, size, sha256, verdicts, from_addr, subject, disposition, reason, quarantine_key, received_at)
      values (${newId("ib")}, ${mail.provider}, ${mail.providerMessageId}, ${mail.recipients[0] ?? ""}, ${extra.channel ?? null}, ${mail.key}, ${extra.size ?? null}, ${extra.sha ?? null},
              ${ctx.sql.json(mail.verdicts as never)}, ${extra.from ?? null}, ${extra.subject ? oneLine(extra.subject, 300) : null}, ${disposition}, ${reason}, ${kept}, ${mail.receivedAt})
      on conflict do nothing returning 1`;
    if (ins.length) await dropStaged(ctx, p, mail);
    return { disposition, reason, thread: null, duplicate: !ins.length };
  };
  // The return path, for receipts written before the mail is read (attacker-chosen: one line, no hidden characters).
  const envelopeFrom = oneLine(mail.envelopeFrom ?? "", 254) || undefined;
  // Mail for a reserved address never posts, whichever other recipient routes (the sweep's come from the headers).
  const dcv = mail.recipients.map((r) => splitRecipient(r, setup.inbound)).find((s) => s && setup.routes.reserved.has(s.local));
  if (dcv) return record("rejected", reservedWhy(setup, dcv.local));
  const bound = boundRecipient(snap, mail.recipients);
  if (!bound) {
    if (!swept) return record("rejected", `no route for ${unrouted(setup, mail.recipients)}`);
    // FS: Bcc, a list, an alias or a forwarder name no channel in the headers, and an oversize object was never read.
    const reason = swept.size > setup.limits.max_bytes ? tooLarge(swept.size, setup.limits.max_bytes) : "notification lost, recipient unknown";
    return record("quarantined", reason, { size: swept.size, from: envelopeFrom });
  }
  const { ch, local } = bound;
  // Virus and spam verdicts come with the notification: junk is quarantined before it takes a read slot (FR).
  const junk = junkVerdict(mail.verdicts);
  if (junk) return record("quarantined", junk, { channel: ch.id, from: envelopeFrom });
  // The per-address limit, before any download: over it, the mail waits staged (the sweep retries it from `deferredMail`);
  // still over it after DEFER_MAX_MS, it is quarantined with its bytes, so S3's one-day expiry never drops mail unseen.
  // Mail read for the address counts too (FJ), so mail that never posts is bounded as well.
  // Per concrete address, and per route for a pattern or the catch-all (ADR 0021).
  const limit = setup.limits.per_address_minute;
  const keys = slots(bound);
  const full = keys.find((k) => perAddress.count(k.key) >= limit);
  const read = keys.find((k) => perAddressWork.count(k.key) >= WORK_FACTOR * limit);
  const busy = full ? `over ${limit} mails a minute to ${full.name}` : read ? `over ${WORK_FACTOR * limit} mails read a minute for ${read.name}` : null;
  if (busy) {
    if (Date.now() - mail.receivedAt.getTime() > DEFER_MAX_MS) return record("quarantined", `${busy} for ${DEFER_MAX_MS / 3_600_000} hours`, { channel: ch.id });
    // Full, the oldest deferral goes, never all at once (FM): an evicted mail is found again by the sweep's listing, and
    // every other one keeps its place and its age bound.
    putCapped(deferredMail, mail.providerMessageId, { mail, notBefore: Date.now() + 60_000 });
    return { disposition: "deferred", reason: busy, thread: null, duplicate: false };
  }
  for (const k of keys) perAddressWork.record(k.key);
  // Size from the object before any download, then on the bytes (§5.3).
  const size = staged?.byteLength ?? (await p.size(mail.key));
  if (size === null) return { disposition: "missing", reason: "the staged mail is gone", thread: null, duplicate: false };
  if (size > setup.limits.max_bytes) return record("quarantined", tooLarge(size, setup.limits.max_bytes), { channel: ch.id, size });
  let raw: Uint8Array | null;
  try {
    raw = staged ?? (await p.get(mail.key, setup.limits.max_bytes));
  } catch (e) {
    if (e instanceof Problem && e.status === 413) return record("quarantined", "too large", { channel: ch.id, size });
    throw e;
  }
  if (!raw) return { disposition: "missing", reason: "the staged mail is gone", thread: null, duplicate: false };
  const sha = sha256(raw);
  let m: Parsed;
  try {
    m = await parse(raw);
  } catch (e) {
    return record("quarantined", `unreadable: ${e instanceof Error ? e.message.slice(0, 200) : "parse failed"}`, { channel: ch.id, size, sha });
  }
  const from = normAddress(m.from.address) ?? "";
  const facts = { channel: ch.id, size, sha, from: from || oneLine(m.from.address, 254), subject: m.subject };
  const loop = loopReason(m.headers, mail.envelopeFrom);
  if (loop) return record("loop", loop, facts);
  if (!from) return record("quarantined", "no valid From address", facts);
  const verdict = verdictPolicy(mail.verdicts, domainOf(from), setup.domain);
  if (verdict) return record("quarantined", verdict.quarantine, facts);
  if (!senderAllowed(bound.route.senders, domainOf(from))) return record("quarantined", `${domainOf(from)} is not among this address's senders`, facts);
  // Over the per-sender limit: quarantined with its bytes (a flood from one sender never holds the address's slots).
  if (perSender.count(from) >= setup.limits.per_sender_hour) return record("quarantined", `over ${setup.limits.per_sender_hour} mails an hour from ${from}`, facts);
  perSender.record(from);
  for (const k of keys) perAddress.record(k.key);
  try {
    const r = await post(ctx, p, mail, bound, m, from, raw, sha);
    ingestFailures.delete(mail.providerMessageId);
    return r;
  } catch (e) {
    // A blip (a restart, a deadlock, S3 or the pool) is thrown and retried, never counted: nor are its slots, so retries
    // never fill the sender's hour (FK). The read it cost stays in `perAddressWork`: the retry reads the mail again. A
    // failure that is the mail's own (a value Postgres refuses, say) and repeats is quarantined rather than retried forever.
    if (!deterministic(e)) {
      perSender.forget(from);
      for (const k of keys) perAddress.forget(k.key);
      throw e;
    }
    const n = (ingestFailures.get(mail.providerMessageId) ?? 0) + 1;
    if (n < MAX_INGEST_FAILURES) {
      putCapped(ingestFailures, mail.providerMessageId, n);
      throw e;
    }
    ingestFailures.delete(mail.providerMessageId);
    const why = e instanceof Error ? e.message : String(e);
    console.error(`email ${mail.providerMessageId}: ingest failed ${n} times, quarantined:`, why);
    return record("quarantined", `ingest failed: ${oneLine(why, 200)}`, facts);
  }
}

const tooLarge = (size: number, max: number) => `too large (${(size / 1048576).toFixed(1)} MB over the ${(max / 1048576).toFixed(0)} MB cap)`;

/** A failure the same mail meets again: Postgres refused a value (SQLSTATE class 22, data, or 23, a constraint) or Mue its content. */
function deterministic(e: unknown): boolean {
  if (e instanceof postgres.PostgresError) return /^2[23]/.test(e.code);
  return e instanceof Problem && e.status >= 400 && e.status < 500;
}

async function dropStaged(ctx: Ctx, p: SesProvider, mail: Pick<InboundEmail, "provider" | "providerMessageId" | "key">): Promise<void> {
  await p.delete(mail.key);
  await ctx.sql`update email_inbound set staging_deleted_at = now() where provider = ${mail.provider} and provider_message_id = ${mail.providerMessageId}`;
}

/** The thread a mail belongs to: a reply token (mail sent before E6 dropped them), then its headers within the same address, else none (a new root). */
async function matchThread(ctx: Ctx, local: string, token: string | null, m: Parsed, ch: Channel): Promise<{ th: ThreadRow | null; by: "token" | "headers" | null }> {
  const onChannel = async (id: string) => {
    const [th] = await ctx.sql<ThreadRow[]>`select * from threads where id = ${id}`;
    // A thread that left the address's channel is no longer reached through it (§5.6: never across channels).
    return th && th.channel_id === ch.id && !th.lead_of ? th : null;
  };
  if (token) {
    const id = verifyToken(tokenKey(ctx), token, local);
    const th = id ? await onChannel(id) : null;
    if (th) return { th, by: "token" };
  }
  const ids = [...new Set([...messageIds(m.inReplyTo), ...messageIds(m.references)])];
  if (ids.length) {
    // Message-IDs are stored as received and compared case-insensitively (email_messages_lookup indexes lower()).
    const rows = await ctx.sql<{ thread_id: string }[]>`select thread_id from email_messages where address = ${local} and lower(message_id_header) = any(${ids.map((x) => x.toLowerCase())}) order by created_at desc limit 5`;
    for (const r of rows) {
      const th = await onChannel(r.thread_id);
      if (th) return { th, by: "headers" };
    }
  }
  return { th: null, by: null };
}

/**
 * Everyone a thread has mailed with: inbound senders and outbound recipients. A sender flagged `not_participant` (their mail
 * matched the thread but they were never on it) is not one until a person mails them on purpose (E6).
 */
async function correspondents(q: Ctx["sql"] | Tx, threadId: string): Promise<string[]> {
  const rows = await q<{ a: string }[]>`
    select distinct a from (
      select from_addr a from email_messages where thread_id = ${threadId} and direction = 'in' and not not_participant
      union all select unnest(to_addrs || cc_addrs) a from email_messages where thread_id = ${threadId} and direction = 'out'
    ) x where a <> ''`;
  return rows.map((r) => r.a);
}

async function post(ctx: Ctx, p: SesProvider, mail: InboundEmail, bound: Bound, m: Parsed, from: string, raw: Uint8Array, sha: string): Promise<IngestResult> {
  const snap = await active(ctx);
  const { ch, local } = bound;
  const match = await matchThread(ctx, local, bound.token, m, ch);
  const notParticipant = !!match.th && !(await correspondents(ctx.sql, match.th.id)).includes(from);
  // Files first, outside the transaction (as uploads): the .eml, then at most 20 attachments; the rest listed by name.
  const kept = m.attachments.slice(0, MAX_ATTACHMENTS);
  const dropped = m.attachments.slice(MAX_ATTACHMENTS).map((a) => a.name);
  const emlName = cleanName(`${oneLine(m.subject, 80).replace(/[^\p{L}\p{N} ._-]/gu, "").trim() || "mail"}.eml`);
  const stored = [{ id: newId("fl"), name: emlName, mime: "message/rfc822", bytes: raw }, ...kept.map((a) => ({ id: newId("fl"), name: a.name, mime: a.mime, bytes: a.bytes }))];
  const putDone: string[] = [];
  const cleanup = async () => {
    for (const id of putDone) await ctx.files.delete(id).catch((e: unknown) => console.error(`email file ${id} not removed`, e));
  };
  try {
    for (const f of stored) {
      await ctx.files.put(f.id, f.bytes, f.mime);
      putDone.push(f.id);
    }
  } catch (e) {
    await cleanup();
    throw e;
  }
  const body = projection({
    from: { name: m.from.name, address: from }, to: m.to, cc: m.cc, subject: m.subject, date: m.date, text: m.text, html: m.html,
    attachments: kept.map((a) => ({ name: a.name, size: a.bytes.byteLength })), dropped, notParticipant,
  });
  const author = { kind: "contact" as const, id: null, via: "email" };
  let out: IngestResult;
  try {
    out = await tx(ctx.sql, async (t) => {
      const receipt = newId("ib");
      const ins = await t`insert into email_inbound (id, provider, provider_message_id, recipient, channel_id, s3_key, size, sha256, verdicts, from_addr, subject, disposition, reason, not_participant, received_at)
        values (${receipt}, ${mail.provider}, ${mail.providerMessageId}, ${fullAddress(snap.email!, local)}, ${ch.id}, ${mail.key}, ${raw.byteLength}, ${sha}, ${t.json(mail.verdicts as never)},
                ${from}, ${oneLine(m.subject, 300)}, 'posted', ${match.by ? `matched by ${match.by}` : "new thread"}, ${notParticipant}, ${mail.receivedAt})
        on conflict do nothing returning 1`;
      if (!ins.length) return { disposition: "posted", reason: null, thread: null, duplicate: true } satisfies IngestResult;
      let th: ThreadRow;
      let messageId: string;
      if (match.th) {
        th = await getThread(t, match.th.id, true);
        messageId = await insertMessage(t, th, author, body, "post", "untrusted");
        // One-way taint (§5.7): mail on a trusted thread makes it untrusted; nothing sets it back.
        if (th.trust === "trusted") {
          await t`update threads set trust = 'untrusted' where id = ${th.id}`;
          await emit(t, { kind: "thread.tainted", thread_id: th.id, channel_id: th.channel_id, via: "email", payload: { message_id: messageId } });
        }
        await emit(t, { kind: "message.posted", thread_id: th.id, channel_id: th.channel_id, via: "email", payload: { message_id: messageId } });
        // P2a: a correspondent's reply ends the follow-ups waiting on it; their mail on a settled thread reopens it.
        await replyArrived(ctx, t, th, notParticipant);
        if (th.state === "settled") await reopenOnMail(ctx, t, snap, th, receipt, notParticipant);
      } else {
        const ownerId = defaultOwner(snap);
        th = await createRoot(ctx, t, {
          channel: ch, snap, title: titleOf(m.subject, from), author, trust: "untrusted", ownerId, body,
          source: { connector: "email", external_id: mail.providerMessageId },
        });
        if (ownerId && snap.members.get(ownerId)?.kind === "human") await follow(t, ownerId, th.id);
        const [root] = await t<{ id: string }[]>`select id from messages where thread_id = ${th.id} and kind = 'root'`;
        messageId = root!.id;
      }
      for (const f of stored) {
        await t`insert into files (id, uploader_id, target, thread_id, message_id, name, mime, size, sha256)
                values (${f.id}, ${null}, ${th.id}, ${th.id}, ${messageId}, ${f.name}, ${f.mime}, ${f.bytes.byteLength}, ${sha256(f.bytes)})`;
      }
      // Their first mail on this thread: open Rolodex pages read again (it names nobody).
      if (!(await t`select 1 from email_messages where thread_id = ${th.id} and from_addr = ${from} limit 1`).length) await emit(t, { kind: "email.contact_mailed" });
      await t`insert into email_messages (address, message_id_header, direction, channel_id, thread_id, message_id, from_addr, to_addrs, cc_addrs, subject, not_participant)
              values (${local}, ${(m.messageId ? messageIds(m.messageId)[0] : null) ?? `ses-${mail.providerMessageId}`}, 'in', ${th.channel_id}, ${th.id}, ${messageId}, ${from},
                      ${addressList(m.to).ok}, ${addressList(m.cc).ok}, ${oneLine(m.subject, 300)}, ${notParticipant})`;
      await t`update email_inbound set thread_id = ${th.id}, message_id = ${messageId}, raw_file_id = ${stored[0]!.id} where id = ${receipt}`;
      // The sender joins the contact book (a contact is never a member: it names an address for the picker).
      await addContact(t, from, m.from.name, th.id);
      return { disposition: "posted", reason: match.by ? `matched by ${match.by}` : "new thread", thread: th.id, duplicate: false } satisfies IngestResult;
    });
  } catch (e) {
    await cleanup();
    throw e;
  }
  if (out.duplicate) {
    await cleanup();
    return out;
  }
  ctx.wake(match.th ? "message" : "ready");
  // A reply may have ended a follow-up's wait, or reopened a settled thread.
  if (match.th) ctx.wake("ready");
  // The receipt is committed: the staged object may go (a crash before this is healed by the sweep).
  await dropStaged(ctx, p, mail).catch((e: unknown) => console.error("email staging delete", e instanceof Error ? e.message : e));
  return out;
}

// ---- the ops tick: backstop sweep, prune, drain (§2, E10) ----------------------------------------------------------

/**
 * Run on the sweeper's leader (main.ts), under its lock: staged mail whose notification was lost, the 30-day prune, rows
 * stuck in `sending`, the outbound drain, and telling threads about failed mail. Each step runs on its own within the
 * tick's budget, so a failing or slow one (S3 down) never keeps the others from running, and the tick ends in time.
 */
export async function emailTick(ctx: Ctx, o: { provider?: SesProvider; tickMs?: number } = {}): Promise<void> {
  const p = o.provider ?? (await provider(ctx, await active(ctx)));
  if (!p) return;
  const tickMs = o.tickMs ?? TICK_MS;
  const end = Date.now() + tickMs;
  // The sweep gets half the budget; the rest always get time (at least a tenth of it each).
  const step = async (what: string, until: number, run: () => Promise<unknown>) => {
    try {
      await within(run(), `email ${what}`, Math.max(until - Date.now(), tickMs / 10));
    } catch (e) {
      console.error(`email ${what}:`, e instanceof Error ? e.message : e);
    }
  };
  const sweepEnd = Date.now() + tickMs / 2;
  await step("sweep", sweepEnd, () => sweepStaged(ctx, p, SWEEP_AFTER_MS, sweepEnd));
  await step("prune", end, () => ctx.sql`delete from email_inbound where disposition <> 'posted' and created_at < now() - interval '30 days'`);
  await step("stuck", end, () => failStuck(ctx));
  await step("drain", end, () => drain(ctx, p, 25, end));
  await step("failures", end, () => noticeFailures(ctx));
  // P2a, outside the wall: sent mail with a follow-up makes its thread wait; follow-ups past their date come due.
  await step("follow-ups", end, () => startFollowUps(ctx));
  await step("due", end, () => followUpsDue(ctx));
}

/**
 * Deferred mail whose wait is over is retried from what was read the first time (the per-address check runs before any
 * download). Then staged objects: one already received is deleted; one deferred is left to that retry; one never received
 * (no notification) is ingested from S3, and quarantined with its bytes when its headers name no channel (FS).
 */
export async function sweepStaged(ctx: Ctx, p: SesProvider, olderThanMs = SWEEP_AFTER_MS, until = Infinity): Promise<number> {
  let n = 0;
  for (const d of [...deferredMail.values()]) {
    if (Date.now() > until) return n;
    if (Date.now() < d.notBefore) continue;
    try {
      await ingest(ctx, p, d.mail);
      n++;
    } catch (e) {
      // Left to the listing below (it reads the object again), like any mail whose ingest threw.
      console.error(`email sweep ${d.mail.key}:`, e instanceof Error ? e.message : e);
    }
  }
  for (const o of await p.list(100)) {
    if (Date.now() > until) break;
    if (Date.now() - o.lastModified.getTime() < olderThanMs) continue;
    const id = p.messageIdOf(o.key);
    if (deferredMail.has(id)) continue;
    try {
      const [seen] = await ctx.sql`select 1 from email_inbound where provider = 'ses' and provider_message_id = ${id}`;
      if (seen) {
        await dropStaged(ctx, p, { provider: "ses", providerMessageId: id, key: o.key });
        continue;
      }
      const size = await p.size(o.key);
      if (size === null) continue;
      const setup = p.setup;
      const raw = size > setup.limits.max_bytes ? null : await p.get(o.key, setup.limits.max_bytes);
      // SES wrote its verdicts and the return path at the top of the object; recipients come from the mail's own headers.
      const top = raw ? stagedVerdicts(raw) : { verdicts: { spam: "PROCESSING_FAILED", virus: "PROCESSING_FAILED", spf: "PROCESSING_FAILED", dkim: "PROCESSING_FAILED", dmarc: "PROCESSING_FAILED", dmarcPolicy: null } as const, envelopeFrom: null };
      const recipients = raw ? await headerRecipients(raw, setup.inbound) : [];
      await ingest(ctx, p, { provider: "ses", providerMessageId: id, key: o.key, recipients, envelopeFrom: top.envelopeFrom, verdicts: { ...top.verdicts }, receivedAt: o.lastModified }, raw ?? undefined, { size });
      n++;
    } catch (e) {
      console.error(`email sweep ${o.key}:`, e instanceof Error ? e.message : e);
    }
  }
  return n;
}

async function headerRecipients(raw: Uint8Array, inbound: string): Promise<string[]> {
  try {
    const m = await parse(raw);
    return [...m.to, ...m.cc].map((a) => a.toLowerCase()).filter((a) => a.endsWith(`@${inbound}`));
  } catch {
    return [];
  }
}

// ---- provider events: bounces, complaints, suppressions (plan §6 step 6) ------------------------------------------

/** One SES event, once (by SNS message ID): linked to its draft, a hard bounce or a complaint suppresses, the thread is told. */
export async function recordEvent(ctx: Ctx, ev: ProviderEvent): Promise<{ duplicate: boolean; suppressed: string[] }> {
  return tx(ctx.sql, async (t) => {
    const [draft] = ev.providerMessageId
      ? await t<{ id: string; thread_id: string }[]>`select id, thread_id from email_outbound where provider_message_id = ${ev.providerMessageId}`
      : [];
    const id = newId("ev");
    const ins = await t`insert into email_events (id, sns_message_id, kind, bounce_type, recipients, provider_message_id, draft_id, thread_id, payload)
      values (${id}, ${ev.id}, ${ev.kind}, ${ev.bounceType}, ${ev.recipients.map((r) => r.toLowerCase())}, ${ev.providerMessageId}, ${draft?.id ?? null}, ${draft?.thread_id ?? null}, ${t.json(ev.payload as never)})
      on conflict (sns_message_id) do nothing returning 1`;
    if (!ins.length) return { duplicate: true, suppressed: [] };
    const suppress = ev.kind === "complaint" || (ev.kind === "bounce" && ev.bounceType === "permanent");
    const suppressed: string[] = [];
    if (suppress) {
      for (const r of ev.recipients) {
        const a = normAddress(r);
        if (!a) continue;
        const s = await t`insert into email_suppressions (address, reason, event_id) values (${a}, ${ev.kind === "complaint" ? "complaint" : "hard_bounce"}, ${id}) on conflict do nothing returning 1`;
        if (s.length) suppressed.push(a);
      }
    }
    if (draft && (ev.kind === "bounce" || ev.kind === "complaint" || ev.kind === "reject")) {
      const th = await getThread(t, draft.thread_id, true);
      const what = ev.kind === "complaint" ? "marked the mail as spam" : ev.kind === "reject" ? "was refused by SES" : `bounced (${oneLine(ev.bounceType ?? "", 40) || "unknown"})`;
      const text = `Email to ${oneLine(ev.recipients.join(", "), 200) || "the recipients"} ${what}${suppressed.length ? `: ${oneLine(suppressed.join(", "), 200)} will not be mailed again` : ""}.`;
      const mid = await insertMessage(t, th, { kind: "system", id: null, via: "email" }, text, "event", "trusted");
      await emit(t, { kind: "message.posted", thread_id: th.id, channel_id: th.channel_id, via: "email", payload: { message_id: mid } });
    }
    return { duplicate: false, suppressed };
  });
}

export async function listSuppressions(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins only");
  return ctx.sql<{ address: string; reason: string; event_id: string | null; created_at: Date }[]>`select address, reason, event_id, created_at from email_suppressions order by created_at desc limit 500`;
}

/** Mail an address again: an admin in their own session; the removal is an event (audit). */
export async function removeSuppression(ctx: Ctx, actor: Actor, raw: string): Promise<{ removed: boolean }> {
  const snap = await active(ctx);
  if (!adminInOwnSession(snap, actor)) throw refuse(snap, actor, "an admin removes a suppression from their own session");
  const address = normAddress(raw ?? "");
  if (!address) throw invalid("bad_address", "not an email address");
  return tx(ctx.sql, async (t) => {
    const [r] = await t<{ reason: string }[]>`delete from email_suppressions where address = ${address} returning reason`;
    if (r) await emit(t, { kind: "email.unsuppressed", actor_id: actor.memberId, payload: { address, reason: r.reason } });
    return { removed: !!r };
  });
}

// ---- drafts, the send gate (plan §6 step 5) ------------------------------------------------------------------------

export interface DraftRow {
  id: string; thread_id: string; address: string; state: string; to_addrs: string[]; cc_addrs: string[]; bcc_addrs: string[]; subject: string; body: string;
  file_ids: string[]; in_reply_to: string | null; refs: string[]; revision: number; drafted_by: string; drafted_claim: string | null; requested_by: string | null;
  requested_of: string | null; approved_by: string | null; provider_message_id: string | null; error: string | null; attempts: number; created_at: Date; updated_at: Date; sent_at: Date | null;
  drafted_untrusted: boolean;
  external_message_id: string | null; discarded_by: string | null;
  /** P2a: the follow-up a draft carries, and once sent, when it is due, who set it and where it stands. */
  follow_up: string | null; follow_up_reply_ends: boolean; follow_up_at: Date | null; follow_up_by: string | null; follow_up_state: FollowUpState | null; follow_up_changed_at: Date | null;
}

type FollowUpState = "pending" | "waiting" | "due" | "replied" | "cleared" | "chased";

/**
 * The local part a thread's mail goes from (ADR 0021): the address it was last mailed at or from, while that still
 * routes to its channel; else the channel's primary (its first exact route); else none.
 */
async function threadAddress(q: Tx | Ctx["sql"], snap: Snapshot, th: Pick<ThreadRow, "id">, ch: Channel): Promise<string | null> {
  const setup = snap.email;
  if (!setup) return null;
  const used = await q<{ address: string }[]>`select address from email_messages where thread_id = ${th.id} group by address order by max(created_at) desc limit 20`;
  for (const u of used) if (routeFor(setup.routes, u.address)?.route.channel === ch.id) return u.address;
  return primaryOf(setup.routes, ch.id);
}

/** Whether any route lands mail in the channel (ADR 0021): an exact address, a pattern or the catch-all. */
export function hasRoute(snap: Snapshot, ch: Channel): boolean {
  const t = snap.email?.routes;
  return !!t && [...t.exact.values(), ...t.patterns, ...(t.catchAll ? [t.catchAll] : [])].some((r) => r.channel === ch.id);
}

const noAddress = (snap: Snapshot, ch: Channel) => conflict("no_email_address", `#${ch.path} has no address to mail from: a new thread is sent from the channel's first exact route in ${snap.email ? emailRoutesFile(snap.email.domain) : "ops/email/<domain>.yaml"}, and a pattern or the catch-all gives it none`);

/** Who may draft on a thread: anyone who may reply there, its own claim included (untrusted ones and leads too). */
async function mayDraft(t: Tx | Ctx["sql"], snap: Snapshot, actor: Actor, th: ThreadRow, ch: Channel): Promise<boolean> {
  if (th.lead_of) return false;
  return (!!actor.claimId && th.claim_id === actor.claimId) || can(snap, actor, "reply", ch) || !!(await swarmHooks.member?.(t as Tx, snap, actor, th.id));
}

/**
 * The send gate (§5.9): a person (`human`), in their own session (never a claim, a lead session, a chat connector or an
 * untrusted actor), holding the `send` grant on the thread's current channel. No admin bypass: `send` must name them.
 */
export function maySend(snap: Snapshot, actor: Actor, ch: Channel): boolean {
  return ownSession(actor) && actor.sessionKind !== "system" && snap.members.get(actor.memberId)?.kind === "human" && holds(snap, actor, "send", ch);
}

/**
 * Who changes or discards a draft: a holder of send, or its drafter through `claimReaches` (a claim only on its own
 * draft or on the thread its live claim holds). Deliberately stricter than `mayEdit` on messages: a claim never changes
 * a draft written from no claim on a thread it does not hold.
 */
function mayChangeDraft(snap: Snapshot, actor: Actor, d: DraftRow, th: Pick<ThreadRow, "claim_id">, ch: Channel): boolean {
  return maySend(snap, actor, ch) || (d.drafted_by === actor.memberId && claimReaches(actor, th, d.drafted_claim));
}

async function loadDraft(t: Tx | Ctx["sql"], snap: Snapshot, actor: Actor, id: string, lock = false): Promise<{ d: DraftRow; th: ThreadRow; ch: Channel }> {
  const [d] = lock ? await t<DraftRow[]>`select * from email_outbound where id = ${id} for update` : await t<DraftRow[]>`select * from email_outbound where id = ${id}`;
  if (!d) throw notFound("draft");
  const th = await getThread(t, d.thread_id);
  let ch: Channel;
  try {
    ch = channelOf(snap, actor, th);
  } catch {
    throw notFound("draft");
  }
  return { d, th, ch };
}

interface DraftInput { to?: unknown; cc?: unknown; bcc?: unknown; subject?: unknown; body?: unknown; files?: unknown; follow_up?: unknown; follow_up_reply_ends?: unknown }

/** A follow-up check (`followUpSpec`, `followUpAt`) whose refusal is a 422 `bad_follow_up`, never a plain Error (a 500). */
function followUpChecked<T>(check: () => T): T {
  try {
    return check();
  } catch (e) {
    throw invalid("bad_follow_up", (e as Error).message, { invalid: [{ path: "follow_up", message: (e as Error).message }] });
  }
}

/** A follow-up as sent (`1d`, `3d`, `1w`, a date, or none), checked: undefined when the input leaves it as it was. */
const followUpInput = (raw: unknown): string | null | undefined => (raw === undefined ? undefined : followUpChecked(() => followUpSpec(raw)));
const replyEndsInput = (raw: unknown): boolean | undefined => (raw === undefined || raw === null ? undefined : raw !== false && raw !== "false");

function recipients(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? [raw] : null;
  if (!list) throw invalid("bad_address", `${field} is a list of addresses`);
  const { ok, bad } = addressList(list);
  if (bad.length) throw invalid("bad_address", `${field}: not an address: ${bad.slice(0, 5).map((b) => JSON.stringify(b.slice(0, 80))).join(", ")}`, { invalid: bad.map((b) => ({ path: field, message: b.slice(0, 254) })) });
  return ok;
}

/**
 * A body as typed: CRLF line ends (a Windows file, a form post) and the line and paragraph separators (U+2028, U+2029)
 * made `\n`, and one leading byte order mark dropped.
 */
const bodyText = (v: string) => v.replace(/^\ufeff/, "").replace(/\r\n/g, "\n").replace(/[\u2028\u2029]/g, "\n");

/**
 * What a draft may hold. A sender reads it before it goes (`mue email show`, the card), so nothing in it may hide or
 * reorder what they read, or drive their terminal: no controls (C0 but tab and newline, DEL, C1), bidi embeddings,
 * overrides or isolates, zero-width characters (Fable P2-3, P2-14), or tag characters outside an RGI subdivision flag (FI, FP);
 * the 422 names the code point. Plain text in any script, emoji and flags included, stays.
 */
function checkContent(d: { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string }): void {
  if (d.to.length + d.cc.length + d.bcc.length > MAX_RECIPIENTS) throw invalid("too_many_recipients", `at most ${MAX_RECIPIENTS} recipients`);
  if (Buffer.byteLength(d.body) > DRAFT_BODY_MAX) throw invalid("too_large", "a draft's body is at most 256 KB");
  if (d.subject.length > 300 || /[\r\n\t\u2028\u2029]/.test(d.subject)) throw invalid("bad_subject", "a subject is one line of at most 300 characters");
  for (const [field, text] of [["subject", d.subject], ["body", d.body]] as const) {
    const c = hiddenChar(text);
    if (c !== null) {
      const at = `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
      throw invalid("bad_body", `the ${field} holds a control or hidden character (${at}) that a reader would not see`, { invalid: [{ path: field, message: `holds ${at}` }] });
    }
  }
}

/**
 * File IDs a draft carries: files on its own thread only (attachments come from the thread), each named without a
 * hidden character, as its subject and body are (FO): the recipient sees the name.
 */
async function threadFiles(t: Tx | Ctx["sql"], threadId: string, raw: unknown): Promise<string[] | undefined> {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) throw invalid("bad_files", "files is a list of file IDs");
  const ids = [...new Set(raw as string[])];
  if (ids.length > MAX_ATTACHMENTS) throw invalid("bad_files", `a mail carries at most ${MAX_ATTACHMENTS} files`);
  const found = await t<{ id: string; name: string }[]>`select id, name from files where id = any(${ids}) and thread_id = ${threadId}`;
  if (found.length !== ids.length) throw invalid("bad_files", "a draft attaches files already on its thread");
  for (const f of found) {
    const c = hiddenChar(f.name);
    if (c !== null) {
      const at = `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
      throw invalid("bad_files", `the file ${f.id} has a name holding a control or hidden character (${at}) that a reader would not see`, { invalid: [{ path: "files", message: `${f.id} holds ${at}` }] });
    }
  }
  return ids;
}

/**
 * A run's draft text, with the secrets its claim was given replaced by their names (as its posts are, work.ts). Its
 * recipients cannot be scrubbed into another address: one holding such a secret is refused.
 */
async function scrubbed(ctx: Ctx, actor: Actor, input: DraftInput): Promise<DraftInput> {
  if (!actor.claimId) return input;
  const scrub = (v: unknown) => (typeof v === "string" ? scrubForClaim(ctx, actor.claimId, v) : v);
  for (const field of ["to", "cc", "bcc"] as const) {
    const v = input[field];
    for (const a of Array.isArray(v) ? v : [v]) {
      if (typeof a === "string" && (await scrub(a)) !== a) throw invalid("bad_address", `${field}: an address holds a secret this run was given`, { invalid: [{ path: field, message: "holds a secret" }] });
    }
  }
  return { ...input, subject: await scrub(input.subject), body: await scrub(input.body) };
}

/**
 * Create a draft on a thread: recipients default to the last participant's address (never a sender flagged not on the
 * thread), subject and threading headers to the last participant mail's own.
 */
export async function createDraft(ctx: Ctx, actor: Actor, threadId: string, raw: DraftInput, also?: (t: Tx, snap: Snapshot) => Promise<void>): Promise<DraftView> {
  const input = await scrubbed(ctx, actor, raw);
  const followUp = followUpInput(input.follow_up);
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const th = await getThread(t, threadId, true);
    const ch = channelOf(snap, actor, th);
    if (!(await mayDraft(t, snap, actor, th, ch))) throw forbidden("you may not reply here, so you may not draft mail here");
    // In the same transaction (a chase marks its follow-up chased only if its nudge is drafted).
    await also?.(t, snap);
    const address = await threadAddress(t, snap, th, ch);
    if (!address) throw noAddress(snap, ch);
    const [last] = await t<{ from_addr: string; subject: string; message_id_header: string; direction: string }[]>`
      select from_addr, subject, message_id_header, direction from email_messages where thread_id = ${th.id} and not not_participant order by created_at desc limit 1`;
    const [lastIn] = await t<{ from_addr: string }[]>`
      select from_addr from email_messages where thread_id = ${th.id} and direction = 'in' and not not_participant order by created_at desc limit 1`;
    const refs = (await t<{ message_id_header: string }[]>`select message_id_header from email_messages where thread_id = ${th.id} order by created_at desc limit 20`).map((r) => r.message_id_header).reverse();
    const d = {
      to: recipients(input.to, "to") ?? (lastIn ? [lastIn.from_addr] : []),
      cc: recipients(input.cc, "cc") ?? [],
      bcc: recipients(input.bcc, "bcc") ?? [],
      subject: typeof input.subject === "string" ? input.subject.trim() : last ? (/^re:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`).slice(0, 300) : th.title.slice(0, 300),
      body: typeof input.body === "string" ? bodyText(input.body) : "",
    };
    if (!d.body.trim()) throw invalid("missing_body", "a draft needs a body", { missing: ["body"] });
    checkContent(d);
    const files = (await threadFiles(t, th.id, input.files)) ?? [];
    const id = newId("eo");
    await t`insert into email_outbound (id, thread_id, address, to_addrs, cc_addrs, bcc_addrs, subject, body, file_ids, in_reply_to, refs, drafted_by, drafted_claim, drafted_untrusted, follow_up, follow_up_reply_ends)
            values (${id}, ${th.id}, ${address}, ${d.to}, ${d.cc}, ${d.bcc}, ${d.subject}, ${d.body}, ${files}, ${last?.message_id_header ?? null}, ${refs}, ${actor.memberId},
                    ${actor.claimId ?? actor.leadWake ?? null}, ${!!actor.untrusted}, ${followUp ?? null}, ${replyEndsInput(input.follow_up_reply_ends) ?? true})`;
    await emit(t, { kind: "email.drafted", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, claim_id: actor.claimId ?? null, payload: { draft_id: id } });
    return draftView(t, snap, actor, id);
  });
}

/** Change a draft (its drafter, or a holder of send): it goes back to `draft`, its revision moves on. */
export async function editDraft(ctx: Ctx, actor: Actor, id: string, raw: DraftInput & { revision?: unknown }): Promise<DraftView> {
  const input = { ...raw, ...(await scrubbed(ctx, actor, raw)) };
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const { d, th, ch } = await loadDraft(t, snap, actor, id, true);
    if (!mayChangeDraft(snap, actor, d, th, ch)) throw forbidden(d.drafted_by === actor.memberId ? "a run changes a draft from the claim that wrote it or a live claim on its thread" : "a draft is changed by its drafter or by someone who may send it");
    if (d.drafted_by === actor.memberId && !(await mayDraft(t, snap, actor, th, ch)) && !maySend(snap, actor, ch)) throw forbidden("you may no longer reply here");
    if (d.state !== "draft" && d.state !== "send_requested") throw conflict("draft_closed", `this draft is ${d.state}`);
    if (input.revision !== undefined && Number(input.revision) !== d.revision) throw conflict("draft_changed", `the draft is at revision ${d.revision}`);
    const next = {
      to: recipients(input.to, "to") ?? d.to_addrs, cc: recipients(input.cc, "cc") ?? d.cc_addrs, bcc: recipients(input.bcc, "bcc") ?? d.bcc_addrs,
      subject: typeof input.subject === "string" ? input.subject.trim() : d.subject, body: typeof input.body === "string" ? bodyText(input.body) : d.body,
    };
    if (!next.body.trim()) throw invalid("missing_body", "a draft needs a body", { missing: ["body"] });
    checkContent(next);
    const files = (await threadFiles(t, th.id, input.files)) ?? d.file_ids;
    const followUp = followUpInput(input.follow_up);
    // An untrusted run's change marks the draft for good (one way, like the thread's taint).
    await t`update email_outbound set to_addrs = ${next.to}, cc_addrs = ${next.cc}, bcc_addrs = ${next.bcc}, subject = ${next.subject}, body = ${next.body}, file_ids = ${files},
              follow_up = ${followUp === undefined ? d.follow_up : followUp}, follow_up_reply_ends = ${replyEndsInput(input.follow_up_reply_ends) ?? d.follow_up_reply_ends},
              drafted_untrusted = drafted_untrusted or ${!!actor.untrusted},
              state = 'draft', requested_by = null, requested_of = null, revision = revision + 1, updated_at = now() where id = ${id}`;
    await emit(t, { kind: "email.edited", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { draft_id: id, revision: d.revision + 1 } });
    return draftView(t, snap, actor, id);
  });
}

/** Ask for a draft to be sent: anyone who may draft there. Named: a person who may send it; else whoever may. */
export async function requestSend(ctx: Ctx, actor: Actor, id: string, of?: string | null): Promise<DraftView> {
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const { d, th, ch } = await loadDraft(t, snap, actor, id, true);
    if (!(await mayDraft(t, snap, actor, th, ch))) throw forbidden("you may not reply here");
    if (!claimReaches(actor, th, d.drafted_claim)) throw forbidden("a run asks to send a draft from the claim that wrote it or a live claim on its thread");
    if (d.state !== "draft" && d.state !== "send_requested") throw conflict("draft_closed", `this draft is ${d.state}`);
    let to: string | null = null;
    if (of) {
      to = snap.byHandle.get(of.replace(/^@/, "")) ?? null;
      if (!to) throw notFound("member");
      if (!maySend(snap, { memberId: to, sessionKind: "browser" }, ch)) throw invalid("cannot_send", `@${of.replace(/^@/, "")} does not hold send on #${ch.path}`);
    }
    await t`update email_outbound set state = 'send_requested', requested_by = ${actor.memberId}, requested_of = ${to}, updated_at = now() where id = ${id}`;
    await emit(t, { kind: "email.send_requested", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { draft_id: id, of: to } });
    return draftView(t, snap, actor, id);
  });
}

/**
 * Send a draft (§5.9, §5.10): the gate, checked in the same transaction as `→ approved`; the revision the sender read is
 * required (a draft changed since is refused, never sent blind); suppressed recipients refuse with why; recipients the
 * thread never mailed with need `allow_new_recipients`. The headers the transport composes from, and the thread's trust
 * its `external` record carries (untrusted when an untrusted run wrote the draft), are fixed here, so the transport never
 * reads the thread.
 */
export async function sendDraft(ctx: Ctx, actor: Actor, id: string, input: { allow_new_recipients?: unknown; revision?: unknown; follow_up?: unknown; follow_up_reply_ends?: unknown } = {}): Promise<DraftView> {
  const followUpGiven = followUpInput(input.follow_up);
  const view = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    const { d, th, ch } = await loadDraft(t, snap, actor, id, true);
    if (!maySend(snap, actor, ch)) {
      throw new Problem(403, "forbidden", `sending mail from #${ch.path} needs its send grant, used by a person in their own session`, {
        hint: "Agents and leads draft and ask (mue email request-send); a person holding send sends.",
      });
    }
    if (d.state !== "draft" && d.state !== "send_requested") throw conflict("draft_closed", `this draft is ${d.state}`);
    if (input.revision === undefined || input.revision === null || input.revision === "") {
      throw invalid("missing_revision", "send names the revision you read (mue email show <draft>)", { missing: ["revision"] });
    }
    if (Number(input.revision) !== d.revision) throw conflict("draft_changed", `the draft is at revision ${d.revision}; read it again (mue email show ${d.id})`);
    const setup = snap.email;
    const route = setup && routeFor(setup.routes, d.address)?.route;
    if (!setup || !route || route.channel !== ch.id) throw conflict("no_email_address", `${d.address} no longer routes to #${ch.path}`);
    const all = [...d.to_addrs, ...d.cc_addrs, ...d.bcc_addrs];
    if (!d.to_addrs.length) throw invalid("no_recipients", "a mail needs at least one To address");
    const suppressed = await t<{ address: string; reason: string }[]>`select address, reason from email_suppressions where address = any(${all})`;
    if (suppressed.length) throw conflict("suppressed", `not sent: ${suppressed.map((s) => `${s.address} (${s.reason.replace("_", " ")})`).join(", ")} must not be mailed`);
    const known = await correspondents(t, th.id);
    const fresh = all.filter((a) => !known.includes(a));
    if (fresh.length && input.allow_new_recipients !== true) {
      throw conflict("new_recipients", `this mail adds ${fresh.length} new recipient${fresh.length === 1 ? "" : "s"}: ${fresh.join(", ")}`, { hint: "Check them, then send with allow_new_recipients (mue email send --allow-new-recipients)." });
    }
    const name = route.display_name;
    const from = fullAddress(setup, d.address);
    // P2a: the follow-up the sender chose (or the draft's own), its date fixed now; the thread waits once it is sent.
    const followUp = followUpGiven === undefined ? d.follow_up : followUpGiven;
    const followUpDue = followUp ? followUpChecked(() => followUpAt(followUp, new Date())) : null;
    const replyEnds = replyEndsInput(input.follow_up_reply_ends) ?? d.follow_up_reply_ends;
    // A person's mail (E6): replies go to From (no `+token` Reply-To) and the Message-ID names nothing internal.
    const r = await t`update email_outbound set state = 'approved', approved_by = ${actor.memberId}, updated_at = now(), next_attempt_at = now(),
                        follow_up = ${followUp}, follow_up_reply_ends = ${replyEnds}, follow_up_at = ${followUpDue}, follow_up_by = ${followUpDue ? actor.memberId : null},
                        follow_up_state = ${followUpDue ? "pending" : null}, follow_up_changed_at = ${followUpDue ? new Date() : null},
                        from_header = ${name ? `"${name}" <${from}>` : from},
                        reply_to = null, message_id_header = ${`${crypto.randomUUID()}@${setup.domain}`}, trust = ${d.drafted_untrusted || th.trust === "untrusted" ? "untrusted" : "trusted"}
                      where id = ${id} and state = ${d.state} and revision = ${d.revision} returning 1`;
    if (!r.length) throw conflict("draft_changed", "the draft changed; look again");
    // Everyone a person mails joins the contact book (the new-recipient check above stays the thread's own history).
    for (const a of all) await addContact(t, a, "", th.id);
    await emit(t, { kind: "email.approved", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { draft_id: id, new_recipients: fresh, follow_up_at: followUpDue } });
    return draftView(t, snap, actor, id);
  });
  // Drained now, like the telemetry emitter's wake; the ops tick retries what this misses.
  void sendSoon(ctx);
  return view;
}

let draining: Promise<unknown> | null = null;
/** One drain at a time on this node, right after a send commits; it ends within the tick's budget whatever happens. */
export function sendSoon(ctx: Ctx): Promise<unknown> {
  draining ??= within((async () => {
    const p = await provider(ctx, await active(ctx));
    if (p) await drain(ctx, p, 25, Date.now() + TICK_MS);
    await noticeFailures(ctx);
    await startFollowUps(ctx);
  })(), "email drain", TICK_MS).catch((e: unknown) => console.error("email drain", e instanceof Error ? e.message : e)).finally(() => {
    draining = null;
  });
  return draining;
}

/**
 * Tell each failed mail's thread, once: a system event saying why (no retry action: the mail may have gone), and
 * `email.failed`. Outside the wall: the drain only moves rows to `failed`; this reads them and writes the thread.
 */
export async function noticeFailures(ctx: Ctx): Promise<number> {
  const rows = await ctx.sql<{ id: string }[]>`select id from email_outbound where state = 'failed' and failure_noticed_at is null order by updated_at limit 50`;
  let n = 0;
  for (const { id } of rows) {
    await tx(ctx.sql, async (t) => {
      // A mail that was not sent sets no follow-up.
      const [d] = await t<DraftRow[]>`update email_outbound set failure_noticed_at = now(), follow_up_state = case when follow_up_state = 'pending' then null else follow_up_state end
                                      where id = ${id} and state = 'failed' and failure_noticed_at is null returning *`;
      if (!d) return;
      const th = await getThread(t, d.thread_id, true);
      // SES's or the remote's words, one short line in a trusted event.
      const text = `Email to ${oneLine(d.to_addrs.join(", "), 200) || "(nobody)"} was not sent: ${oneLine(d.error ?? "", 200) || "it failed"}.`;
      const mid = await insertMessage(t, th, { kind: "system", id: null, via: "email" }, text, "event", "trusted");
      await emit(t, { kind: "message.posted", thread_id: th.id, channel_id: th.channel_id, via: "email", payload: { message_id: mid } });
      await emit(t, { kind: "email.failed", thread_id: th.id, channel_id: th.channel_id, via: "email", payload: { draft_id: d.id, error: d.error } });
      n++;
    });
  }
  if (n) ctx.wake("message");
  return n;
}

/** Discard a draft not yet sent: its drafter or a holder of send. */
export async function discardDraft(ctx: Ctx, actor: Actor, id: string): Promise<DraftView> {
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const { d, th, ch } = await loadDraft(t, snap, actor, id, true);
    if (!mayChangeDraft(snap, actor, d, th, ch)) throw forbidden(d.drafted_by === actor.memberId ? "a run discards a draft from the claim that wrote it or a live claim on its thread" : "a draft is discarded by its drafter or by someone who may send it");
    if (!["draft", "send_requested", "approved", "failed"].includes(d.state)) throw conflict("draft_closed", `this draft is ${d.state}`);
    const r = await t`update email_outbound set state = 'discarded', discarded_by = ${actor.memberId}, follow_up_state = null, updated_at = now() where id = ${id} and state = ${d.state} returning 1`;
    if (!r.length) throw conflict("draft_changed", "the draft changed; look again");
    await emit(t, { kind: "email.discarded", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { draft_id: id } });
    return draftView(t, snap, actor, id);
  });
}

export interface DraftView {
  id: string; thread_id: string; address: string; state: string; to: string[]; cc: string[]; bcc: string[]; subject: string; body: string; files: string[];
  /** An untrusted run (a claim on an untrusted thread) wrote or changed it. */
  drafted_untrusted: boolean;
  revision: number; drafted_by: string; requested_by: string | null; requested_of: string | null; approved_by: string | null; error: string | null;
  new_recipients: string[]; suppressed: { address: string; reason: string }[]; can_edit: boolean; can_send: boolean; can_discard: boolean;
  created_at: Date; updated_at: Date; sent_at: Date | null;
  /** P2a: who may reject it (a holder of send, while it is asked to send), who discarded it, and its sent record. */
  can_reject: boolean; discarded_by: string | null; external_message_id: string | null;
  /** The follow-up it carries (`1d`, `3d`, `1w`, a date) and, once sent, when it is due, who set it and where it stands. */
  follow_up: string | null; follow_up_reply_ends: boolean; follow_up_at: Date | null; follow_up_by: string | null; follow_up_state: FollowUpState | null; follow_up_changed_at: Date | null;
}

const handleOf = (snap: Snapshot, id: string | null) => (id ? snap.members.get(id)?.handle ?? id : null);

async function draftView(q: Tx | Ctx["sql"], snap: Snapshot, actor: Actor, id: string): Promise<DraftView> {
  const [d] = await q<DraftRow[]>`select * from email_outbound where id = ${id}`;
  return (await draftViews(q, snap, actor, [d!]))[0]!;
}

async function draftViews(q: Tx | Ctx["sql"], snap: Snapshot, actor: Actor, rows: DraftRow[]): Promise<DraftView[]> {
  const out: DraftView[] = [];
  const known = new Map<string, string[]>();
  for (const d of rows) {
    const [th] = await q<ThreadRow[]>`select * from threads where id = ${d.thread_id}`;
    const ch = th ? snap.channels.get(th.channel_id) : undefined;
    if (!known.has(d.thread_id)) known.set(d.thread_id, await correspondents(q, d.thread_id));
    const all = [...d.to_addrs, ...d.cc_addrs, ...d.bcc_addrs];
    const open = d.state === "draft" || d.state === "send_requested";
    const sender = !!ch && maySend(snap, actor, ch);
    const changes = !!ch && !!th && mayChangeDraft(snap, actor, d, th, ch);
    const suppressed = open && all.length ? await q<{ address: string; reason: string }[]>`select address, reason from email_suppressions where address = any(${all})` : [];
    out.push({
      id: d.id, thread_id: d.thread_id, address: d.address, state: d.state, to: d.to_addrs, cc: d.cc_addrs, bcc: d.bcc_addrs, subject: d.subject, body: d.body, files: d.file_ids,
      drafted_untrusted: d.drafted_untrusted, revision: d.revision, drafted_by: handleOf(snap, d.drafted_by)!, requested_by: handleOf(snap, d.requested_by), requested_of: handleOf(snap, d.requested_of),
      approved_by: handleOf(snap, d.approved_by), error: d.error, new_recipients: all.filter((a) => !known.get(d.thread_id)!.includes(a)), suppressed: [...suppressed],
      can_edit: open && changes, can_send: open && sender, can_discard: (open || d.state === "approved" || d.state === "failed") && changes,
      created_at: d.created_at, updated_at: d.updated_at, sent_at: d.sent_at,
      can_reject: d.state === "send_requested" && sender, discarded_by: handleOf(snap, d.discarded_by), external_message_id: d.external_message_id,
      follow_up: d.follow_up, follow_up_reply_ends: d.follow_up_reply_ends, follow_up_at: d.follow_up_at, follow_up_by: handleOf(snap, d.follow_up_by), follow_up_state: d.follow_up_state,
      follow_up_changed_at: d.follow_up_changed_at,
    });
  }
  return out;
}

/** One draft as its thread's readers see it (`mue email show`): what a sender reads before naming its revision. */
export async function getDraft(ctx: Ctx, actor: Actor, id: string): Promise<DraftView & { file_names: Record<string, string> }> {
  const snap = await active(ctx);
  const { d } = await loadDraft(ctx.sql, snap, actor, id);
  const files = d.file_ids.length ? await ctx.sql<{ id: string; name: string }[]>`select id, name from files where id = any(${d.file_ids})` : [];
  return { ...(await draftView(ctx.sql, snap, actor, id)), file_names: Object.fromEntries(files.map((f) => [f.id, f.name])) };
}

/** Drafts on threads the actor can read, newest first (`thread`, `state` narrow it). */
export async function listDrafts(ctx: Ctx, actor: Actor, q: { thread?: string; state?: string } = {}): Promise<DraftView[]> {
  const snap = await active(ctx);
  if (q.thread) channelOf(snap, actor, await getThread(ctx.sql, q.thread));
  const states = ["draft", "send_requested", "approved", "sending", "sent", "failed", "discarded"];
  if (q.state && q.state !== "open" && !states.includes(q.state)) throw invalid("bad_state", `state is open or one of ${states.join(", ")}`);
  const readable = [...snap.channels.values()].filter((c) => can(snap, actor, "read", c)).map((c) => c.id);
  const rows = await ctx.sql<DraftRow[]>`
    select o.* from email_outbound o join threads t on t.id = o.thread_id
    where t.channel_id = any(${readable}) ${q.thread ? ctx.sql`and o.thread_id = ${q.thread}` : ctx.sql``}
      ${q.state === "open" ? ctx.sql`and o.state in ('draft','send_requested','approved','sending')` : q.state ? ctx.sql`and o.state = ${q.state}` : ctx.sql``}
    order by o.created_at desc limit 200`;
  return draftViews(ctx.sql, snap, actor, rows);
}


// ---- P2a: reject, follow-ups, mail reopening a settled thread, mail joining the contact book --------------------------------------

/**
 * Reject a draft asked to be sent: the compare-and-set `send_requested → draft` (no `rejected` state), open only to a
 * person who could have sent it; their reason is posted on the thread, for its drafter.
 */
export async function rejectDraft(ctx: Ctx, actor: Actor, id: string, input: { reason?: unknown; revision?: unknown } = {}): Promise<DraftView> {
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason) throw invalid("missing_reason", "say why it is rejected: the reason is posted on the thread", { missing: ["reason"] });
  if (reason.length > 2000) throw invalid("too_large", "a reason is at most 2,000 characters");
  const view = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const { d, th, ch } = await loadDraft(t, snap, actor, id, true);
    if (!maySend(snap, actor, ch)) throw forbidden(`rejecting a send request on #${ch.path} needs its send grant, used by a person in their own session`);
    if (d.state !== "send_requested") throw conflict("draft_closed", `this draft is ${d.state}, not asked to send`);
    if (input.revision !== undefined && input.revision !== null && input.revision !== "" && Number(input.revision) !== d.revision) {
      throw conflict("draft_changed", `the draft is at revision ${d.revision}; read it again (mue email show ${d.id})`);
    }
    const r = await t`update email_outbound set state = 'draft', requested_by = null, requested_of = null, updated_at = now()
                      where id = ${id} and state = 'send_requested' and revision = ${d.revision} returning 1`;
    if (!r.length) throw conflict("draft_changed", "the draft changed; look again");
    const th2 = await getThread(t, th.id, true);
    const text = `Rejected sending the email draft ${d.id} (revision ${d.revision}, drafted by @${handleOf(snap, d.drafted_by)}): ${reason}`;
    const mid = await insertMessage(t, th2, { kind: "member", id: actor.memberId, claimId: null, via: null }, text, "post", "trusted");
    await emit(t, { kind: "message.posted", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { message_id: mid } });
    await emit(t, { kind: "email.rejected", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { draft_id: id, revision: d.revision } });
    return draftView(t, snap, actor, id);
  });
  ctx.wake("message");
  return view;
}

/** The open system wait a follow-up keeps on its thread: Mue's own `wait`, which the deadline sweep returns to ready. */
async function followUpWait(t: Tx, threadId: string): Promise<{ id: string; draft: string } | null> {
  const [q] = await t<{ id: string; draft: string }[]>`
    select id, action->>'email_follow_up' draft from questions
    where thread_id = ${threadId} and blocking and answered_at is null and pattern = 'wait' and action->>'email_follow_up' is not null for update`;
  return q ?? null;
}

/**
 * A sent mail's follow-up makes its thread wait until the date (Mue's waiting state, never a new one): a ready thread,
 * or one its setter holds with their own person claim (the claim ends; they take it again when it is back). Anyone
 * else's claim (an agent's run, another person) keeps the thread claimed, and a thread waiting on something else, blocked
 * or done keeps its state: the follow-up is recorded either way and still comes due.
 */
async function holdThread(ctx: Ctx, t: Tx, th: ThreadRow, d: Pick<DraftRow, "id" | "follow_up_at" | "follow_up_by">): Promise<boolean> {
  const action = t.json({ resume: false, email_follow_up: d.id });
  const q = await followUpWait(t, th.id);
  if (th.state === "waiting" && q) {
    await t`update questions set deadline = ${d.follow_up_at}, action = ${action} where id = ${q.id}`;
    return true;
  }
  if (th.state === "claimed" && th.claim_id) {
    const [c] = await t<{ member_id: string; kind: string }[]>`select member_id, kind from claims where id = ${th.claim_id}`;
    if (!c || c.kind !== "human" || c.member_id !== d.follow_up_by) return false;
    await endClaim(t, th.claim_id, "email_follow_up");
  } else if (th.state !== "ready") return false;
  await t`insert into questions (id, thread_id, from_id, blocking, to_kind, body, pattern, default_exit, deadline, action)
          values (${newId("qn")}, ${th.id}, ${d.follow_up_by}, true, 'system', 'Waiting for a reply by email (a follow-up)', 'wait', ${null}, ${d.follow_up_at}, ${action})`;
  await setState(t, th, "waiting", d.follow_up_by, { reason: "email_follow_up", ctx });
  return true;
}

/**
 * A thread waiting on a follow-up (`draft`'s, or any) back to ready; false when it waits on nothing of email. Its pin is
 * judged on the configuration read here under the shared guard, so a reroute set or lifted meanwhile is seen, or sees the
 * pin (ADR 0023). The thread is locked first, a reroute locks the configuration first: `tx()` retries that deadlock.
 */
async function releaseWait(ctx: Ctx, t: Tx, th: ThreadRow, reason: string, actorId: string | null, draft?: string): Promise<boolean> {
  if (th.state !== "waiting") return false;
  const q = await followUpWait(t, th.id);
  if (!q || (draft && q.draft !== draft)) return false;
  await t`update questions set answered_at = now(), answered_by = ${actorId}, answered_via = 'email' where id = ${q.id}`;
  await setState(t, th, "ready", actorId, { reason });
  await preferLastHost(t, await active(ctx, t, true), th.id);
  return true;
}

/** Sent mail whose follow-up is pending: the thread waits (outside the wall: the drain only marks it `sent`). */
export async function startFollowUps(ctx: Ctx): Promise<number> {
  const rows = await ctx.sql<{ id: string; thread_id: string }[]>`select id, thread_id from email_outbound where state = 'sent' and follow_up_state = 'pending' order by sent_at limit 50`;
  let n = 0;
  for (const r of rows) {
    await tx(ctx.sql, async (t) => {
      const th = await getThread(t, r.thread_id, true);
      const [d] = await t<DraftRow[]>`update email_outbound set follow_up_state = 'waiting', follow_up_changed_at = now()
                                      where id = ${r.id} and state = 'sent' and follow_up_state = 'pending' returning *`;
      if (!d) return;
      const held = await holdThread(ctx, t, th, d);
      await emit(t, { kind: "email.follow_up", thread_id: th.id, channel_id: th.channel_id, actor_id: d.follow_up_by, payload: { draft_id: d.id, until: d.follow_up_at, held } });
      n++;
    });
  }
  if (n) ctx.wake("ready");
  return n;
}

/** Follow-ups past their date with no reply: due, in their setter's Needs me; a thread still waiting on one is ready. */
export async function followUpsDue(ctx: Ctx): Promise<number> {
  const rows = await ctx.sql<{ id: string; thread_id: string }[]>`select id, thread_id from email_outbound where follow_up_state = 'waiting' and follow_up_at <= now() order by follow_up_at limit 100`;
  let n = 0;
  for (const r of rows) {
    await tx(ctx.sql, async (t) => {
      const th = await getThread(t, r.thread_id, true);
      const [d] = await t<DraftRow[]>`update email_outbound set follow_up_state = 'due', follow_up_changed_at = now()
                                      where id = ${r.id} and follow_up_state = 'waiting' and follow_up_at <= now() returning *`;
      if (!d) return;
      await releaseWait(ctx, t, th, "follow_up_due", null, d.id);
      await emit(t, { kind: "email.follow_up_due", thread_id: th.id, channel_id: th.channel_id, payload: { draft_id: d.id, to: d.follow_up_by } });
      n++;
    });
  }
  if (n) ctx.wake("ready");
  return n;
}

/**
 * Mail on a thread (in `post`'s transaction): a correspondent's reply (never a sender flagged not on the thread) ends
 * each follow-up that "a reply ends", and wakes a thread waiting on a follow-up either way (one whose reply does not end
 * it keeps its date, as the composer says).
 */
async function replyArrived(ctx: Ctx, t: Tx, th: ThreadRow, notParticipant: boolean): Promise<void> {
  if (notParticipant) return;
  const ended = await t<{ id: string }[]>`update email_outbound set follow_up_state = 'replied', follow_up_changed_at = now()
    where thread_id = ${th.id} and follow_up_state in ('waiting','due') and follow_up_reply_ends returning id`;
  for (const e of ended) await emit(t, { kind: "email.follow_up_replied", thread_id: th.id, channel_id: th.channel_id, via: "email", payload: { draft_id: e.id } });
  await releaseWait(ctx, t, th, "email_reply", null);
}

/**
 * Mail on a settled thread reopens it (`reopenForMail`: `reopen`'s rules, the system its actor) and tells its owner in
 * Needs me; refused, it stays settled and the owner is told why. Mail from a sender flagged not on the thread never
 * reopens it and tells no one (as it never ends a follow-up): anyone holding a Message-ID of it (or a reply token of mail sent before E6 dropped them) could send it. The event
 * names no sender: what the mail says stays in its fenced message.
 */
async function reopenOnMail(ctx: Ctx, t: Tx, snap: Snapshot, th: ThreadRow, receipt: string, notParticipant: boolean): Promise<void> {
  const refused = notParticipant ? "its sender is not on this thread, so their mail does not reopen it" : await reopenForMail(ctx, t, snap, th);
  const ownerId = notParticipant ? null : await ownerOfLineage(t, th.lineage_id);
  const owner = ownerId && snap.members.get(ownerId)?.kind === "human" ? ownerId : null;
  const who = owner ? `@${handleOf(snap, owner)}` : null;
  const text = refused
    ? `**Mail on a completed thread.** It stays completed: ${refused}.${who ? ` ${who}, its owner, is told in Needs me.` : ""}`
    : `**Reopened by email.** Mail came after this thread was completed, so it is ready again${who ? ` and in the Needs me of ${who}, its owner` : ""}.`;
  const mid = await insertMessage(t, th, { kind: "system", id: null, via: "email" }, text, "event", "trusted");
  await emit(t, { kind: "message.posted", thread_id: th.id, channel_id: th.channel_id, via: "email", payload: { message_id: mid } });
  await t`update email_inbound set reopened = ${!refused}, reopen_refused = ${refused}, notice_to = ${owner} where id = ${receipt}`;
}

/** Who acts on a follow-up (chase, wait, clear): a person in their own session who may reply on its thread. */
function mayFollowUp(snap: Snapshot, actor: Actor, ch: Channel): boolean {
  return ownSession(actor) && actor.sessionKind !== "system" && snap.members.get(actor.memberId)?.kind === "human" && can(snap, actor, "reply", ch);
}

/** A sent mail's follow-up, locked (its thread first, as `post` locks them), in one of `states`. */
async function loadFollowUp(t: Tx, snap: Snapshot, actor: Actor, id: string, states: FollowUpState[]): Promise<{ d: DraftRow; th: ThreadRow; ch: Channel }> {
  const [row] = await t<{ thread_id: string }[]>`select thread_id from email_outbound where id = ${id}`;
  if (!row) throw notFound("draft");
  await getThread(t, row.thread_id, true);
  const { d, th, ch } = await loadDraft(t, snap, actor, id, true);
  if (!mayFollowUp(snap, actor, ch)) throw forbidden("a person who may reply on its thread changes a follow-up, from their own session");
  if (!d.follow_up_state || !states.includes(d.follow_up_state)) {
    throw conflict("no_follow_up", d.follow_up_state ? `its follow-up is ${d.follow_up_state}` : "this mail has no follow-up");
  }
  return { d, th, ch };
}

/** Wait again (Wait 3 more days, Change date): until a new date (`until`) or for a while (`for`, default 3 days). */
export async function waitFollowUp(ctx: Ctx, actor: Actor, id: string, input: { for?: unknown; until?: unknown } = {}): Promise<DraftView> {
  const spec = followUpInput(input.until ?? input.for ?? "3d");
  if (!spec) throw invalid("bad_follow_up", "wait names a date (until) or a while (for: 1d, 3d, 1w)");
  const at = followUpChecked(() => followUpAt(spec, new Date()));
  const view = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const { d, th } = await loadFollowUp(t, snap, actor, id, ["waiting", "due"]);
    await t`update email_outbound set follow_up_state = 'waiting', follow_up_at = ${at}, follow_up_changed_at = now() where id = ${id}`;
    const held = await holdThread(ctx, t, th, { id, follow_up_at: at, follow_up_by: d.follow_up_by });
    await emit(t, { kind: "email.follow_up", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { draft_id: id, until: at, held } });
    return draftView(t, snap, actor, id);
  });
  ctx.wake("ready");
  return view;
}

/** Clear a follow-up (Stop waiting, Clear follow-up): it ends, and a thread waiting on it is ready. */
export async function clearFollowUp(ctx: Ctx, actor: Actor, id: string): Promise<DraftView> {
  const view = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const { th } = await loadFollowUp(t, snap, actor, id, ["pending", "waiting", "due"]);
    await t`update email_outbound set follow_up_state = 'cleared', follow_up_changed_at = now() where id = ${id}`;
    await releaseWait(ctx, t, th, "follow_up_cleared", actor.memberId, id);
    await emit(t, { kind: "email.follow_up_cleared", thread_id: th.id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { draft_id: id } });
    return draftView(t, snap, actor, id);
  });
  ctx.wake("ready");
  return view;
}

/** The nudge a chase drafts: plain words a person reads and edits before it goes. */
const chaseBody = (sentAt: Date | null) =>
  `Hello,\n\nI'm following up on our message${sentAt ? ` of ${sentAt.toISOString().slice(0, 10)}` : ""}. Could you reply when you have a moment?\n\nThank you.`;

/**
 * Chase by email: a nudge draft to the same recipients with a new 3-day follow-up, still sent through the gate; the
 * follow-up it chases ends (`chased`) in the same transaction.
 */
export async function chaseFollowUp(ctx: Ctx, actor: Actor, id: string, input: { body?: unknown } = {}): Promise<DraftView> {
  const [d] = await ctx.sql<DraftRow[]>`select * from email_outbound where id = ${id}`;
  if (!d) throw notFound("draft");
  return createDraft(ctx, actor, d.thread_id, {
    to: d.to_addrs, cc: d.cc_addrs, subject: d.subject, body: typeof input.body === "string" && input.body.trim() ? input.body : chaseBody(d.sent_at),
    follow_up: "3d", follow_up_reply_ends: d.follow_up_reply_ends,
  }, async (t, snap) => {
    await loadFollowUp(t, snap, actor, id, ["waiting", "due"]);
    // A nudge no one can be mailed is a draft that never sends: refuse it rather than leave it on the thread.
    const all = [...d.to_addrs, ...d.cc_addrs];
    const [held] = await t<{ n: number }[]>`select count(distinct address)::int n from email_suppressions where address = any(${all})`;
    if (held!.n >= new Set(all).size) throw conflict("suppressed", "every recipient of this mail is suppressed, so a chase could not be sent: clear the follow-up or wait instead");
    await t`update email_outbound set follow_up_state = 'chased', follow_up_changed_at = now() where id = ${id}`;
    await emit(t, { kind: "email.follow_up_chased", thread_id: d.thread_id, actor_id: actor.memberId, payload: { draft_id: id } });
  });
}

/** Dismiss a Reopened by email card: its addressee only. */
export async function dismissNotice(ctx: Ctx, actor: Actor, receipt: string): Promise<{ dismissed: boolean }> {
  return tx(ctx.sql, async (t) => {
    const [r] = await t<{ thread_id: string; channel_id: string }[]>`update email_inbound set notice_dismissed_at = now()
      where id = ${receipt} and notice_to = ${actor.memberId} and notice_dismissed_at is null returning thread_id, channel_id`;
    if (!r) throw notFound("notice");
    await emit(t, { kind: "email.notice_dismissed", thread_id: r.thread_id, channel_id: r.channel_id, actor_id: actor.memberId, payload: { receipt } });
    return { dismissed: true };
  });
}

/** Into the contact book (contacts.ts, ADR 0024): an address mail added (a sender, a recipient a person sent to); a name only when the book has none yet. */
async function addContact(t: Tx, address: string, name: string, threadId: string): Promise<void> {
  const a = normAddress(address);
  if (!a) return;
  await t`insert into email_contacts (id, address, name, source, thread_id) values (${newId("ec")}, ${a}, ${oneLine(sanitize(name), 120)}, 'thread', ${threadId})
          on conflict (address) do update set name = case when email_contacts.name = '' then excluded.name else email_contacts.name end`;
}

// ---- views: the thread page, Needs me, the Ops setup row ----------------------------------------------------------

/** Who holds send on a channel: the people a Request send may name. */
function senders(snap: Snapshot, ch: Channel): string[] {
  return [...snap.members.values()].filter((m) => m.kind === "human" && maySend(snap, { memberId: m.id, sessionKind: "browser" }, ch)).map((m) => m.handle).sort();
}

/**
 * What the thread page shows of email (the timeline, P2a): its address and From line, who may draft, send and act on a
 * follow-up, the people who hold send, drafts (their follow-ups too), and each mail's facts by message ID.
 */
export async function threadEmail(ctx: Ctx, snap: Snapshot, actor: Actor, th: ThreadRow, ch: Channel) {
  const local = await threadAddress(ctx.sql, snap, th, ch);
  const address = snap.email && local ? fullAddress(snap.email, local) : null;
  const fromName = snap.email && local ? routeFor(snap.email.routes, local)?.route.display_name : null;
  const drafts = await ctx.sql<DraftRow[]>`select * from email_outbound where thread_id = ${th.id} order by created_at`;
  const inbound = await ctx.sql<{ id: string; message_id: string; from_addr: string; not_participant: boolean; subject: string | null; raw_file_id: string | null; reopened: boolean; reopen_refused: string | null; name: string | null }[]>`
    select i.id, i.message_id, i.from_addr, i.not_participant, i.subject, i.raw_file_id, i.reopened, i.reopen_refused, nullif(c.name, '') name
    from email_inbound i left join email_contacts c on c.address = i.from_addr where i.thread_id = ${th.id} and i.message_id is not null`;
  if (!address && !drafts.length && !inbound.length) return null;
  const views = await draftViews(ctx.sql, snap, actor, drafts);
  const [root] = await ctx.sql<{ id: string }[]>`select id from messages where thread_id = ${th.id} and kind = 'root'`;
  const starter = inbound.find((r) => r.message_id === root?.id);
  const names = await namesFor(ctx.sql, snap, actor, [...new Set(drafts.flatMap((d) => [...d.to_addrs, ...d.cc_addrs, ...d.bcc_addrs]))]);
  return {
    address,
    /** The From line as the composer shows it: the display name and the address. */
    from: address ? (fromName ? `${fromName} <${address}>` : address) : null,
    /** The sender of the mail that started the thread (its byline), when one did, and the book's name for them. */
    started_by: starter?.from_addr ?? null,
    started_by_name: starter?.name ?? null,
    /** Whether this reader may use Rolodex, so a sender's name opens who they are (ADR 0024). */
    can_rolodex: mayReadContacts(snap, actor),
    can_draft: !!address && (await mayDraft(ctx.sql, snap, actor, th, ch)),
    can_send: !!address && maySend(snap, actor, ch),
    can_follow_up: mayFollowUp(snap, actor, ch),
    /** People who hold send here: whom Request send may name. */
    senders: address ? senders(snap, ch) : [],
    correspondents: await correspondents(ctx.sql, th.id),
    /** Names the contact book has for the addresses on this thread's drafts. */
    names: Object.fromEntries(names),
    drafts: views,
    /** By message ID: an inbound mail's sender (and the book's name for them), its subject, its raw `.eml`, whether it reopened the thread. */
    inbound: Object.fromEntries(inbound.map((r) => [r.message_id, {
      receipt: r.id, from: r.from_addr, name: r.name, not_participant: r.not_participant, subject: r.subject ?? "", eml: r.raw_file_id, reopened: r.reopened, reopen_refused: r.reopen_refused,
    }])),
    /** By message ID: who an `external` message was emailed to, and the draft it was (its follow-up too). */
    sent: Object.fromEntries(views.filter((d) => d.external_message_id).map((d) => [d.external_message_id!, {
      to: d.to, cc: d.cc, bcc: d.bcc, draft_id: d.id, subject: d.subject, drafted_by: d.drafted_by, approved_by: d.approved_by, revision: d.revision,
      follow_up_at: d.follow_up_at, follow_up_state: d.follow_up_state, follow_up_by: d.follow_up_by, follow_up_reply_ends: d.follow_up_reply_ends,
    }])),
  };
}

const SNIPPET = 600;

/**
 * Needs me's Email section (P2a): drafts asked to be sent that this person may send (Send email), follow-ups they set
 * that came due without a reply (Follow-up due), and threads mail reopened that they own (Reopened by email); and,
 * not counted, the follow-ups still waiting (out of Needs me until their date).
 */
export async function emailNeeds(ctx: Ctx, snap: Snapshot, actor: Actor) {
  const none = { send: [], follow_ups: [], reopened: [], waiting: [] };
  if (snap.members.get(actor.memberId)?.kind !== "human" || !ownSession(actor)) return none;
  const readable = (channelId: string) => {
    const ch = snap.channels.get(channelId);
    return ch && can(snap, actor, "read", ch) ? ch : null;
  };
  const asked = await ctx.sql<(DraftRow & { title: string; channel_id: string })[]>`
    select o.*, t.title, t.channel_id from email_outbound o join threads t on t.id = o.thread_id
    where o.state = 'send_requested' and (o.requested_of is null or o.requested_of = ${actor.memberId}) order by o.updated_at desc limit 50`;
  const sendable = asked.filter((r) => {
    const ch = readable(r.channel_id);
    return !!ch && maySend(snap, actor, ch);
  });
  const views = new Map((await draftViews(ctx.sql, snap, actor, sendable)).map((v) => [v.id, v]));
  const fileNames = new Map((await ctx.sql<{ id: string; name: string }[]>`select id, name from files where id = any(${sendable.flatMap((r) => r.file_ids)})`).map((f) => [f.id, f.name]));
  const send = sendable.map((r) => {
    const v = views.get(r.id)!;
    const ch = snap.channels.get(r.channel_id)!;
    return {
      draft_id: r.id, thread_id: r.thread_id, title: r.title, channel_path: ch.path, from: snap.email ? fullAddress(snap.email, r.address) : r.address,
      to: r.to_addrs, cc: r.cc_addrs, bcc: r.bcc_addrs, new_recipients: v.new_recipients, suppressed: v.suppressed, subject: r.subject, files: r.file_ids.map((f) => fileNames.get(f) ?? f),
      snippet: r.body.slice(0, SNIPPET), revision: r.revision, drafted_by: v.drafted_by, drafted_untrusted: r.drafted_untrusted, requested_by: handleOf(snap, r.requested_by),
      follow_up: r.follow_up, follow_up_reply_ends: r.follow_up_reply_ends, at: r.updated_at,
    };
  });
  const mine = await ctx.sql<(DraftRow & { title: string; channel_id: string; thread_state: string })[]>`
    select o.*, t.title, t.channel_id, t.state thread_state from email_outbound o join threads t on t.id = o.thread_id
    where o.follow_up_by = ${actor.memberId} and o.follow_up_state in ('waiting','due') order by o.follow_up_at limit 100`;
  const followUp = (r: (typeof mine)[number]) => ({
    draft_id: r.id, thread_id: r.thread_id, title: r.title, channel_path: snap.channels.get(r.channel_id)!.path, thread_state: r.thread_state, to: r.to_addrs, cc: r.cc_addrs,
    subject: r.subject, snippet: r.body.slice(0, SNIPPET), sent_at: r.sent_at, due_at: r.follow_up_at, reply_ends: r.follow_up_reply_ends,
  });
  const reopened = await ctx.sql<{ id: string; thread_id: string; title: string; channel_id: string; thread_state: string; from_addr: string; subject: string | null; reopened: boolean; reopen_refused: string | null; body: string; created_at: Date }[]>`
    select i.id, i.thread_id, t.title, t.channel_id, t.state thread_state, i.from_addr, i.subject, i.reopened, i.reopen_refused, m.body, i.created_at
    from email_inbound i join threads t on t.id = i.thread_id join messages m on m.id = i.message_id
    where i.notice_to = ${actor.memberId} and i.notice_dismissed_at is null order by i.created_at desc limit 50`;
  return {
    send,
    follow_ups: mine.filter((r) => r.follow_up_state === "due" && readable(r.channel_id)).map(followUp),
    reopened: reopened.filter((r) => readable(r.channel_id)).map((r) => ({
      // The mail as its thread stores it: the fenced projection, untrusted (the page shows it fenced, never as markdown).
      receipt: r.id, thread_id: r.thread_id, title: r.title, channel_path: snap.channels.get(r.channel_id)!.path, thread_state: r.thread_state, from: r.from_addr,
      subject: r.subject ?? "", reopened: r.reopened, refused: r.reopen_refused, text: r.body, at: r.created_at,
    })),
    waiting: mine.filter((r) => r.follow_up_state === "waiting" && readable(r.channel_id)).map(followUp),
  };
}

/** A channel's rows (P2a chips): unsent drafts, a follow-up waiting or due, and a reopen by mail still in its owner's Needs me. */
export async function rowEmail(ctx: Ctx, ids: string[]): Promise<Map<string, { drafts: number; follow_up: { state: string; at: Date } | null; reopened: boolean }>> {
  if (!ids.length) return new Map();
  const rows = await ctx.sql<{ thread_id: string; drafts: number; fu_state: string | null; fu_at: Date | null; reopened: boolean }[]>`
    select i.id thread_id,
      (select count(*)::int from email_outbound o where o.thread_id = i.id and o.state in ('draft','send_requested','approved','sending','failed')) drafts,
      f.follow_up_state fu_state, f.follow_up_at fu_at,
      exists(select 1 from email_inbound r where r.thread_id = i.id and r.reopened and r.notice_dismissed_at is null) reopened
    from unnest(${ids}::text[]) i(id)
      left join lateral (select follow_up_state, follow_up_at from email_outbound o where o.thread_id = i.id and o.follow_up_state in ('waiting','due')
                         order by (o.follow_up_state = 'due') desc, o.follow_up_at limit 1) f on true`;
  return new Map(rows.filter((r) => r.drafts || r.fu_state || r.reopened).map((r) => [r.thread_id, {
    drafts: r.drafts, follow_up: r.fu_state ? { state: r.fu_state, at: r.fu_at! } : null, reopened: r.reopened,
  }]));
}

/**
 * Whether SNS reaches Mue (admins): per topic, when Mue confirmed its subscription and the last notification it recorded
 * (a mail or an event); and how many mails wait under the staging prefix (more than a few: notifications are not
 * arriving, or ingest is failing).
 */
async function delivery(ctx: Ctx, snap: Snapshot) {
  const s = snap.email!;
  const confirmed = new Map((await ctx.sql<{ topic: string; at: Date }[]>`
    select payload->>'topic' topic, max(created_at) at from events where kind = 'email.subscription_confirmed' and payload->>'topic' = any(${[s.inbound_topic, s.events_topic]}) group by 1`).map((r) => [r.topic, r.at]));
  const [inbound] = await ctx.sql<{ at: Date | null }[]>`select max(created_at) at from email_inbound`;
  const [events] = await ctx.sql<{ at: Date | null }[]>`select max(created_at) at from email_events`;
  let staged: { count: number; more: boolean } | { error: string };
  try {
    const p = (await provider(ctx, snap))!;
    const list = await p.list(1000);
    staged = { count: list.length, more: list.length >= 1000 };
  } catch (e) {
    staged = { error: e instanceof Error ? e.message : String(e) };
  }
  return {
    topics: [
      { topic: "inbound", arn: s.inbound_topic, confirmed_at: confirmed.get(s.inbound_topic) ?? null, last_notification_at: inbound?.at ?? null },
      { topic: "events", arn: s.events_topic, confirmed_at: confirmed.get(s.events_topic) ?? null, last_notification_at: events?.at ?? null },
    ],
    staged,
  };
}

/**
 * One domain's routing table as the viewer may see it (ADR 0021): routes to channels they cannot read are left out. In
 * precedence order: exact addresses, patterns (longest literal part first), the catch-all.
 */
function routeTable(snap: Snapshot, actor: Actor, s: EmailSetup, mailThreads: { channel_id: string; id: string; title: string; n: number }[]) {
  const t = s.routes;
  const routes = [...t.exact.values(), ...t.patterns, ...(t.catchAll ? [t.catchAll] : [])].flatMap((r) => {
    const ch = snap.channels.get(r.channel);
    if (!ch || !can(snap, actor, "read", ch)) return [];
    const threads = mailThreads.filter((m) => m.channel_id === r.channel);
    return [{
      kind: r.kind, match: r.match, address: `${r.match}@${s.inbound}`, at: r.kind === "exact" && t.legacy ? `${ch.file} ops.email` : r.at, channel: ch.path,
      display_name: r.display_name, senders: r.senders, primary: r.kind === "exact" && primaryOf(t, r.channel) === r.match, can_send: maySend(snap, actor, ch),
      mail_threads: threads[0]?.n ?? 0, threads: threads.map((m) => ({ id: m.id, title: m.title })),
    }];
  });
  return { domain: s.domain, inbound: s.inbound, file: t.file, legacy: t.legacy, routes };
}

/**
 * `GET /v1/email`: the setup, its routing table per domain as the viewer may see it, the DNS records it needs; admins
 * also see quarantine and whether channels still bind addresses the pre-routing way (`move`, mue email move-routes).
 */
export async function emailStatus(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const s = snap.email;
  if (!s) return { configured: false, domains: [], move: false, reserved: [] as string[], dns: [] as { type: string; name: string; value: string; why: string }[], quarantine: null, suppressions: null, topics: null, staged: null, queues: null, receipts: null };
  // Per route (P2a): how many of its channel's threads have mail, and the latest few, to open them from Ops.
  const mailThreads = await ctx.sql<{ channel_id: string; id: string; title: string; n: number }[]>`
    select x.channel_id, x.id, x.title, x.n from (
      select t.channel_id, t.id, t.title, count(*) over (partition by t.channel_id)::int n, row_number() over (partition by t.channel_id order by max(e.created_at) desc) k
      from email_messages e join threads t on t.id = e.thread_id where e.channel_id = t.channel_id group by t.channel_id, t.id, t.title
    ) x where x.k <= 3`;
  const domains = [routeTable(snap, actor, s, mailThreads)];
  const admin = adminActor(snap, actor);
  const quarantine = admin ? {
    counts: Object.fromEntries((await ctx.sql<{ disposition: string; n: number }[]>`select disposition, count(*)::int n from email_inbound where disposition <> 'posted' group by disposition`).map((r) => [r.disposition, r.n])),
    recent: await ctx.sql<{ id: string; disposition: string; reason: string | null; from_addr: string | null; subject: string | null; recipient: string; created_at: Date }[]>`
      select id, disposition, reason, from_addr, subject, recipient, created_at from email_inbound where disposition <> 'posted' order by created_at desc limit 20`,
  } : null;
  const suppressions = admin ? ((await ctx.sql<{ n: number }[]>`select count(*)::int n from email_suppressions`)[0]?.n ?? 0) : null;
  // P2a (admins): the queues, outbound by state and mail deferred over an address's limit on this node, and the latest
  // receipts whatever became of them, posted ones with their thread.
  const queues = admin ? {
    deferred: deferredMail.size,
    outbound: Object.fromEntries((await ctx.sql<{ k: string; n: number }[]>`
      select case when state = 'sent' then 'sent_24h' else state end k, count(*)::int n from email_outbound
      where state in ('send_requested','approved','sending','failed') or (state = 'sent' and sent_at > now() - interval '24 hours') group by 1`).map((r) => [r.k, r.n])),
  } : null;
  const receipts = admin ? await ctx.sql<{ id: string; disposition: string; reason: string | null; from_addr: string | null; subject: string | null; recipient: string; thread_id: string | null; created_at: Date }[]>`
    select id, disposition, reason, from_addr, subject, recipient, thread_id, created_at from email_inbound order by created_at desc limit 20` : null;
  return {
    configured: true, domain: s.domain, inbound: s.inbound, region: s.region, transport: "ses", domains, quarantine, suppressions, queues, receipts,
    move: admin && s.routes.legacy && s.routes.exact.size > 0,
    // Local parts no route takes (on the domain itself, the CA's addresses).
    reserved: [...s.routes.reserved],
    ...(admin ? await delivery(ctx, snap) : { topics: null, staged: null }),
    // The records the domain needs (E9): made by the installation's own infrastructure, or by hand.
    dns: [
      { type: "MX", name: s.inbound, value: `10 inbound-smtp.${s.region}.amazonaws.com`, why: "mail to channel addresses reaches SES" },
      { type: "CNAME ×3", name: `<token>._domainkey.${s.domain}`, value: "<token>.dkim.amazonses.com", why: "DKIM signing (SES gives the three tokens when it creates the domain's identity)" },
      { type: "MX", name: `mail.${s.domain}`, value: `10 feedback-smtp.${s.region}.amazonses.com`, why: "custom MAIL FROM, so SPF aligns" },
      { type: "TXT", name: `mail.${s.domain}`, value: "v=spf1 include:amazonses.com ~all", why: "SPF for the MAIL FROM domain" },
      { type: "TXT", name: `_dmarc.${s.domain}`, value: "v=DMARC1; p=none", why: "DMARC, reporting only at first" },
      // On the domain itself, mail to any address reaches SES (Mue rejects admin@ and the like): CAA keeps every CA from
      // validating by email. Which CAs issue is the installation's choice, so the concrete record is in its infra.
      ...(s.routes.reserved.size ? [
        { type: "CAA", name: s.domain, value: '0 issue "<ca>; validationmethods=http-01,dns-01,tls-alpn-01"', why: "one per CA that issues TLS certificates for the domain or its subdomains, never validated by email (RFC 8657)" },
        { type: "CAA", name: s.domain, value: '0 issuemail ";"', why: "no CA issues S/MIME certificates for addresses at the domain: their validation mails the address, which reaches Mue (RFC 9495)" },
      ] : []),
    ],
  };
}

// ---- routing: explain an address, move legacy bindings (ADR 0021) -------------------------------------------------

/**
 * `GET /v1/email/route?address=`: which route mail to an address takes and why, the routes it beat, and what becomes of
 * the mail (mue email route, Ops → Email's "test an address"). An address or a bare local part; a reply token is dropped.
 * A route to a channel the viewer cannot read is shown as such, without its pattern, channel or file, and no why names it.
 */
export async function explainRoute(ctx: Ctx, actor: Actor, raw: string) {
  const snap = await active(ctx);
  const s = snap.email;
  if (!s) throw conflict("email_not_configured", "Email is not set up (ops/email.yaml)");
  const input = oneLine(raw ?? "", 300).trim().toLowerCase();
  if (!input) throw invalid("missing_address", "give an address or a local part", { missing: ["address"] });
  const split = splitRecipient(input.includes("@") ? input : `${input}@${s.inbound}`, s.inbound);
  if (!split) {
    return { address: input, route: null, beaten: [], outcome: "not_here" as const, why: `only mail to *@${s.inbound} reaches Mue's routing table` };
  }
  // A route to a channel the viewer cannot read: its kind only (a legacy route's file is that channel's own).
  const seen = (r: EmailRoute) => {
    const ch = snap.channels.get(r.channel);
    return !!ch && can(snap, actor, "read", ch);
  };
  const shown = (r: EmailRoute) => seen(r)
    ? { kind: r.kind, match: r.match, at: r.at, file: r.file, channel: snap.channels.get(r.channel)!.path }
    : { kind: r.kind, match: null, at: null, file: null, channel: null };
  const address = fullAddress(s, split.local);
  if (s.routes.reserved.has(split.local)) {
    return { address, route: null, beaten: [], outcome: "rejected" as const, reserved: true, why: `${reservedWhy(s, split.local)}: the mail is recorded as rejected, posts nothing, and Mue never bounces` };
  }
  const m = routeFor(s.routes, split.local);
  if (!m) {
    const why = EMAIL_LOCAL.test(split.local) ? "no exact address, pattern or catch-all matches"
      : "Mue routes only local parts of lower-case letters, digits, '.', '_' and '-' that start and end with a letter or digit";
    return { address, route: null, beaten: [], outcome: "rejected" as const, why: `${why}: the mail is recorded as rejected (no route for ${address}), posts nothing, and Mue never bounces` };
  }
  const why = explainMatch(m, seen);
  return { address, route: shown(m.route), beaten: m.beaten.map((b, i) => ({ ...shown(b), why: why.beaten[i]! })), outcome: "posted" as const, why: why.why };
}

/**
 * The one-time move (ADR 0021): every channel's legacy `ops.email` out of its own file (edited in place, comments kept)
 * and into `ops/email/<domain>.yaml`, with its display name and senders on the route. Null when nothing is bound that way.
 */
export function legacyMove(snap: Snapshot): { file: string; changes: Changes; moved: number } | null {
  const s = snap.email;
  const bound = [...snap.channels.values()].filter((ch) => ch.ops.email).sort((a, b) => a.path.localeCompare(b.path));
  if (!s || !bound.length) return null;
  const file = emailRoutesFile(s.domain);
  const changes: Changes = {};
  for (const ch of bound) changes[ch.file] = withoutOpsEmail(snap.files[ch.file]!);
  const routes = bound.map((ch) => {
    const e = ch.ops.email!;
    return { address: e.address, channel: ch.path, ...(e.display_name !== undefined ? { display_name: e.display_name } : {}), ...(e.senders !== undefined && e.senders !== "anyone" ? { senders: e.senders } : {}) };
  });
  changes[file] = `# Mail to *@${s.inbound} (ADR 0021): exact addresses, then patterns (longest literal part first), then catch_all.\n# Moved from each channel's ops.email by mue email move-routes.\n${stringify({ routes })}`;
  return { file, changes, moved: bound.length };
}

/**
 * A channel file without its `ops.email` (and without `ops:` when that was all it held): the key's lines cut from the
 * text, so the rest of the file stays as written. Checked by parsing; a shape the cut cannot handle (a flow `ops:`) is
 * written out again instead.
 */
export function withoutOpsEmail(text: string): string {
  const doc = parseDocument(text);
  const key = (k: string) => (p: Pair) => isScalar(p.key) && p.key.value === k;
  const want = (() => {
    const data = parseYaml(text) as { ops?: Record<string, unknown> };
    const { email: _, ...ops } = data.ops ?? {};
    const { ops: __, ...rest } = data;
    return canonical(Object.keys(ops).length ? { ...rest, ops } : rest);
  })();
  const top = isMap(doc.contents) ? doc.contents.items.find(key("ops")) : undefined;
  const ops = top && isMap(top.value) ? top.value : null;
  const pair = ops?.items.find(key("email"));
  const cut = ops && pair && (ops.items.length === 1 ? top : pair);
  const from = (cut?.key as { range?: number[] } | undefined)?.range?.[0];
  const to = (cut?.value as { range?: number[] } | undefined)?.range?.[1];
  if (ops && !ops.flow && from !== undefined && to !== undefined) {
    // Whole lines: from the key's line to the end of the value's last line (a block value's end is past its newline).
    const start = text.lastIndexOf("\n", from - 1) + 1;
    const end = text[to - 1] === "\n" ? to : text.indexOf("\n", to) + 1 || text.length;
    const out = text.slice(0, start) + text.slice(end);
    try {
      if (/^\s*$/.test(text.slice(start, from)) && canonical(parseYaml(out) ?? {}) === want) return out;
    } catch {
      // Not what the cut meant: written out again below.
    }
  }
  doc.deleteIn(["ops", "email"]);
  const left = doc.get("ops");
  if (isMap(left) && !left.items.length) doc.delete("ops");
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

/** `POST /v1/email/routes/move` (installation admins): a configuration draft of the move, to review and merge. */
export async function moveRoutes(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "an installation admin moves the email addresses");
  if (!snap.email) throw conflict("email_not_configured", "Email is not set up (ops/email.yaml)");
  const m = legacyMove(snap);
  if (!m) throw conflict("nothing_to_move", "no channel binds an address with ops.email: the routes are already in their table");
  const d = await createConfigDraft(ctx, actor, m.changes, `Move ${m.moved} email address${m.moved === 1 ? "" : "es"} to ${m.file}`, { [m.file]: "absent" });
  return { draft: d.id, version: d.version, diff_hash: d.diff_hash, file: m.file, moved: m.moved };
}
