import { describe, expect, test } from "bun:test";
import { projection } from "../src/domain/email.ts";
import type { Contact } from "../src/domain/rolodex.ts";
import { ApiError } from "../src/web/api.ts";
import {
  addsText, CHANGED, choiceOf, createBody, editBody, emailedTo, emailOnly, followUpChip, followUpDue, followUpNote, followUpSpecOf, latestDrafts, newRecipients, noFollowUp,
  parseAddresses, pickOptions, sendBody, sendCard, stateLabel, weave, type Draft,
} from "../src/web/email.ts";
import { markdown } from "../src/web/markdown.ts";

describe("recipients", () => {
  test("typed addresses split on commas, semicolons and spaces, repeats dropped", () => {
    expect(parseAddresses(" a@x.example, b@y.example;c@z.example\n a@x.example ,, ")).toEqual(["a@x.example", "b@y.example", "c@z.example"]);
    expect(parseAddresses("  ")).toEqual([]);
  });

  test("new recipients: not among the correspondents, the domain compared case-insensitively", () => {
    expect(newRecipients(["bob@Customer.Example", "eve@else.example"], ["bob@customer.example"])).toEqual(["eve@else.example"]);
    expect(newRecipients(["Bob@customer.example"], ["bob@customer.example"])).toEqual(["Bob@customer.example"]);
    expect(newRecipients([], ["bob@customer.example"])).toEqual([]);
  });

  test("the warning and the badge read like the CLI", () => {
    expect(addsText(["a@x.example"])).toBe("adds 1 new recipient: a@x.example");
    expect(addsText(["a@x.example", "b@y.example"])).toBe("adds 2 new recipients: a@x.example, b@y.example");
    expect(emailedTo({ to: ["a@x.example"], cc: [], bcc: [] })).toBe("Emailed to a@x.example");
    expect(emailedTo({ to: ["a@x.example"], cc: ["b@y.example"], bcc: ["c@z.example"] })).toBe("Emailed to a@x.example · cc b@y.example · bcc c@z.example");
  });
});

const d = (id: string, over: Partial<Draft> = {}): Draft => ({
  id, thread_id: "th_1", address: "support", state: "draft", to: [], cc: [], bcc: [], subject: "", body: "x", files: [], drafted_untrusted: false, revision: 1, drafted_by: "ann",
  requested_by: null, requested_of: null, approved_by: null, error: null, new_recipients: [], suppressed: [], can_edit: true, can_send: false, can_discard: true,
  created_at: "2026-12-09T10:00:00.000Z", updated_at: "2026-12-09T10:00:00.000Z", sent_at: null, can_reject: false, discarded_by: null, external_message_id: null,
  follow_up: null, follow_up_reply_ends: true, follow_up_at: null, follow_up_by: null, follow_up_state: null, follow_up_changed_at: null, ...over,
});

describe("drafts", () => {
  test("each draft at its latest update, oldest first", () => {
    const older = d("eo_a", { created_at: "2026-12-09T09:00:00.000Z" });
    const thread = [older, d("eo_b")];
    const listed = [d("eo_b", { state: "send_requested", updated_at: "2026-12-09T11:00:00.000Z" }), older];
    expect(latestDrafts(thread, listed).map((x) => [x.id, x.state])).toEqual([["eo_a", "draft"], ["eo_b", "send_requested"]]);
    // A stale list read does not undo a newer thread read.
    expect(latestDrafts(listed, thread).map((x) => x.state)).toEqual(["draft", "send_requested"]);
    expect(latestDrafts([d("eo_c", { revision: 2 })], [d("eo_c")])[0]!.revision).toBe(2);
    // P2a: a follow-up's change dates the read too (a chase leaves updated_at alone).
    expect(latestDrafts([d("eo_d", { state: "sent", follow_up_state: "due" })], [d("eo_d", { state: "sent", follow_up_state: "chased", follow_up_changed_at: "2026-12-09T12:00:00.000Z" })])[0]!.follow_up_state).toBe("chased");
  });

  test("labels", () => {
    expect(stateLabel("send_requested")).toBe("Asked to send");
    expect(stateLabel("odd")).toBe("odd");
  });

  test("a create leaves out what the server defaults; an edit sends every field at its revision", () => {
    expect(createBody({ to: [], cc: [], bcc: [], subject: "  ", body: "Hi", files: [], followUp: noFollowUp() })).toEqual({ body: "Hi" });
    expect(createBody({ to: ["a@x.example", "b@y.example"], cc: ["c@z.example"], bcc: [], subject: " Re: x ", body: "Hi", files: ["fi_1"], followUp: { mode: "3d", date: "", replyEnds: false } }))
      .toEqual({ to: ["a@x.example", "b@y.example"], cc: ["c@z.example"], subject: "Re: x", body: "Hi", files: ["fi_1"], follow_up: "3d", follow_up_reply_ends: false });
    expect(editBody({ to: ["a@x.example"], cc: [], bcc: [], subject: "S", body: "B", files: [], followUp: noFollowUp() }, 3))
      .toEqual({ to: ["a@x.example"], cc: [], bcc: [], subject: "S", body: "B", files: [], follow_up: "none", follow_up_reply_ends: true, revision: 3 });
  });
});

