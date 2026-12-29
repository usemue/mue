// Email P2a (ADR 0019, amended): the follow-up on send (Mue's own wait, a reply ends it, due in the sender's Needs me,
// chase / wait / clear), reject (`send_requested → draft`), mail reopening a settled thread, and the contact book, which
// never weakens the send gate. Through the SES mock, as test/email.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Actor } from "../src/domain/access.ts";
import { followUpAt, followUpSpec } from "../src/domain/email.ts";
import { newId } from "../src/domain/ids.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft as configDraft, mergeDraft } from "../src/server/config.ts";
import * as contacts from "../src/server/contacts.ts";
import * as email from "../src/server/email.ts";
import { buildApp } from "../src/server/http.ts";
import { channelThreads, needsMe, threadDetail } from "../src/server/views.ts";
import { claim, getThread } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSesMock, type SesMock } from "./ses-mock.ts";

let env: TestEnv;
let mock: SesMock;
let ada: Actor, bea: Actor, cal: Actor, claude: Actor;
// Its own local part: the per-address window is per process, and email-routing.test.ts holds "support" to 6 a minute.
const SUPPORT = "p2desk@in.mue.example";
const DAY = 86_400_000;

const code = (e: unknown) => (e instanceof Problem ? `${e.status} ${e.code}` : String(e));
const fails = (p: Promise<unknown>) => p.then(() => "ok", code);
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/email/${name}`, "utf8");
const receive = (raw: string, recipients = [SUPPORT], o: Parameters<SesMock["deliver"]>[1] extends infer T ? Partial<T> : never = {}) =>
  email.snsPost(env.ctx, mock.deliver(raw, { recipients, ...o }).body);
let n = 0;
/** A new mail from `from` starting a thread on #general; returns the thread and its Message-ID. */
const newThread = async (from = "bob@customer.example") => {
  const id = `p2-${++n}@customer.example`;
  const r = await receive(`From: Customer <${from}>\r\nTo: ${SUPPORT}\r\nSubject: Order ${n}\r\nMessage-ID: <${id}>\r\n\r\nHello, order ${n} is broken.\r\n`);
  return { thread: r.thread!, messageId: id };
};
/** A reply from `from` to the thread's last sent mail (In-Reply-To its Message-ID). */
const replyFrom = async (thread: string, from = "bob@customer.example") => {
  const [out] = await env.sql<{ message_id_header: string }[]>`select message_id_header from email_messages where thread_id = ${thread} and direction = 'out' order by created_at desc limit 1`;
  return receive(`From: <${from}>\r\nTo: ${SUPPORT}\r\nSubject: Re: Order\r\nIn-Reply-To: <${out!.message_id_header}>\r\nMessage-ID: <reply-${++n}@customer.example>\r\n\r\nHere you go.\r\n`);
};
/** Drafted by an agent, sent by a person holding send with `follow`, drained and followed through. */
const sendWithFollowUp = async (thread: string, follow: Record<string, unknown> = { follow_up: "3d" }, by: Actor = bea) => {
  const d = await email.createDraft(env.ctx, claude, thread, { body: `Could you send a photo? (${++n})` });
  await email.sendDraft(env.ctx, by, d.id, { revision: d.revision, ...follow });
  await email.sendSoon(env.ctx);
  return d.id;
};
const row = async (id: string) => (await env.sql<{ state: string; follow_up_state: string | null; follow_up_at: Date | null; follow_up_by: string | null }[]>`
  select state, follow_up_state, follow_up_at, follow_up_by from email_outbound where id = ${id}`)[0]!;
const openWait = async (thread: string) => (await env.sql<{ deadline: Date; action: { email_follow_up?: string } }[]>`
  select deadline, action from questions where thread_id = ${thread} and pattern = 'wait' and answered_at is null`)[0];
/** The follow-up's date has passed: its wait's deadline too, as the sweep would find them. */
const expire = async (id: string, thread: string) => {
  await env.sql`update email_outbound set follow_up_at = now() - interval '1 minute' where id = ${id}`;
  await env.sql`update questions set deadline = now() - interval '1 minute' where thread_id = ${thread} and pattern = 'wait' and answered_at is null`;
};

beforeAll(async () => {
  env = await testEnv();
  mock = startSesMock();
  env.ctx.emailOptions = mock.providerOptions();
  const snap = await active(env.ctx);
  const ch = (path: string) => snap.files[`channels/${path}/channel.yaml`]!;
  const d = await configDraft(env.ctx, env.snap.byHandle.get("ada")!, {
    // Limits up: other files' mail in this process shares the per-address window; these tests are not about it.
    "ops/email.yaml": `${mock.emailYaml()}limits: { per_address_minute: 1000000, per_sender_hour: 1000000 }\n`,
    "people/members/bea.yaml": "id: mb_emailbea\nname: Bea\nkind: human\nrole: member\n",
    "people/members/cal.yaml": "id: mb_emailcal\nname: Cal\nkind: human\nrole: member\n",
    "ops/email/mue.example.yaml": "routes:\n  - address: p2desk\n    channel: general\n    display_name: Mue Support\n",
    "channels/general/channel.yaml": `${ch("general")}access:\n  grants:\n    send: [member:bea, member:claude]\n    claim: [member:bea, member:cal]\n`,
  }, "email p2");
  await mergeDraft(env.ctx, env.actor("ada"), d.id, d.version, d.diff_hash);
  const now = await active(env.ctx);
  const actor = (h: string): Actor => ({ memberId: now.byHandle.get(h)!, sessionKind: "cli" });
  ada = actor("ada"), bea = actor("bea"), cal = actor("cal"), claude = actor("claude");
});
afterAll(async () => {
  await email.sendSoon(env.ctx);
  await mock.stop();
  await env.close();
});

describe("follow-up dates", () => {
  test("1d, 3d and 1w count from the send; a date is a moment; none is none; the past and next year refuse", () => {
    const from = new Date("2026-12-16T15:00:00Z");
    expect(followUpAt("3d", from).toISOString()).toBe("2026-12-19T15:00:00.000Z");
    expect(followUpAt("1w", from).toISOString()).toBe("2026-12-23T15:00:00.000Z");
    expect(followUpAt("2026-12-20", from).toISOString()).toBe("2026-12-20T09:00:00.000Z");
    expect(followUpSpec("none")).toBeNull();
    expect(followUpSpec("")).toBeNull();
    expect(() => followUpAt("2026-12-01", from)).toThrow(/after the mail is sent/);
    expect(() => followUpAt("400d", from)).toThrow(/within a year/);
    expect(() => followUpSpec("soon")).toThrow();
    // A moment is range-checked as a while is: a draft never stores a past or next-year follow-up.
    expect(() => followUpSpec("2020-01-01")).toThrow(/after the mail is sent/);
    expect(() => followUpSpec(new Date(Date.now() + 400 * DAY).toISOString())).toThrow(/within a year/);
    expect(followUpSpec(new Date(Date.now() + 10 * DAY).toISOString())).not.toBeNull();
  });

  test("through HTTP a past or next-year follow-up is a 422 bad_follow_up for draft, edit, send and wait, never a 500", async () => {
    const app = buildApp(env.ctx);
    const token = await createSession(env.ctx, bea.memberId, "cli");
    const call = async (method: string, path: string, body: unknown) => {
      const r = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
      return `${r.status} ${((await r.json().catch(() => ({}))) as { code?: string }).code ?? ""}`;
    };
    const past = "2020-01-01";
    const far = new Date(Date.now() + 400 * DAY).toISOString();
    const { thread } = await newThread();
    for (const follow_up of [past, far]) expect(await call("POST", `/v1/threads/${thread}/email/drafts`, { body: "x", follow_up })).toBe("422 bad_follow_up");
    const d = await email.createDraft(env.ctx, claude, thread, { body: "Edit me" });
    for (const follow_up of [past, far]) expect(await call("PATCH", `/v1/email/drafts/${d.id}`, { follow_up, revision: d.revision })).toBe("422 bad_follow_up");
    expect(await call("POST", `/v1/email/drafts/${d.id}/send`, { revision: d.revision, follow_up: past })).toBe("422 bad_follow_up");
    const sent = await sendWithFollowUp(thread);
    for (const until of [past, far]) expect(await call("POST", `/v1/email/drafts/${sent}/follow-up/wait`, { until })).toBe("422 bad_follow_up");
    expect(await call("POST", `/v1/email/drafts/${sent}/follow-up/wait`, { for: "400d" })).toBe("422 bad_follow_up");
    expect((await row(sent)).follow_up_state).toBe("waiting");
    expect(await call("POST", `/v1/email/drafts/${sent}/follow-up/wait`, { for: "1w" })).toBe("200 ");
  });
});

describe("follow-up on send", () => {
  test("sending with a 3-day follow-up moves the thread to waiting (Mue's own wait) and out of Needs me", async () => {
    const { thread } = await newThread();
    const id = await sendWithFollowUp(thread);
    const r = await row(id);
    expect(r).toMatchObject({ state: "sent", follow_up_state: "waiting", follow_up_by: bea.memberId });
    expect(Math.abs(r.follow_up_at!.getTime() - (Date.now() + 3 * DAY))).toBeLessThan(60_000);
    expect((await getThread(env.sql, thread)).state).toBe("waiting");
    const q = await openWait(thread);
    expect(q?.action.email_follow_up).toBe(id);
    expect(q!.deadline.getTime()).toBe(r.follow_up_at!.getTime());
    const me = await needsMe(env.ctx, bea);
    expect(me.email_follow_ups.map((x) => x.draft_id)).not.toContain(id);
    expect(me.email_waiting.map((x) => x.draft_id)).toContain(id);
    // The thread page says so: the sent mail's follow-up, and Mue's own waiting note (the wait question).
    const view = await threadDetail(env.ctx, bea, thread);
    expect(Object.values(view.email!.sent).find((s) => s.draft_id === id)).toMatchObject({ follow_up_state: "waiting", follow_up_by: "bea" });
    expect(view.questions.some((x) => x.pattern === "wait" && !x.answered_at)).toBe(true);
  });

  test("a correspondent's reply ends the wait: the follow-up is replied and the thread ready", async () => {
    const { thread } = await newThread();
    const id = await sendWithFollowUp(thread);
    expect((await replyFrom(thread)).thread).toBe(thread);
    expect((await row(id)).follow_up_state).toBe("replied");
    expect((await getThread(env.sql, thread)).state).toBe("ready");
    expect(await openWait(thread)).toBeUndefined();
  });

  test("a reply from a sender flagged not on the thread never ends it (decision 8)", async () => {
    const { thread } = await newThread();
    const id = await sendWithFollowUp(thread);
    // A reply to the sent mail (In-Reply-To its Message-ID, say forwarded to them), from someone the thread never mailed with.
    const r = await replyFrom(thread, "stranger@else.example");
    expect(r.thread).toBe(thread);
    expect((await env.sql`select not_participant from email_inbound where thread_id = ${thread} order by created_at desc limit 1`)[0]!["not_participant"]).toBe(true);
    expect((await row(id)).follow_up_state).toBe("waiting");
    expect((await getThread(env.sql, thread)).state).toBe("waiting");
  });

  test("with 'a reply ends it' unticked, a reply wakes the thread and the date stays", async () => {
    const { thread } = await newThread();
    const id = await sendWithFollowUp(thread, { follow_up: "3d", follow_up_reply_ends: false });
    await replyFrom(thread);
    expect((await row(id)).follow_up_state).toBe("waiting");
    expect((await getThread(env.sql, thread)).state).toBe("ready");
  });

  test("no reply by the date: the thread is ready and the sender's Needs me has Follow-up due; wait, clear and chase work", async () => {
    const { thread } = await newThread();
    const id = await sendWithFollowUp(thread);
    await expire(id, thread);
    expect(await email.followUpsDue(env.ctx)).toBe(1);
    expect((await row(id)).follow_up_state).toBe("due");
    expect((await getThread(env.sql, thread)).state).toBe("ready");
    expect((await needsMe(env.ctx, bea)).email_follow_ups.map((x) => x.draft_id)).toContain(id);
    expect((await needsMe(env.ctx, cal)).email_follow_ups.map((x) => x.draft_id)).not.toContain(id);

    // Wait 3 more days: waiting again, out of Needs me.
    expect(await fails(email.waitFollowUp(env.ctx, claude, id, { for: "3d" }))).toBe("403 forbidden");
    await email.waitFollowUp(env.ctx, bea, id, { for: "3d" });
    expect((await row(id)).follow_up_state).toBe("waiting");
    expect((await getThread(env.sql, thread)).state).toBe("waiting");
    expect((await needsMe(env.ctx, bea)).email_follow_ups.map((x) => x.draft_id)).not.toContain(id);
    // Change date: the same wait, a new deadline.
    const until = new Date(Date.now() + 5 * DAY).toISOString();
    await email.waitFollowUp(env.ctx, bea, id, { until });
    expect((await openWait(thread))!.deadline.toISOString()).toBe(until);

    // Stop waiting (clear): the thread is ready.
    await email.clearFollowUp(env.ctx, bea, id);
    expect((await row(id)).follow_up_state).toBe("cleared");
    expect((await getThread(env.sql, thread)).state).toBe("ready");
    expect(await fails(email.clearFollowUp(env.ctx, bea, id))).toBe("409 no_follow_up");

    // Chase: a nudge draft to the same recipients with a new 3-day follow-up; it still goes through the gate.
    const again = await sendWithFollowUp(thread);
    await expire(again, thread);
    await email.followUpsDue(env.ctx);
    const nudge = await email.chaseFollowUp(env.ctx, cal, again);
    expect(nudge).toMatchObject({ state: "draft", to: ["bob@customer.example"], follow_up: "3d", drafted_by: "cal" });
    expect(nudge.body).toMatch(/following up/);
    expect((await row(again)).follow_up_state).toBe("chased");
    expect(await fails(email.sendDraft(env.ctx, cal, nudge.id, { revision: nudge.revision }))).toBe("403 forbidden");
    await email.sendDraft(env.ctx, bea, nudge.id, { revision: nudge.revision });
    await email.sendSoon(env.ctx);
    expect((await row(nudge.id)).follow_up_state).toBe("waiting");
    expect((await getThread(env.sql, thread)).state).toBe("waiting");
  });

  test("the sender's own claim ends as the thread waits; anyone else's claim keeps it claimed, and the follow-up still comes due", async () => {
    const mine = (await newThread()).thread;
    await claim(env.ctx, bea, mine);
    await sendWithFollowUp(mine);
    const th = await getThread(env.sql, mine);
    expect(th.state).toBe("waiting");
    expect(th.claim_id).toBeNull();

    const theirs = (await newThread()).thread;
    await claim(env.ctx, cal, theirs);
    const id = await sendWithFollowUp(theirs);
    expect((await getThread(env.sql, theirs)).state).toBe("claimed");
    expect((await row(id)).follow_up_state).toBe("waiting");
    await expire(id, theirs);
    await email.followUpsDue(env.ctx);
    expect((await row(id)).follow_up_state).toBe("due");
    expect((await getThread(env.sql, theirs)).state).toBe("claimed");
  });

  test("Chase refuses when every recipient is suppressed, and leaves no nudge draft", async () => {
    const { thread } = await newThread("gone@customer.example");
    const id = await sendWithFollowUp(thread);
    await env.sql`insert into email_suppressions (address, reason) values ('gone@customer.example', 'hard_bounce')`;
    const drafts = async () => (await env.sql`select count(*)::int n from email_outbound where thread_id = ${thread}`)[0]!["n"];
    const had = await drafts();
    expect(await fails(email.chaseFollowUp(env.ctx, bea, id))).toBe("409 suppressed");
    expect(await drafts()).toBe(had);
    expect((await row(id)).follow_up_state).toBe("waiting");
  });

  test("a mail that fails to send starts no follow-up", async () => {
    const { thread } = await newThread();
    const d = await email.createDraft(env.ctx, claude, thread, { body: "Refused" });
    mock.script("reject");
    await email.sendDraft(env.ctx, bea, d.id, { revision: d.revision, follow_up: "1d" });
    await email.sendSoon(env.ctx);
    expect(await row(d.id)).toMatchObject({ state: "failed", follow_up_state: null });
    expect((await getThread(env.sql, thread)).state).toBe("ready");
  });

  test("a draft carries a proposed follow-up, the send may change it; a bad one refuses", async () => {
    const { thread } = await newThread();
    expect(await fails(email.createDraft(env.ctx, claude, thread, { body: "x", follow_up: "soon" }))).toBe("422 bad_follow_up");
    const d = await email.createDraft(env.ctx, claude, thread, { body: "Proposed", follow_up: "1w" });
    expect(d.follow_up).toBe("1w");
    const sent = await email.sendDraft(env.ctx, bea, d.id, { revision: d.revision, follow_up: "none" });
    expect(sent.follow_up_state).toBeNull();
  });

  test("CLI parity: send --follow-up, then follow-up wait and clear", async () => {
    const server = Bun.serve({ port: 0, fetch: (req) => buildApp(env.ctx).fetch(req) });
    const home = mkdtempSync(`${tmpdir()}/mue-email-p2-cli-`);
    const token = await createSession(env.ctx, bea.memberId, "cli");
    const mue = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli/main.ts`, ...args], {
        env: { PATH: process.env["PATH"]!, HOME: home, TMPDIR: tmpdir(), MUE_CONFIG_DIR: home, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { out, err, exit };
    };
    try {
      const { thread } = await newThread();
      const d = await email.createDraft(env.ctx, claude, thread, { body: "From the CLI" });
      const sent = await mue("email", "send", d.id, "--revision", "1", "--follow-up", "3d");
      expect(sent.exit).toBe(0);
      expect(sent.out).toMatch(/then waits until/);
      await email.sendSoon(env.ctx);
      expect((await getThread(env.sql, thread)).state).toBe("waiting");
      const w = await mue("email", "follow-up", "wait", d.id, "--for", "1w");
      expect(w.exit).toBe(0);
      expect(w.out).toMatch(/follow-up waiting until/);
      const c = await mue("email", "follow-up", "clear", d.id);
      expect(c.exit).toBe(0);
      expect((await getThread(env.sql, thread)).state).toBe("ready");
      const inbox = await mue("inbox");
      expect(inbox.exit).toBe(0);
    } finally {
      await server.stop(true);
    }
  });
});

