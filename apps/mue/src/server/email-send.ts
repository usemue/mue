// The wall (ADR 0019, E5, §5.8): the only code that hands mail to the transport. It drains `approved` rows of
// `email_outbound` and composes each from that row and its files alone; it never reads `messages` (its one statement
// there is the `external` record of a sent mail) and imports nothing that renders threads or prompts. A static test
// (test/email-wall.test.ts) fails if that changes.
import MailComposer from "nodemailer/lib/mail-composer";
import { newId } from "../domain/ids.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import type { EmailTransport } from "./email-ses.ts";
import { emit } from "./events.ts";

/** A row stuck in `sending` this long failed in an unknown way; it is never sent again (SES has no idempotency key). */
const STUCK = "10 minutes";
/** `later` answers retry with backoff, this many times at most. */
const MAX_ATTEMPTS = 8;

interface Outbound {
  id: string; thread_id: string; address: string; to_addrs: string[]; cc_addrs: string[]; bcc_addrs: string[]; subject: string; body: string; file_ids: string[];
  in_reply_to: string | null; refs: string[]; approved_by: string; from_header: string; reply_to: string | null; message_id_header: string; attempts: number;
  trust: "trusted" | "untrusted";
}

const bracket = (id: string) => `<${id}>`;
/** The envelope sender: the address inside the From header. */
const envelopeFrom = (fromHeader: string) => /<([^<>]+)>$/.exec(fromHeader)?.[1] ?? fromHeader;

/** The raw MIME of one approved row: headers only the composer writes, no `Auto-Submitted` (a person sent it). */
export async function compose(ctx: Ctx, o: Outbound): Promise<Uint8Array> {
  const files = o.file_ids.length
    ? await ctx.sql<{ id: string; name: string; mime: string }[]>`select id, name, mime from files where id = any(${o.file_ids}) and thread_id = ${o.thread_id} order by id`
    : [];
  const attachments: { filename: string; contentType: string; content: Buffer }[] = [];
  for (const f of files) {
    const bytes = await ctx.files.get(f.id);
    if (bytes) attachments.push({ filename: f.name, contentType: f.mime, content: Buffer.from(bytes) });
  }
  const mail = new MailComposer({
    from: o.from_header, to: o.to_addrs, cc: o.cc_addrs, bcc: o.bcc_addrs, subject: o.subject, text: o.body,
    // Reply-To only on rows approved before E6 dropped it: replies now go to From.
    ...(o.reply_to ? { replyTo: o.reply_to } : {}),
    messageId: bracket(o.message_id_header), ...(o.in_reply_to ? { inReplyTo: bracket(o.in_reply_to) } : {}), ...(o.refs.length ? { references: o.refs.map(bracket) } : {}),
    attachments, disableFileAccess: true, disableUrlAccess: true,
  });
  // The composer leaves Bcc out of the headers: Bcc recipients are in the envelope only.
  return new Uint8Array(await mail.compile().build());
}

/** The error a row fails with when the mail may have gone. */
const unknownError = (why: string) => `unknown: ${why}; check the recipient's mailbox before sending again`.slice(0, 500);

/** Rows stuck in `sending`: failed, never retried (the mail may or may not have gone). */
export async function failStuck(ctx: Ctx): Promise<number> {
  const r = await ctx.sql`update email_outbound set state = 'failed', error = ${unknownError("the send did not finish")}, updated_at = now()
                          where state = 'sending' and sending_at < now() - ${STUCK}::interval returning 1`;
  return r.length;
}

/**
 * Send what is approved and due, oldest first. Each row is claimed `approved → sending` (a compare-and-set, after the
 * suppression check, in one transaction) before the provider call, so two drains never send one mail twice. No send
 * starts after `until` (the email tick's budget); each provider call is itself bounded.
 */