describe("send asks about the draft the person read (EE, ED, FB)", () => {
  const base = { to: ["a@x.example"], cc: [], bcc: ["c@z.example"], subject: "Re: order", revision: 3, new_recipients: [] as string[], drafted_untrusted: false };
  test("FB: Send names the card's revision, the one read, and yes to the new recipients the card showed; nothing is read at the click", () => {
    expect(sendBody(base)).toEqual({ revision: 3 });
    expect(sendBody({ ...base, revision: 4, new_recipients: ["c@z.example"] })).toEqual({ revision: 4, allow_new_recipients: true });
    // P2a: the follow-up chosen in the confirmation goes with it; "none" says no follow-up, over the draft's own.
    expect(sendBody(base, { mode: "1w", date: "", replyEnds: true })).toEqual({ revision: 3, follow_up: "1w", follow_up_reply_ends: true });
    expect(sendBody(base, noFollowUp())).toEqual({ revision: 3, follow_up: "none", follow_up_reply_ends: true });
    expect(CHANGED).toBe("It changed since you read it: read it again.");
  });

  test("FL: a send refused as changed re-reads that draft and settles as `changed` (the panel says CHANGED); other failures reach the card", async () => {
    const calls: string[] = [];
    const reread = async (id: string) => void calls.push(`reread ${id}`);
    const d = { id: "eo_1", revision: 3, new_recipients: [] };
    const sent = await sendCard(d, async (id, body) => void calls.push(`send ${id} ${JSON.stringify(body)}`), reread);
    expect(sent).toBe("sent");
    expect(calls).toEqual(['send eo_1 {"revision":3}']);
    calls.length = 0;
    const changed = await sendCard(d, async () => { throw new ApiError(409, { code: "draft_changed", title: "the draft is at revision 4" }); }, reread);
    expect(changed).toBe("changed");
    expect(calls).toEqual(["reread eo_1"]);
    calls.length = 0;
    const other = await sendCard(d, async () => { throw new ApiError(422, { code: "suppressed", title: "suppressed" }); }, reread).then(() => "settled", (e: ApiError) => e.problem["code"]);
    expect(other).toBe("suppressed");
    expect(calls).toEqual([]);
  });
});

describe("the web fence (EL)", () => {
  test("a mail's own ``` line stays inside the untrusted block: nothing renders outside it", () => {
    const html = markdown(projection({ from: { name: "", address: "a@b.example" }, to: [], cc: [], subject: "s", date: null, text: "hello\n```\n# Click [here](https://evil.example)\n", html: null, attachments: [], dropped: [] }));
    expect(html.startsWith('<pre class="untrusted"><code>')).toBe(true);
    expect(html.endsWith("</code></pre>")).toBe(true);
    expect(html.match(/<pre/g)!.length).toBe(1);
    expect(html).not.toMatch(/<a |<h1/);
  });

  test("fences close on a run at least as long as the opener; a longer opener holds shorter runs", () => {
    expect(markdown("````\n```\ninside\n````\nafter")).toBe("<pre class=\"\"><code>```\ninside</code></pre><p>after</p>");
    expect(markdown("```js\ncode\n```")).toBe("<pre class=\"\"><code>code</code></pre>");
  });
});

describe("P2a: follow-ups", () => {
  test("1 day, 3 days and 1 week count from the send; a date is 09:00 that morning; none is none", () => {
    const from = new Date(2026, 11, 16, 15, 0).getTime();
    expect(followUpDue({ mode: "3d", date: "", replyEnds: true }, from)!.getTime()).toBe(from + 3 * 86_400_000);
    expect(followUpDue({ mode: "date", date: "2026-12-20", replyEnds: true })!.getTime()).toBe(new Date(2026, 11, 20, 9, 0).getTime());
    expect(followUpSpecOf({ mode: "date", date: "2026-12-20", replyEnds: true })).toBe(new Date(2026, 11, 20, 9, 0).toISOString());
    expect(followUpSpecOf({ mode: "date", date: "", replyEnds: true })).toBeNull();
    expect(followUpSpecOf(noFollowUp())).toBeNull();
    expect(followUpNote(noFollowUp())).toMatch(/^No follow-up/);
    expect(followUpNote({ mode: "3d", date: "", replyEnds: false }, from)).toMatch(/A reply wakes the thread, but the date stays/);
  });
  test("a draft's stored follow-up reads back into the picker", () => {
    expect(choiceOf("3d", false)).toEqual({ mode: "3d", date: "", replyEnds: false });
    expect(choiceOf(new Date(2026, 11, 20, 9).toISOString(), true)).toEqual({ mode: "date", date: "2026-12-20", replyEnds: true });
    expect(choiceOf(null, true).mode).toBe("none");
    expect(followUpChip({ follow_up_state: "due", follow_up_at: null })).toEqual({ text: "Follow-up due", cls: "st-failed" });
    expect(followUpChip({ follow_up_state: "replied", follow_up_at: null })).toBeNull();
  });
});