describe("reject (send_requested → draft)", () => {
  test("only someone who could send it rejects, with a reason posted on the thread; the draft is a draft again", async () => {
    const { thread } = await newThread();
    const d = await email.createDraft(env.ctx, claude, thread, { body: "Please approve" });
    expect(await fails(email.rejectDraft(env.ctx, bea, d.id, { reason: "no" }))).toBe("409 draft_closed");
    await email.requestSend(env.ctx, claude, d.id);
    expect((await needsMe(env.ctx, bea)).send.find((x) => x.draft_id === d.id)).toMatchObject({ from: SUPPORT, drafted_by: "claude", requested_by: "claude" });
    expect(await fails(email.rejectDraft(env.ctx, cal, d.id, { reason: "no" }))).toBe("403 forbidden");
    expect(await fails(email.rejectDraft(env.ctx, { ...bea, sessionKind: "claim", claimId: "cl_x" }, d.id, { reason: "no" }))).toBe("403 forbidden");
    expect(await fails(email.rejectDraft(env.ctx, bea, d.id, {}))).toBe("422 missing_reason");
    expect(await fails(email.rejectDraft(env.ctx, bea, d.id, { reason: "x", revision: 9 }))).toBe("409 draft_changed");
    const r = await email.rejectDraft(env.ctx, bea, d.id, { reason: "Attach the packing slip too." });
    expect(r).toMatchObject({ state: "draft", requested_by: null, revision: 1 });
    const posts = await env.sql<{ body: string; author_id: string; trust: string }[]>`select body, author_id, trust from messages where thread_id = ${thread} and kind = 'post' order by id desc limit 1`;
    expect(posts[0]).toMatchObject({ author_id: bea.memberId, trust: "trusted" });
    expect(posts[0]!.body).toContain("Attach the packing slip too.");
    expect((await needsMe(env.ctx, bea)).send.map((x) => x.draft_id)).not.toContain(d.id);
    // Two rejects at once: the compare-and-set lets one through.
    await email.requestSend(env.ctx, claude, d.id);
    const both = await Promise.allSettled([email.rejectDraft(env.ctx, bea, d.id, { reason: "a" }), email.rejectDraft(env.ctx, bea, d.id, { reason: "b" })]);
    expect(both.filter((x) => x.status === "fulfilled").length).toBe(1);
  });
});