export async function drain(ctx: Ctx, transport: EmailTransport, limit = 25, until = Infinity): Promise<{ sent: number; failed: number; retried: number }> {
  const out = { sent: 0, failed: 0, retried: 0 };
  const due = await ctx.sql<{ id: string }[]>`select id from email_outbound where state = 'approved' and coalesce(next_attempt_at, now()) <= now() order by updated_at, id limit ${limit}`;
  for (const { id } of due) {
    if (Date.now() > until) break;
    const o = await tx(ctx.sql, async (t) => {
      const [row] = await t<Outbound[]>`select * from email_outbound where id = ${id} and state = 'approved' for update skip locked`;
      if (!row) return null;
      const all = [...row.to_addrs, ...row.cc_addrs, ...row.bcc_addrs];
      const bad = await t<{ address: string; reason: string }[]>`select address, reason from email_suppressions where address = any(${all})`;
      if (bad.length) {
        await t`update email_outbound set state = 'failed', error = ${`suppressed: ${bad.map((b) => `${b.address} (${b.reason})`).join(", ")}`}, updated_at = now() where id = ${id}`;
        return "failed" as const;
      }
      await t`update email_outbound set state = 'sending', sending_at = now(), attempts = attempts + 1, updated_at = now() where id = ${id}`;
      return { ...row, attempts: row.attempts + 1 };
    });
    if (o === "failed") {
      out.failed++;
      continue;
    }
    if (!o) continue;
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
    let r: Awaited<ReturnType<EmailTransport["send"]>>;
    try {
      const raw = await compose(ctx, o);
      try {
        r = await transport.send(raw, { from: envelopeFrom(o.from_header), to: [...o.to_addrs, ...o.cc_addrs, ...o.bcc_addrs] });
      } catch (e) {
        r = { ok: false, kind: "unknown", error: why(e) };
      }
    } catch (e) {
      // Nothing reached the transport: retried like a throttle.
      r = { ok: false, kind: "later", error: `compose: ${why(e)}` };
    }
    if (r.ok) {
      await recordSent(ctx, o, r.providerMessageId);
      out.sent++;
    } else if (r.kind === "unknown") {
      // It may have gone: failed, never re-sent on its own (like a row stuck in `sending`).
      await ctx.sql`update email_outbound set state = 'failed', error = ${unknownError(r.error)}, updated_at = now() where id = ${o.id} and state = 'sending'`;
      out.failed++;
    } else if (r.kind === "later" && o.attempts < MAX_ATTEMPTS) {
      const wait = Math.min(30 * 2 ** (o.attempts - 1), 3600);
      await ctx.sql`update email_outbound set state = 'approved', next_attempt_at = now() + ${`${wait} seconds`}::interval, error = ${r.error.slice(0, 500)}, updated_at = now()
                    where id = ${o.id} and state = 'sending'`;
      out.retried++;
    } else {
      await ctx.sql`update email_outbound set state = 'failed', error = ${r.error.slice(0, 500)}, updated_at = now() where id = ${o.id} and state = 'sending'`;
      out.failed++;
    }
  }
  if (out.sent) ctx.wake("message");
  return out;
}

/**
 * `sending → sent`, then the thread's `external` record (the only message this module writes) and the Message-ID index.
 * The first statement stands alone: once SES accepted the mail, the row is `sent` with its provider ID whatever fails
 * next, never left `sending` (which would fail it with a false "was not sent" notice and invite a second send). The
 * record's author is the person who approved it; its trust is the thread's when they did (`email_outbound.trust`), so
 * a reply drafted on an untrusted thread is fenced like the mail it answers.
 */
async function recordSent(ctx: Ctx, o: Outbound, providerMessageId: string): Promise<void> {
  const r = await ctx.sql`update email_outbound set state = 'sent', provider_message_id = ${providerMessageId}, sent_at = now(), error = null, updated_at = now()
                          where id = ${o.id} and state = 'sending' returning 1`;
  if (!r.length) throw new Error(`email ${o.id} left sending before it was recorded`);
  try {
    await tx(ctx.sql, async (t) => {
      const [th] = await t<{ channel_id: string }[]>`select channel_id from threads where id = ${o.thread_id}`;
      const mid = newId("ms");
      const to = [...o.to_addrs, ...o.cc_addrs.map((c) => `${c} (cc)`)].join(", ");
      const body = `Emailed to ${to}\nSubject: ${o.subject}\n\n${o.body}`;
      await t`insert into messages (id, thread_id, author_kind, author_id, via, trust, kind, body)
              values (${mid}, ${o.thread_id}, 'member', ${o.approved_by}, 'email', ${o.trust === "trusted" ? "trusted" : "untrusted"}, 'external', ${body})`;
      await t`update email_outbound set external_message_id = ${mid} where id = ${o.id}`;
      await t`insert into email_messages (address, message_id_header, direction, channel_id, thread_id, message_id, from_addr, to_addrs, cc_addrs, subject)
              values (${o.address}, ${o.message_id_header}, 'out', ${th!.channel_id}, ${o.thread_id}, ${mid}, ${envelopeFrom(o.from_header)}, ${o.to_addrs}, ${o.cc_addrs}, ${o.subject})`;
      await emit(t, { kind: "message.posted", thread_id: o.thread_id, channel_id: th!.channel_id, actor_id: o.approved_by, via: "email", payload: { message_id: mid, draft_id: o.id } });
      // Open Rolodex pages read again: the thread may be new to who was mailed. It names nobody.
      await emit(t, { kind: "email.contact_mailed" });
    });
  } catch (e) {
    // It went: the draft card says sent; only the thread's copy is missing.
    console.error(`email ${o.id} sent as ${providerMessageId}, but its record on the thread failed:`, e instanceof Error ? e.message : e);
  }
}