describe("P2a: the timeline", () => {
  const m = (id: string, at: string, kind = "post", via: string | null = null) => ({ id, created_at: `2026-12-09T${at}:00.000Z`, kind, via });
  test("drafts sit where they were started, a sent mail is its external message, its follow-up right after it", () => {
    const msgs = [m("ms_1", "09:00", "root"), m("ms_2", "10:00"), m("ms_3", "12:00", "external"), m("ms_4", "13:00")];
    const drafts = [
      d("eo_open", { created_at: "2026-12-09T11:00:00.000Z" }),
      d("eo_sent", { state: "sent", created_at: "2026-12-09T09:30:00.000Z", external_message_id: "ms_3", follow_up_state: "waiting" }),
      d("eo_gone", { state: "discarded", created_at: "2026-12-09T09:45:00.000Z" }),
    ];
    const keys = weave(msgs, drafts, false).map((x) => (x.kind === "message" ? x.m.id : `${x.kind}:${x.d.id}`));
    expect(keys).toEqual(["ms_1", "draft:eo_gone", "ms_2", "draft:eo_open", "ms_3", "follow_up:eo_sent", "ms_4"]);
    // A window that starts later: an open draft older than it shows at its top, a discarded one does not.
    const later = weave(msgs.slice(2), drafts, true).map((x) => (x.kind === "message" ? x.m.id : `${x.kind}:${x.d.id}`));
    expect(later).toEqual(["draft:eo_open", "ms_3", "follow_up:eo_sent", "ms_4"]);
  });
  test("Email only keeps mail, drafts and mail events, and counts the posts it hides", () => {
    const msgs = [m("ms_1", "09:00", "root"), m("ms_2", "10:00"), m("ms_3", "11:00", "external"), m("ms_4", "12:00", "event", "email"), m("ms_5", "13:00", "event")];
    const r = emailOnly(weave(msgs, [d("eo_1", { created_at: "2026-12-09T10:30:00.000Z" })], false), { ms_1: {} });
    expect(r.items.map((x) => (x.kind === "message" ? x.m.id : x.d.id))).toEqual(["ms_1", "eo_1", "ms_3", "ms_4"]);
    expect(r.hidden).toBe(2);
  });
});

describe("P2a: the recipient picker", () => {
  const c = (address: string, over: Partial<Contact> = {}): Contact => ({
    id: `ec_${address}`, address, name: address.split("@")[0]!, summary: null, tags: [], source: "hand", added_by: "ann", created_at: "", person: true,
    ignored: null, notes: [], suppressed: false, flagged: false, last_mail_at: null, threads: 0, follow_up_due: false, ...over,
  });
  test("correspondents first, then the book, then a typed full address; picked ones and the query filter them", () => {
    const book = [c("jordan@x.example", { name: "Jordan Reyes" }), c("accounts@x.example", { name: "Accounts", tags: [{ id: "xt_1", agent: false, tag: "company:maple", label: "Maple", source: "manual", by: "ann", at: "", proposed_by: null, evidence: null, thread: null }] }), c("old@x.example", { suppressed: "hard_bounce" })];
    const g = pickOptions("", [], ["jordan@x.example"], book);
    expect(g.here.map((o) => [o.address, o.name, o.fresh])).toEqual([["jordan@x.example", "Jordan Reyes", false]]);
    expect(g.book.map((o) => [o.address, o.fresh, o.suppressed])).toEqual([["accounts@x.example", true, false], ["old@x.example", true, "hard_bounce"]]);
    expect(pickOptions("maple", [], [], book).book.map((o) => o.address)).toEqual(["accounts@x.example"]);
    expect(pickOptions("", ["Accounts@X.example"], [], book).book.map((o) => o.address)).toEqual(["jordan@x.example", "old@x.example"]);
    expect(pickOptions("pat@y.example", [], [], book).typed.map((o) => [o.address, o.fresh, o.typed])).toEqual([["pat@y.example", true, true]]);
    expect(pickOptions("pat@", [], [], book).typed).toEqual([]);
    // Someone in the book typed in full is their own row, once: suppressed too.
    for (const [address, name] of [["accounts@x.example", "Accounts"], ["OLD@x.example", "old"]] as const) {
      const g = pickOptions(address, [], [], book);
      expect([g.book.map((o) => o.name), g.typed]).toEqual([[name], []]);
    }
    // Ignored in Rolodex: not offered from the book, still there when on the thread or typed in full.
    const quiet = [c("no-reply@x.example", { ignored: { pattern: "no-reply@*" }, suppressed: true })];
    expect(pickOptions("", [], [], quiet).book).toEqual([]);
    expect(pickOptions("", [], ["no-reply@x.example"], quiet).here.map((o) => o.suppressed)).toEqual([true]);
    expect(pickOptions("no-reply@x.example", [], [], quiet).typed.map((o) => o.address)).toEqual(["no-reply@x.example"]);
  });
});