describe("mail reopens a settled thread", () => {
  const settle = (thread: string) => env.sql`update threads set state = 'settled', exit = 'done' where id = ${thread}`;
  const lastEvent = async (thread: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${thread} and kind = 'event' order by id desc limit 1`)[0]?.body;

  test("it reopens to ready, posts Reopened by email, and the owner's Needs me has it until dismissed", async () => {
    const { thread, messageId } = await newThread();
    await settle(thread);
    const r = await receive(`From: <bob@customer.example>\r\nTo: ${SUPPORT}\r\nSubject: Re: Order\r\nIn-Reply-To: <${messageId}>\r\nMessage-ID: <late-${++n}@customer.example>\r\n\r\nOne more thing.\r\n`);
    // A mail's own headers thread it only once a thread mailed it: a mail from the root's sender by its own Message-ID.
    expect(r.thread).toBe(thread);
    expect((await getThread(env.sql, thread)).state).toBe("ready");
    expect(await lastEvent(thread)).toMatch(/^\*\*Reopened by email\.\*\*/);
    expect(await lastEvent(thread)).not.toContain("bob@customer.example");
    const item = (await needsMe(env.ctx, ada)).email_reopened.find((x) => x.thread_id === thread)!;
    expect(item).toMatchObject({ reopened: true, refused: null, from: "bob@customer.example" });
    expect(item.text.startsWith("```")).toBe(true);
    expect((await needsMe(env.ctx, bea)).email_reopened.map((x) => x.thread_id)).not.toContain(thread);
    expect(await fails(email.dismissNotice(env.ctx, bea, item.receipt))).toBe("404 not_found");
    await email.dismissNotice(env.ctx, ada, item.receipt);
    expect((await needsMe(env.ctx, ada)).email_reopened.map((x) => x.thread_id)).not.toContain(thread);
  });

  test("refused (it has a started successor): the mail posts, the thread stays settled, and the owner is told why", async () => {
    const { thread, messageId } = await newThread();
    await settle(thread);
    await env.sql`insert into threads (id, channel_id, lineage_id, parent_id, title, config_rev, process_id, state, trust, eff_prio, lineage_created_at, author_kind)
                  select ${newId("th")}, channel_id, lineage_id, id, 'Next', config_rev, process_id, 'ready', trust, eff_prio, lineage_created_at, author_kind from threads where id = ${thread}`;
    const r = await receive(`From: <bob@customer.example>\r\nTo: ${SUPPORT}\r\nSubject: Re\r\nIn-Reply-To: <${messageId}>\r\nMessage-ID: <late-${++n}@customer.example>\r\n\r\nStill there?\r\n`);
    expect(r.disposition).toBe("posted");
    expect((await getThread(env.sql, thread)).state).toBe("settled");
    expect(await lastEvent(thread)).toMatch(/stays completed: it already has successors/);
    expect((await needsMe(env.ctx, ada)).email_reopened.find((x) => x.thread_id === thread)).toMatchObject({ reopened: false, refused: "it already has successors or started dependents" });
  });

  test("a sender not on the thread posts on it but never reopens it or tells its owner; a correspondent still reopens it", async () => {
    const { thread } = await newThread();
    const id = await sendWithFollowUp(thread, { follow_up: "none" });
    await settle(thread);
    // A reply to the sent mail, from someone the thread never mailed with (decision 8, as for follow-ups).
    const r = await replyFrom(thread, "stranger@else.example");
    expect(r).toMatchObject({ disposition: "posted", thread });
    expect((await getThread(env.sql, thread)).state).toBe("settled");
    expect(await lastEvent(thread)).toMatch(/^\*\*Mail on a completed thread\.\*\* It stays completed: its sender is not on this thread/);
    expect(await lastEvent(thread)).not.toContain("stranger@else.example");
    expect((await needsMe(env.ctx, ada)).email_reopened.map((x) => x.thread_id)).not.toContain(thread);
    const [receipt] = await env.sql<{ reopened: boolean; notice_to: string | null }[]>`select reopened, notice_to from email_inbound where thread_id = ${thread} order by created_at desc limit 1`;
    expect(receipt).toMatchObject({ reopened: false, notice_to: null });
    await replyFrom(thread);
    expect((await getThread(env.sql, thread)).state).toBe("ready");
    expect(await lastEvent(thread)).toMatch(/^\*\*Reopened by email\.\*\*/);
    expect((await needsMe(env.ctx, ada)).email_reopened.map((x) => x.thread_id)).toContain(thread);
  });

  test("loop and quarantined mail never reopen a thread", async () => {
    const { thread, messageId } = await newThread();
    await settle(thread);
    const ooo = fixture("out-of-office.eml").replace(/^In-Reply-To:.*$/m, `In-Reply-To: <${messageId}>`);
    expect((await receive(ooo)).disposition).toBe("loop");
    const spam = `From: <bob@customer.example>\r\nTo: ${SUPPORT}\r\nSubject: Re\r\nIn-Reply-To: <${messageId}>\r\nMessage-ID: <spam-${++n}@customer.example>\r\n\r\nBuy\r\n`;
    expect((await receive(spam, [SUPPORT], { verdicts: { spam: "FAIL" } })).disposition).toBe("quarantined");
    expect((await getThread(env.sql, thread)).state).toBe("settled");
  });
});

describe("the contact book never weakens the wall", () => {
  test("picking a contact the thread never mailed still needs the new-recipient yes", async () => {
    const { thread } = await newThread();
    await contacts.addContactByHand(env.ctx, bea, { address: "treasurer@garden.example", name: "Garden treasurer", organisation: "Maple Street" });
    const d = await email.createDraft(env.ctx, claude, thread, { body: "Invoice attached", cc: ["treasurer@garden.example"] });
    expect(d.new_recipients).toEqual(["treasurer@garden.example"]);
    expect(await fails(email.sendDraft(env.ctx, bea, d.id, { revision: d.revision }))).toBe("409 new_recipients");
    expect((await email.sendDraft(env.ctx, bea, d.id, { revision: d.revision, allow_new_recipients: true })).state).toBe("approved");
  });

  test("a suppressed contact is refused", async () => {
    const { thread } = await newThread();
    await contacts.addContactByHand(env.ctx, bea, { address: "bounced@garden.example", name: "Old address" });
    await env.sql`insert into email_suppressions (address, reason) values ('bounced@garden.example', 'hard_bounce')`;
    // The reasons are admin-only (as GET /v1/email/suppressions): a member reads only that it is suppressed.
    const listed = (await contacts.listContacts(env.ctx, bea, { filter: "suppressed" })).contacts;
    expect(listed.map((c) => [c.address, c.suppressed])).toContainEqual(["bounced@garden.example", true]);
    expect((await contacts.listContacts(env.ctx, bea, { q: "bob@customer" })).contacts.map((c) => c.suppressed)).toEqual([false]);
    expect((await contacts.listContacts(env.ctx, ada, { filter: "suppressed" })).contacts.map((c) => [c.address, c.suppressed])).toContainEqual(["bounced@garden.example", "hard_bounce"]);
    const d = await email.createDraft(env.ctx, claude, thread, { body: "x", to: ["bounced@garden.example"] });
    expect(d.suppressed.map((s) => s.address)).toEqual(["bounced@garden.example"]);
    expect(await fails(email.sendDraft(env.ctx, bea, d.id, { revision: d.revision, allow_new_recipients: true }))).toBe("409 suppressed");
  });

  test("mail adds its sender and a send its recipients; search, filters, edit and remove; removing keeps the mail", async () => {
    const { thread } = await newThread("dana@shop.example");
    const mailed = (await contacts.listContacts(env.ctx, bea, { q: "dana@shop" })).contacts[0]!;
    expect(mailed).toMatchObject({ address: "dana@shop.example", name: "Customer", source: "thread", threads: 1 });
    expect((await contacts.getContact(env.ctx, bea, mailed.id)).mail.map((t) => [t.id, t.channel_path])).toEqual([[thread, "general"]]);
    expect((await contacts.listContacts(env.ctx, bea, { filter: "hand" })).contacts.map((c) => c.address)).not.toContain("dana@shop.example");
    expect((await contacts.listContacts(env.ctx, bea, { filter: "threads" })).contacts.map((c) => c.address)).toContain("dana@shop.example");
    expect(await fails(contacts.addContactByHand(env.ctx, bea, { address: "DANA@shop.example", name: "Dana" }))).toBe("409 contact_exists");
    expect(await fails(contacts.addContactByHand(env.ctx, bea, { address: "not an address", name: "X" }))).toBe("422 bad_address");
    expect(await fails(contacts.addContactByHand(env.ctx, bea, { address: "x@y.example" }))).toBe("422 missing_name");
    expect(await fails(contacts.addContactByHand(env.ctx, bea, { address: "x@y.example", name: "A‮B" }))).toBe("422 bad_contact");
    const e = await contacts.editContact(env.ctx, bea, mailed.id, { name: "Dana Ruiz", note: "Prefers mail in the morning." });
    expect(e).toMatchObject({ name: "Dana Ruiz", summary: { text: "Prefers mail in the morning.", by: "bea" }, address: "dana@shop.example" });
    expect(await fails(contacts.editContact(env.ctx, bea, mailed.id, { address: "other@shop.example" }))).toBe("422 bad_contact");
    expect(await fails(contacts.removeContact(env.ctx, bea, mailed.id))).toBe("403 forbidden");
    await contacts.removeContact(env.ctx, ada, mailed.id);
    expect((await contacts.listContacts(env.ctx, bea, { q: "dana" })).contacts).toEqual([]);
    expect((await env.sql`select count(*)::int n from email_inbound where thread_id = ${thread}`)[0]!["n"]).toBe(1);
    // A later mail adds them back.
    await receive(`From: Dana <dana@shop.example>\r\nTo: ${SUPPORT}\r\nSubject: Again\r\nMessage-ID: <dana-${++n}@shop.example>\r\n\r\nHi\r\n`);
    expect((await contacts.listContacts(env.ctx, bea, { q: "dana" })).contacts.length).toBe(1);
  });

  test("a contact is never a member, and an untrusted actor or a member who writes no email reads no book", async () => {
    expect(await fails(contacts.listContacts(env.ctx, { ...bea, untrusted: true }))).toBe("403 forbidden");
    const c = await contacts.addContactByHand(env.ctx, bea, { address: "rosa@school.example", name: "Rosa" });
    expect((await env.sql`select count(*)::int n from members where id = ${c.id}`)[0]!["n"]).toBe(0);
  });
});

describe("Needs me, channel rows and Ops", () => {
  test("an inbound mail's row names its sender and shows its text, not the fence or headers; a follow-up moves it from Open to Waiting", async () => {
    const { thread } = await newThread("dana@customer.example");
    const rowIn = async (state: string) => (await channelThreads(env.ctx, bea, "general", { state, limit: 100 })).threads.find((t) => t.id === thread);
    const open = await rowIn("open");
    expect(open!.last).toEqual({ author: { id: null, handle: "dana@customer.example", name: "Customer", kind: "contact" }, body: expect.stringMatching(/^Hello, order \d+ is broken\.$/) });
    // A follow-up parks it: off Open, on Waiting.
    await sendWithFollowUp(thread);
    expect((await getThread(env.sql, thread)).state).toBe("waiting");
    expect(await rowIn("open")).toBeUndefined();
    expect(await rowIn("waiting")).toMatchObject({ state: "waiting", email: { follow_up: { state: "waiting" } } });
    // The reply reopens the wait: back on Open, its row the reply's sender and text.
    await replyFrom(thread, "dana@customer.example");
    expect((await rowIn("open"))!.last).toMatchObject({ author: { handle: "dana@customer.example", kind: "contact" }, body: "Here you go." });
  });

  test("a mail whose To and Cc fill the row's read prefix previews as its subject", async () => {
    const many = (k: string) => Array.from({ length: 80 }, (_, i) => `${k}-colleague-number-${i}@big-team.example`).join(",\r\n ");
    const r = await receive(`From: Customer <erin@customer.example>\r\nTo: ${SUPPORT},\r\n ${many("to")}\r\nCc: ${many("cc")}\r\nSubject: Quarterly order\r\nMessage-ID: <wide-${++n}@customer.example>\r\n\r\nHello all.\r\n`);
    const [post] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${r.thread!} and kind in ('root', 'post') order by id desc limit 1`;
    expect(post!.body.indexOf("Subject:")).toBeGreaterThan(4000);
    const row = (await channelThreads(env.ctx, bea, "general", { state: "open", limit: 100 })).threads.find((t) => t.id === r.thread);
    expect(row!.last).toMatchObject({ author: { handle: "erin@customer.example", kind: "contact" }, body: "Quarterly order" });
  });

  test("channel rows carry the email chips; status shows the queues and recent receipts to admins", async () => {
    const { thread } = await newThread();
    await email.createDraft(env.ctx, claude, thread, { body: "Unsent" });
    const rows = await channelThreads(env.ctx, bea, "general", { state: "open", limit: 100 });
    expect(rows.threads.find((t) => t.id === thread)).toMatchObject({ email: { drafts: 1, follow_up: null, reopened: false } });
    const st = await email.emailStatus(env.ctx, ada);
    expect(st.queues).toMatchObject({ deferred: 0 });
    expect(st.receipts!.some((r) => r.thread_id === thread && r.disposition === "posted")).toBe(true);
    expect(st.domains[0]!.routes[0]!.mail_threads).toBeGreaterThan(0);
    expect((await email.emailStatus(env.ctx, bea)).receipts).toBeNull();
  });
});
