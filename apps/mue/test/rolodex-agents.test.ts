// Rolodex, step 5: what an agent the configuration names writes itself, its undo, and What's new (ADR 0024).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { newId, sha256 } from "../src/domain/ids.ts";
import type { Problem } from "../src/domain/problem.ts";
import { reasonText, wordsOf } from "../src/domain/rolodex.ts";
import { droppedContactAgents } from "../src/domain/run-adapters.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft as configDraft, dropContactAgents, mergeDraft } from "../src/server/config.ts";
import * as changes from "../src/server/contact-changes.ts";
import * as contacts from "../src/server/contacts.ts";
import * as email from "../src/server/email.ts";
import { buildApp } from "../src/server/http.ts";
import * as people from "../src/server/people.ts";
import * as proposals from "../src/server/proposals.ts";
import { postRoot } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSesMock, type SesMock } from "./ses-mock.ts";

const TAGS = "taxonomy/tags.yaml";
const code = (e: Problem) => `${e.status} ${e.code}`;
const fails = (r: Promise<unknown>) => r.then(() => "ok", (e: Problem) => code(e));

let env: TestEnv, mock: SesMock;
let ada: Actor, bea: Actor, cal: Actor, dan: Actor, eve: Actor, claude: Actor, tally: Actor;
let n = 0;
/** A mail from someone new, on its own thread: outside mail, so an untrusted one. */
const mail = async (from: string, to = "desk") => (await email.snsPost(env.ctx, mock.deliver(`From: Someone <${from}>\r\nTo: ${to}@in.mue.example\r\nSubject: Hello ${++n}\r\nMessage-ID: <ag-${n}@out.example>\r\n\r\nHi\r\n`, { recipients: [`${to}@in.mue.example`] }).body)).thread!;
const thread = async (channel = "front") => (await postRoot(env.ctx, cal, channel, { title: `Review ${++n}`, body: "What we heard" })).id;
/** A run on a thread, as its token would act. */
const run = async (on: string, who = claude): Promise<Actor> => {
  const claimId = newId("cl");
  await env.sql`update claims set status = 'ended' where thread_id = ${on}`;
  await env.sql`insert into claims (id, thread_id, channel_id, member_id, kind, status, started_at) select ${claimId}, id, channel_id, ${who.memberId}, 'agent', 'active', now() from threads where id = ${on}`;
  const [t] = await env.sql<{ trust: string }[]>`update threads set claim_id = ${claimId}, state = 'claimed' where id = ${on} returning trust`;
  return { ...who, sessionKind: "claim", claimId, ...(t!.trust === "untrusted" ? { untrusted: true } : {}) };
};
const why = { evidence: "Said in the weekly review" };
const someone = async (name: string) => (await contacts.addContactByHand(env.ctx, bea, { address: `${name}@out.example`, name: name[0]!.toUpperCase() + name.slice(1) })).address;
const person = async (address: string, who = bea) => (await contacts.getContact(env.ctx, who, address)).contact;
const tagsOf = async (address: string) => (await person(address)).tags.map((t) => t.tag);
const news = async (who: Actor, opts = {}) => (await changes.whatsNew(env.ctx, who, opts)).changes;
const about = async (who: Actor, address: string) => (await news(who)).filter((c) => c.contact.address === address);
const timeline = async (address: string, who = bea) => (await contacts.contactTimeline(env.ctx, who, address, "changes")).events;
const configure = async (files: Record<string, string>) => { const d = await configDraft(env.ctx, ada, files, "agents"); await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash); };
const agents = (...list: string[]) => configure({ [TAGS]: `contacts:\n  ignore: ['no-reply@*']\n  agents: [${list.join(", ")}]\n` });

beforeAll(async () => {
  env = await testEnv();
  mock = startSesMock();
  env.ctx.emailOptions = mock.providerOptions();
  ada = env.actor("ada");
  const human = (id: string, name: string) => `id: ${id}\nname: ${name}\nkind: human\nrole: member\n`;
  const grants = (who: string) => `access:\n  grants:\n    read: [${who}]\n    post: [${who}]\n    reply: [${who}]\n`;
  await configure({
    "ops/email.yaml": `${mock.emailYaml()}limits: { per_address_minute: 1000000, per_sender_hour: 1000000 }\n`,
    "people/members/bea.yaml": human("mb_agbea", "Bea"), "people/members/cal.yaml": human("mb_agcal", "Cal"), "people/members/dan.yaml": human("mb_agdan", "Dan"), "people/members/eve.yaml": human("mb_ageve", "Eve"),
    "people/members/tally.yaml": "id: mb_agtally\nname: Tally\nkind: agent\nrole: member\nsteward: ada\n",
    "channels/vault/channel.yaml": `schema: 1\nid: ch_agvault\ntitle: Vault\n${grants("member:cal, member:claude")}`,
    "channels/front/channel.yaml": `schema: 1\nid: ch_agfront\ntitle: Front\n${grants("member:ada, member:bea, member:cal, member:eve, member:claude, member:tally")}`,
    "channels/shed/channel.yaml": `schema: 1\nid: ch_agshed\ntitle: Shed\n${grants("member:bea, member:cal")}    work: [member:claude, member:tally]\n`,
    "ops/email/mue.example.yaml": "routes:\n  - address: desk\n    channel: front\n  - address: vaultdesk\n    channel: vault\n",
  });
  await agents("claude");
  const now = await active(env.ctx), actor = (h: string): Actor => ({ memberId: now.byHandle.get(h)!, sessionKind: "cli" });
  bea = actor("bea"), cal = actor("cal"), dan = actor("dan"), eve = actor("eve"), claude = actor("claude"), tally = actor("tally");
});
afterAll(async () => {
  mock.stop();
  await env.close();
});

describe("who may write", () => {
  test("an agent the configuration names, from its own thread, with one line of why: it is on the person at once, marked as its own", async () => {
    const june = await someone("june"), th = await thread(), agent = await run(th);
    const r = await changes.tag(env.ctx, agent, june, { tag: "concern:SSO", ...why });
    expect(r).toMatchObject({ tag: "concern:sso", added: true, change: expect.stringMatching(/^cx_/) });
    const w = await changes.note(env.ctx, agent, june, { body: "Renewal depends on **single sign-on**.", thread: th, ...why });
    expect(w).toMatchObject({ added: true, change: r.change, note: { agent: true, by: "claude", source: "thread", evidence: why.evidence, thread: { id: th } } });
    const c = await person(june);
    expect(c.tags).toMatchObject([{ id: expect.stringMatching(/^xt_/), agent: true, tag: "concern:sso", by: "claude", proposed_by: null, source: "thread", evidence: why.evidence, thread: th }]);
    expect(c.notes).toMatchObject([{ agent: true, body: "Renewal depends on **single sign-on**." }]);
    expect(reasonText({ kind: "tag", tag: c.tags[0]! }, [], wordsOf("sso"))).toContain(why.evidence);
    // Again, it is there already, and nothing is written twice.
    expect(await changes.tag(env.ctx, agent, june, { tag: "concern:sso", ...why })).toMatchObject({ added: false });
    expect(await changes.note(env.ctx, agent, june, { body: "Renewal depends on **single sign-on**.", ...why })).toMatchObject({ added: false, note: { id: w.note!.id } });
    expect((await person(june)).notes.length).toBe(1);
    // A person's own are not an agent's.
    await changes.tag(env.ctx, bea, june, { tag: "stage:Trial" });
    expect((await person(june)).tags.at(-1)).toMatchObject({ agent: false, by: "bea", source: "manual", evidence: null });
  });

  test("a run on a thread with outside mail only proposes, though its agent is listed; also when the mail came while it worked", async () => {
    const th = await mail("rosa@out.example"), agent = await run(th);
    expect(agent.untrusted).toBe(true);
    for (const who of [agent, { ...agent, untrusted: false }]) {
      const said = await changes.tag(env.ctx, who, "rosa@out.example", { tag: "concern:sso", ...why }).catch((e: Problem) => e.message);
      expect(said).toMatch(/reads outside mail.*mue contacts propose/);
      expect(await fails(changes.note(env.ctx, who, "rosa@out.example", { body: "N", ...why }))).toBe("403 forbidden");
    }
    expect(await tagsOf("rosa@out.example")).toEqual([]);
    expect(await proposals.propose(env.ctx, agent, "rosa@out.example", { tags: ["concern:sso"], thread: th })).toMatchObject({ tags: ["concern:sso"] });
    const own = await thread(), later = await run(own);
    await env.sql`update threads set trust = 'untrusted' where id = ${own}`;
    expect(await fails(changes.tag(env.ctx, later, "rosa@out.example", { tag: "stage:lead", ...why }))).toBe("403 forbidden");
  });

  test("nobody else's run: not an agent that is not listed, not one whose claim is over, not from another thread; and nothing but a tag or a note", async () => {
    const olga = await someone("olga"), th = await thread(), agent = await run(th), input = { tag: "stage:lead", ...why };
    const other = await run(await thread(), tally);
    expect(await changes.tag(env.ctx, other, olga, input).catch((e: Problem) => e.message)).toMatch(/@tally is not one of the agents.*mue contacts propose/);
    expect(await fails(changes.tag(env.ctx, claude, olga, { tag: "stage:lead" }))).toBe("403 forbidden"); // no run at all
    expect(await fails(changes.tag(env.ctx, agent, olga, { ...input, thread: await thread() }))).toBe("403 forbidden");
    for (const [bad, want] of [[{ tag: "stage:lead" }, "422 missing_evidence"], [{ ...input, evidence: "a\nb" }, "422 bad_contact"], [{ ...input, evidence: "x".repeat(281) }, "422 bad_contact"], [{ ...input, tag: "mood" }, "422 bad_tag"], [{ ...input, note: "x" }, "422 bad_contact"], [{}, "422 missing_tag"]] as const) {
      expect([bad, await fails(changes.tag(env.ctx, agent, olga, bad))]).toEqual([bad, want]);
    }
    for (const call of [() => contacts.editContact(env.ctx, agent, olga, { summary: "x" }), () => contacts.untagContact(env.ctx, agent, olga, "x:y"), () => contacts.addContactByHand(env.ctx, agent, { address: "new@out.example", name: "New" }), () => contacts.ignoreContact(env.ctx, agent, olga, true)]) expect(await fails(call())).toBe("403 forbidden");
    const { change } = await changes.tag(env.ctx, agent, olga, input);
    for (const who of [agent, claude, dan]) for (const call of [changes.undo, changes.redo]) expect(await fails(call(env.ctx, who, change!))).toBe("403 forbidden");
    // Someone ignored, someone the agent does not know, and an evidence given by hand.
    await contacts.ignoreContact(env.ctx, bea, olga, true);
    expect(await fails(changes.tag(env.ctx, agent, olga, { ...input, tag: "stage:x" }))).toBe("409 contact_ignored");
    expect(await fails(changes.tag(env.ctx, agent, "nobody@out.example", input))).toBe("404 not_found");
    expect(await fails(changes.tag(env.ctx, bea, olga, input))).toBe("422 bad_tag");
    await env.sql`update threads set claim_id = null where id = ${th}`;
    expect(await fails(changes.tag(env.ctx, agent, "june@out.example", { ...input, tag: "stage:late" }))).toBe("403 forbidden");
  });

  test("in a channel its agent works in and does not read: a note or a tag is written once, and it is given its own note back and nobody else's", async () => {
    const uma = await someone("uma"), th = await thread("shed"), agent = await run(th);
    const rows = async (body: string) => (await env.sql`select 1 from email_contact_notes where thread_id = ${th} and body = ${body}`).length;
    const first = await changes.note(env.ctx, agent, uma, { body: "Renews in May", ...why });
    expect(first).toMatchObject({ added: true, note: { body: "Renews in May", by: "claude", mine: true, evidence: why.evidence, thread: { id: th, channel_path: "shed" } } });
    const again = await changes.note(env.ctx, agent, uma, { body: "Renews in May", ...why });
    expect(again).toMatchObject({ added: false, note: { id: first.note!.id } });
    expect(await rows("Renews in May")).toBe(1);
    expect(await changes.tag(env.ctx, agent, uma, { tag: "stage:trial", ...why })).toMatchObject({ added: true });
    expect(await changes.tag(env.ctx, agent, uma, { tag: "stage:trial", ...why })).toMatchObject({ added: false });
    // What a person or another agent wrote there stays hidden, also when it is what this run would write: that is there already, whoever wrote it.
    await contacts.addNote(env.ctx, bea, uma, { body: "Asked for a discount", thread: th });
    const theirs = await changes.note(env.ctx, agent, uma, { body: "Asked for a discount", ...why });
    expect(theirs).toMatchObject({ added: false, note: null });
    expect(await rows("Asked for a discount")).toBe(1);
    for (const r of [first, again, theirs]) expect(r.contact.notes).toEqual([]);
    // Undone, it is not written again.
    await changes.undo(env.ctx, bea, first.note!.id);
    expect(await fails(changes.note(env.ctx, agent, uma, { body: "Renews in May", ...why }))).toBe("409 undone_before");
  });

  test("its spelling names a company nobody has yet, and renames none", async () => {
    const [ann, abe, amy] = [await someone("ann"), await someone("abe"), await someone("amy")];
    const label = async (a: string) => (await person(a)).tags[0]!.label;
    const agent = await run(await thread());
    await changes.tag(env.ctx, agent, ann, { tag: "company:HAZEL Lane", ...why });
    expect(await label(ann)).toBe("HAZEL Lane");
    await contacts.tagContact(env.ctx, bea, abe, "company:Hazel Lane");
    await changes.tag(env.ctx, agent, amy, { tag: "company:HAZEL LANE", ...why });
    for (const a of [ann, abe, amy]) expect(await label(a)).toBe("Hazel Lane");
  });
});

describe("undo", () => {
  test("anyone who uses Rolodex takes it off, whole or one part, and puts it back; the agent does not add it again from the same thread", async () => {
    const una = await someone("una"), th = await thread(), agent = await run(th);
    const { change } = await changes.tag(env.ctx, agent, una, { tag: "concern:Tea & Cake", ...why });
    await changes.tag(env.ctx, agent, una, { tag: "stage:trial", ...why });
    await changes.note(env.ctx, agent, una, { body: "Likes tea", ...why });
    expect(await changes.undo(env.ctx, cal, change!)).toMatchObject({ change, undone: true, agent: "claude", notes: 1, added: [{ tag: "concern:tea-cake" }, { tag: "stage:trial", label: "Trial" }] });
    expect(await person(una)).toMatchObject({ tags: [], notes: [] });
    expect(await fails(changes.undo(env.ctx, bea, change!))).toBe("409 already_undone");
    const again = async (who = agent) => [await fails(changes.tag(env.ctx, who, una, { tag: "stage:trial", ...why })), await fails(changes.note(env.ctx, who, una, { body: "Likes tea", ...why }))];
    expect(await again()).toEqual(["409 undone_before", "409 undone_before"]);
    expect(await again(await run(th))).toEqual(["409 undone_before", "409 undone_before"]); // a later run of the same thread
    expect(await changes.redo(env.ctx, bea, change!)).toMatchObject({ undone: false, notes: 1, added: [{ tag: "concern:tea-cake" }, { tag: "stage:trial" }] });
    const c = await person(una);
    expect(c).toMatchObject({ tags: [{ tag: "concern:tea-cake", by: "claude", agent: true }, { tag: "stage:trial" }], notes: [{ body: "Likes tea", by: "claude" }] });
    expect(await fails(changes.redo(env.ctx, bea, change!))).toBe("409 not_undone");
    // One tag of it, and one note.
    expect(await changes.undo(env.ctx, bea, c.tags[1]!.id)).toMatchObject({ added: [{ tag: "stage:trial" }], notes: 0 });
    expect(await tagsOf(una)).toEqual(["concern:tea-cake"]);
    expect(await changes.undo(env.ctx, bea, c.notes[0]!.id)).toMatchObject({ added: [], notes: 1 });
    expect(await about(bea, una)).toMatchObject([{ id: change, can: "undo", undone: null, tags: [{ tag: "concern:tea-cake", undone: null }, { tag: "stage:trial", undone: { by: "bea" } }], notes: [{ undone: { by: "bea" } }] }]);
    // What it writes next is another change; and another thread is other evidence.
    const next = await changes.tag(env.ctx, await run(th), una, { tag: "stage:paying", ...why });
    expect(next.change).not.toBe(change);
    expect(await changes.tag(env.ctx, await run(await thread()), una, { tag: "stage:trial", ...why })).toMatchObject({ added: true });
    // With some of it there, a part is redone by its own ID; a tag someone put back since stays as it is.
    expect(await fails(changes.redo(env.ctx, bea, change!))).toBe("409 not_undone");
    expect(await changes.redo(env.ctx, bea, c.tags[1]!.id)).toMatchObject({ added: [], notes: 0, already: [{ tag: "stage:trial", by: "claude" }] });
    expect(await changes.redo(env.ctx, bea, c.notes[0]!.id)).toMatchObject({ added: [], notes: 1 });
  });

  test("redo of a change puts back what its last undo took off: a tag replaced by hand before that stays off, and who did it is kept", async () => {
    const ida = await someone("ida"), agent = await run(await thread());
    const { change } = await changes.tag(env.ctx, agent, ida, { tag: "role:cook", ...why });
    await changes.tag(env.ctx, agent, ida, { tag: "stage:lead", ...why });
    await contacts.editContact(env.ctx, bea, ida, { role: "Baker" });
    expect(await changes.undo(env.ctx, cal, change!)).toMatchObject({ added: [{ tag: "stage:lead" }] });
    expect(await changes.redo(env.ctx, cal, change!)).toMatchObject({ added: [{ tag: "stage:lead" }], already: [] });
    expect((await tagsOf(ida)).sort()).toEqual(["role:baker", "stage:lead"]);
    // Pressed twice, it does not go on to what was taken off by hand.
    expect(await fails(changes.redo(env.ctx, cal, change!))).toBe("409 not_undone");
    expect((await about(bea, ida))[0]!.tags).toMatchObject([{ tag: "role:cook", undone: { by: "bea" } }, { tag: "stage:lead", undone: null }]);
    // By its own ID, it comes back.
    const cook = (await contacts.tagHistory(env.ctx, bea, ida, "role:cook")).history[0]!.id;
    expect(await changes.redo(env.ctx, cal, cook)).toMatchObject({ added: [{ tag: "role:cook" }] });
  });

  test("redo by someone who knew the person only by the undone note leaves a tag added by hand since, and names who added it only if they see the person", async () => {
    await mail("kit@out.example", "vaultdesk");
    const kit = "kit@out.example", agent = await run(await thread());
    const { change } = await changes.tag(env.ctx, agent, kit, { tag: "stage:lead", ...why });
    await changes.note(env.ctx, agent, kit, { body: "Met at the fair", ...why });
    const tag = (await person(kit)).tags[0]!.id;
    await changes.undo(env.ctx, bea, change!);
    await contacts.tagContact(env.ctx, cal, kit, "stage:lead");
    // The tag taken off last, by someone else: the note stays off, and Bea still does not see them.
    await env.sql`update email_contact_tags set undone_at = undone_at + interval '1 second' where id = ${tag}`;
    expect(await fails(contacts.getContact(env.ctx, bea, kit))).toBe("404 not_found");
    expect(await changes.redo(env.ctx, bea, change!)).toMatchObject({ added: [], notes: 0, already: [{ tag: "stage:lead", by: null }] });
    await env.sql`update email_contact_tags set undone_at = undone_at - interval '1 second' where id = ${tag}`;
    // The note back, they know them, and see whose the tag is.
    expect(await changes.redo(env.ctx, bea, change!)).toMatchObject({ added: [], notes: 1, already: [{ tag: "stage:lead", by: "cal" }] });
    expect(await person(kit)).toMatchObject({ tags: [{ tag: "stage:lead", by: "cal", agent: false }], notes: [{ body: "Met at the fair" }] });
  });

  test("a note there or undone is not proposed again from its thread, by any agent; the same words from another thread are", async () => {
    const th = await mail("pam@out.example"), pam = "pam@out.example", note = "Asks about SSO";
    const waits = async () => (await contacts.getContact(env.ctx, bea, pam)).proposals.map((p) => p.note ?? p.tag);
    await env.sql`update threads set trust = 'trusted' where id = ${th}`;
    const agent = await run(th), { change } = await changes.note(env.ctx, agent, pam, { body: note, ...why });
    await changes.note(env.ctx, agent, pam, { body: "Likes calls", ...why });
    await changes.undo(env.ctx, bea, (await person(pam)).notes.find((x) => x.body === note)!.id);
    expect(change).toMatch(/^cx_/);
    // Their reply came: from now on its runs only propose.
    await env.sql`update threads set trust = 'untrusted' where id = ${th}`;
    for (const who of [claude, tally]) for (const body of [note, "Likes calls"]) await proposals.propose(env.ctx, await run(th, who), pam, { note: body, thread: th });
    expect(await waits()).toEqual([]);
    await proposals.propose(env.ctx, await run(th), pam, { note: "Asks about SAML", thread: th });
    const other = await mail(pam);
    await proposals.propose(env.ctx, await run(other), pam, { note, thread: other });
    expect(await waits()).toEqual(["Asks about SAML", note]);
  });

  test("a dismissal that was undone refuses nothing: nobody has decided", async () => {
    const wes = await someone("wes"), th = await thread(), agent = await run(th);
    await proposals.propose(env.ctx, bea, wes, { tags: ["stage:lead"], note: "Bakes", thread: th });
    const { proposals: open } = await contacts.getContact(env.ctx, bea, wes);
    const { change } = await proposals.dismiss(env.ctx, bea, wes, { ids: open.map((x) => x.id) });
    const write = async () => [await fails(changes.tag(env.ctx, agent, wes, { tag: "stage:lead", ...why })), await fails(changes.note(env.ctx, agent, wes, { body: "Bakes", ...why }))];
    expect(await write()).toEqual(["409 undone_before", "409 undone_before"]);
    await proposals.undo(env.ctx, bea, change);
    expect(await write()).toEqual(["ok", "ok"]);
  });

  test("a tag of an agent's taken off or replaced by hand, or turned down when it was proposed, does not come back from its thread either", async () => {
    const max = await someone("max"), th = await thread(), agent = await run(th);
    await changes.tag(env.ctx, agent, max, { tag: "role:Cook", ...why });
    await contacts.editContact(env.ctx, bea, max, { role: "Baker" });
    expect(await fails(changes.tag(env.ctx, agent, max, { tag: "role:cook", ...why }))).toBe("409 undone_before");
    expect(await tagsOf(max)).toEqual(["role:baker"]);
    // The thread had its proposal turned down by a person.
    await proposals.propose(env.ctx, bea, max, { tags: ["stage:lead"], note: "Bakes", thread: th });
    const { proposals: open } = await contacts.getContact(env.ctx, bea, max);
    await proposals.dismiss(env.ctx, bea, max, { ids: open.map((x) => x.id) });
    expect(await fails(changes.tag(env.ctx, agent, max, { tag: "stage:lead", ...why }))).toBe("409 undone_before");
    expect(await fails(changes.note(env.ctx, agent, max, { body: "Bakes", ...why }))).toBe("409 undone_before");
  });

  test("a tag whose group left the configuration is put back: any group works, one an agent started too", async () => {
    const gus = await someone("gus"), agent = await run(await thread());
    const { change } = await changes.tag(env.ctx, agent, gus, { tag: "stage:trial", ...why });
    await changes.tag(env.ctx, agent, gus, { tag: "technical:yes", ...why });
    await changes.undo(env.ctx, bea, change!);
    await configure({ [TAGS]: "contacts:\n  agents: [claude]\n  tags: [{ group: concern }]\n" });
    try {
      expect(await changes.redo(env.ctx, bea, change!)).toMatchObject({ undone: false, added: [{ tag: "stage:trial" }, { tag: "technical:yes" }] });
      expect((await tagsOf(gus)).sort()).toEqual(["stage:trial", "technical:yes"]);
    } finally {
      await agents("claude");
    }
  });
});

describe("the timeline and What's new", () => {
  test("one agent's changes to one person at one time are one row, in both, with what undoes it", async () => {
    const kim = await someone("kim"), th = await thread(), agent = await run(th);
    const { change } = await changes.tag(env.ctx, agent, kim, { tag: "concern:sso", ...why });
    await changes.note(env.ctx, agent, kim, { body: "Asked twice", evidence: "Asked again on Friday" });
    await contacts.tagContact(env.ctx, bea, kim, "stage:lead");
    const row = { id: change, agent: true, by: "claude", tags: [{ tag: "concern:sso", label: "Sso", undone: null }], notes: [{ body: "Asked twice" }], from: [{ ...why, id: th, channel_path: "front" }, { evidence: "Asked again on Friday", id: th }], undone: null, can: "undo" };
    expect(await about(bea, kim)).toMatchObject([row]);
    expect(await timeline(kim)).toMatchObject([{ kind: "changes", by: "bea", person: true, added: ["stage:lead"] }, { kind: "agent", ...row }]);
    await changes.undo(env.ctx, bea, change!);
    expect((await timeline(kim)).filter((e) => e.kind === "agent")).toMatchObject([{ undone: { by: "bea" }, can: "redo" }]);
    // The undone note's words are for who undid it, and for administrators.
    expect(await Promise.all([bea, ada, cal].map(async (who) => (await about(who, kim))[0]!.notes[0]!.body))).toEqual(["Asked twice", "Asked twice", null]);
    // An agent reads it, and can undo nothing.
    expect((await about(claude, kim))[0]).toMatchObject({ can: null });
    expect(await fails(changes.whatsNew(env.ctx, dan, {}))).toBe("403 forbidden");
  });

  test("a later time is another change; What's new goes back 14 days, or as asked, by source", async () => {
    const lee = await someone("lee"), th = await thread(), agent = await run(th);
    const old = await changes.tag(env.ctx, agent, lee, { tag: "concern:old", ...why });
    await env.sql`update email_contact_tags set added_at = now() - interval '15 days' where change_id = ${old.change!}`;
    const recent = await changes.tag(env.ctx, agent, lee, { tag: "concern:new", ...why });
    expect(recent.change).not.toBe(old.change);
    expect((await about(bea, lee)).map((c) => c.id)).toEqual([recent.change!]);
    const ids = async (opts: object) => (await news(bea, opts)).filter((c) => c.contact.address === lee).map((c) => c.id);
    expect(await ids({ since: "20d", by: "agents" })).toEqual([recent.change!, old.change!]);
    expect([await ids({ source: "email" }), await ids({ source: "thread" })]).toEqual([[], [recent.change!]]);
    for (const [bad, want] of [[{ by: "people" }, "422 bad_by"], [{ since: "soon" }, "422 bad_since"], [{ since: "99999999999d" }, "422 bad_since"], [{ since: "999999d" }, "422 bad_since"], [{ since: "-000001-01-01" }, "422 bad_since"], [{ since: "99999-01-01" }, "422 bad_since"], [{ since: "+099999-01-01" }, "422 bad_since"], [{ source: "telemetry" }, "422 bad_source"]] as const) expect(await fails(changes.whatsNew(env.ctx, bea, bad))).toBe(want);
  });

  test("what someone accepted from an agent is there under them; a suggestion of a teammate's is not", async () => {
    const th = await mail("ned@out.example");
    await proposals.propose(env.ctx, await run(th), "ned@out.example", { tags: ["stage:trial", "concern:price"], note: "Asks for a discount", thread: th });
    const { waiting } = await changes.whatsNew(env.ctx, bea, {});
    expect(waiting).toBeGreaterThan(0);
    const card = (await contacts.getContact(env.ctx, bea, "ned@out.example")).proposals;
    const { change } = await proposals.accept(env.ctx, bea, "ned@out.example", { accept: [card[0]!.id, card[2]!.id], leave: [card[1]!.id] });
    expect((await changes.whatsNew(env.ctx, bea, {})).waiting).toBe(waiting - 1);
    const row = { id: change, agent: false, by: "bea", proposed_by: ["claude"], tags: [{ tag: "stage:trial" }], notes: [{ body: "Asks for a discount" }], from: [{ evidence: null, id: th }], can: "undo" };
    expect(await about(cal, "ned@out.example")).toMatchObject([row]);
    expect(await timeline("ned@out.example")).toMatchObject([{ kind: "agent", ...row }]);
    // Undone, redone and undone again it is still one row, and its proposals wait again.
    await changes.undo(env.ctx, cal, change);
    await changes.redo(env.ctx, cal, change);
    expect(await timeline("ned@out.example")).toMatchObject([{ kind: "agent", undone: null, can: "undo" }]);
    expect(await changes.undo(env.ctx, cal, change)).toMatchObject({ agent: null, undone: true });
    expect(await timeline("ned@out.example")).toMatchObject([{ kind: "agent", undone: { by: "cal" }, can: "redo" }]);
    expect((await contacts.getContact(env.ctx, bea, "ned@out.example")).proposals.length).toBe(3);

    const sue = await someone("sue");
    await proposals.propose(env.ctx, cal, sue, { tags: ["stage:lead"] });
    const s = (await contacts.getContact(env.ctx, bea, sue)).proposals;
    await proposals.accept(env.ctx, bea, sue, { accept: s.map((x) => x.id) });
    expect(await about(bea, sue)).toEqual([]);
    expect(await timeline(sue)).toMatchObject([{ kind: "changes", added: ["stage:lead"], person: true }]);
  });

  test("from a closed channel: the tag and who wrote it for all who know them, evidence, link and note for who reads it; and nobody met only there", async () => {
    const vic = await someone("vic"), th = await thread("vault"), agent = await run(th);
    const secret = { evidence: "The zeppelin plan" };
    const { change } = await changes.tag(env.ctx, agent, vic, { tag: "concern:speed", ...secret });
    await changes.note(env.ctx, agent, vic, { body: "Wants a zeppelin", ...secret });
    await mail("hid@out.example", "vaultdesk");
    const hidden = await changes.tag(env.ctx, agent, "hid@out.example", { tag: "concern:zeppelin", ...secret });
    expect(await about(bea, vic)).toMatchObject([{ id: change, tags: [{ tag: "concern:speed" }], notes: [], from: [], can: "undo" }]);
    expect(await about(cal, vic)).toMatchObject([{ notes: [{ body: "Wants a zeppelin" }], from: [{ ...secret, id: th }] }]);
    const all = [await news(bea), await contacts.listContacts(env.ctx, bea, { q: "zeppelin" }), await contacts.getContact(env.ctx, bea, vic), await timeline(vic), await contacts.tagHistory(env.ctx, bea, vic, "concern:speed")];
    expect(JSON.stringify(all)).not.toMatch(/eppelin|hid@/);
    expect((await news(cal)).some((c) => c.contact.address === "hid@out.example")).toBe(true);
    expect(await fails(changes.undo(env.ctx, bea, hidden.change!))).toBe("404 not_found");
    // Bea undoes what she sees of it; the note she does not know of stays.
    expect(await changes.undo(env.ctx, bea, change!)).toMatchObject({ added: [{ tag: "concern:speed" }], notes: 0 });
    expect(await person(vic, cal)).toMatchObject({ tags: [], notes: [{ body: "Wants a zeppelin" }] });
    // Someone a note alone made known is still there for who undid it, to put back.
    const mine = async (who: Actor) => (await about(who, "hid@out.example")).filter((c) => c.id !== hidden.change);
    const other = await changes.note(env.ctx, await run(await thread()), "hid@out.example", { body: "Seen at the fair", ...why });
    expect(await mine(bea)).toMatchObject([{ id: other.change }]);
    await changes.undo(env.ctx, bea, other.change!);
    expect(await fails(contacts.getContact(env.ctx, bea, "hid@out.example"))).toBe("404 not_found");
    expect(await about(bea, "hid@out.example")).toMatchObject([{ id: other.change, can: "redo", notes: [{ body: "Seen at the fair" }] }]);
    expect(await about(eve, "hid@out.example")).toEqual([]);
    expect(await fails(changes.redo(env.ctx, eve, other.change!))).toBe("404 not_found");
    expect(await changes.redo(env.ctx, bea, other.change!)).toMatchObject({ notes: 1 });
    expect((await person("hid@out.example")).notes.length).toBe(1);
  });
});

describe("the configuration", () => {
  test("a person removed takes their own agent off the list with them (ADR 0027)", async () => {
    await configure({
      "people/members/fay.yaml": "id: mb_agfay\nname: Fay\nkind: human\nrole: member\n",
      "people/members/fay-agent.yaml": "id: mb_agfayown\nname: Fay's agent\nkind: agent\nrole: member\nsteward: fay\nmanager: fay\nown_agent_of: fay\n",
    });
    await agents("claude", "fay-agent");
    await people.remove(env.ctx, ada, "fay");
    expect((await active(env.ctx)).contacts).toMatchObject({ agents: ["claude"], ignore: ["no-reply@*"] });
  });

  test("names agents that exist, once; a member removed comes off it; an older server's configuration has none of it", async () => {
    const said = (list: string) => configDraft(env.ctx, ada, { [TAGS]: `contacts:\n  agents: [${list}]\n` }, "bad").then(() => "ok", (e: Problem) => JSON.stringify(e.extra));
    expect(await said("bea")).toContain("'bea' is not an agent here");
    expect(await said("ghost")).toContain("'ghost' is not an agent here");
    expect(await said("'@claude'")).toContain("is not an agent here");
    expect(await said("claude, claude")).toContain("listed twice");
    // Only an administrator names one.
    const d = await configDraft(env.ctx, bea, { [TAGS]: "contacts:\n  agents: [claude, tally]\n" }, "me too").catch((e: Problem) => e);
    expect("id" in d ? await fails(mergeDraft(env.ctx, bea, d.id, d.version, d.diff_hash)) : code(d as Problem)).toBe("403 forbidden");
    await agents("claude", "tally");
    await people.remove(env.ctx, ada, "tally");
    expect((await active(env.ctx)).contacts).toMatchObject({ agents: ["claude"], ignore: ["no-reply@*"] });

    expect(parse(droppedContactAgents({ [TAGS]: "contacts:\n  ignore: ['a@*'] # robots\n  agents: [claude]\n" })[TAGS]!)).toEqual({ contacts: { ignore: ["a@*"] } });
    expect(droppedContactAgents({ [TAGS]: "contacts:\n  ignore: ['a@*']\n" })).toEqual({});
    expect((await dropContactAgents(env.ctx)).revisions).toBeGreaterThan(1);
    expect(await dropContactAgents(env.ctx)).toEqual({ revisions: 0 });
    env.ctx.snapshots.clear();
    expect((await active(env.ctx)).contacts).toMatchObject({ agents: [], ignore: ["no-reply@*"] });
    await agents("claude");
  });
});

test("from the terminal: a run writes with its evidence, and a person reads what changed, undoes and redoes it", async () => {
  const server = Bun.serve({ port: 0, fetch: (req) => buildApp(env.ctx).fetch(req) });
  const home = mkdtempSync(`${tmpdir()}/mue-agents-cli-`);
  const mueAs = (token: string) => async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli/main.ts`, ...args], {
      env: { PATH: process.env["PATH"]!, HOME: home, TMPDIR: tmpdir(), MUE_CONFIG_DIR: home, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return exit ? `${exit} ${err}` : out;
  };
  try {
    const mue = mueAs(await createSession(env.ctx, bea.memberId, "cli"));
    const ty = await someone("ty"), agent = await run(await thread());
    const token = await createSession(env.ctx, claude.memberId, "claim"), claim = mueAs(token);
    await env.sql`update sessions set claim_id = ${agent.claimId!} where token_hash = ${sha256(token)}`;
    expect(await claim("contacts", "tag", ty, "concern:sso")).toMatch(/--evidence/);
    expect(await claim("contacts", "tag", ty, "concern:sso", "stage:trial", "--evidence", "Said by @cal in the review")).toBe("added concern:sso\nadded stage:trial\n");
    expect(await claim("contacts", "note", "add", ty, "--body", "Renews in May", "--evidence", "Said by @cal in the review")).toMatch(/^added; everyone who can read #front can read it\ncn_\w+ agent @claude/);
    // From a channel its agent works in and does not read: the same answers.
    const shed = await thread("shed"), zoe = await someone("zoe-shed"), shedRun = await run(shed);
    await env.sql`update sessions set claim_id = ${shedRun.claimId!} where token_hash = ${sha256(token)}`;
    const add = (body: string) => claim("contacts", "note", "add", zoe, "--body", body, "--evidence", "Said in the review");
    expect(await add("Moves in June")).toMatch(/^added; everyone who can read #shed can read it\ncn_\w+ agent @claude/);
    expect(await add("Moves in June")).toMatch(/^already there\ncn_\w+ agent @claude/);
    await contacts.addNote(env.ctx, bea, zoe, { body: "Has a dog", thread: shed });
    expect(await add("Has a dog")).toBe("already there\n");
    await env.sql`update sessions set claim_id = ${agent.claimId!} where token_hash = ${sha256(token)}`;
    const said = await mue("contacts", "changes", "--by", "agents", "--since", "14d");
    expect(said).toMatch(/agent @claude added concern:sso, stage:trial and a note to Ty <ty@out\.example>\n    Renews in May\n    why: Said by @cal in the review · th_\w+ #front Review \d+\n    undo: mue contacts undo cx_/);
    expect(said).toMatch(/\d+ changes by agents since /);
    const change = said.split("Ty <ty@out.example>")[1]!.match(/cx_\w+/)![0];
    expect(await mue("contacts", "show", ty)).toMatch(/concern:sso.*agent @claude [\d-]+: Said by @cal in the review \(undo: mue contacts undo xt_/);
    expect(await mue("contacts", "why", ty, "concern:sso")).toMatch(/added by agent @claude \(thread\): Said by @cal in the review th_\w+ \(undo: mue contacts undo xt_/);
    expect(await mue("contacts", "undo", change)).toMatch(/^undone: took concern:sso, stage:trial and the note off Ty; @claude will not add it again from the same thread \(redo: mue contacts redo cx_/);
    expect(await claim("contacts", "tag", ty, "concern:sso", "--evidence", "Said")).toMatch(/^\d .*@bea decided against concern:sso on Ty/s);
    expect(await mue("contacts", "timeline", ty)).toMatch(/agent @claude added .* · undone by @bea/);
    expect(await mue("contacts", "redo", change)).toMatch(/^redone\nadded concern:sso, stage:trial and a note to Ty/);
    // A part undone alone says so beside what redoes it; who may undo nothing is given no such line, nor another's undone words.
    const [trial, note] = [(await person(ty)).tags.find((t) => t.tag === "stage:trial")!.id, (await person(ty)).notes[0]!.id];
    for (const id of [trial, note]) await mue("contacts", "undo", id);
    const parts = await mue("contacts", "changes");
    expect(parts).toContain(`\n    stage:trial (undone by @bea) · redo: mue contacts redo ${trial}\n    a note (undone by @bea) · redo: mue contacts redo ${note}\n      Renews in May\n    why: `);
    expect(parts).toContain(`\n    undo: mue contacts undo ${change}\n`);
    expect(await claim("contacts", "timeline", ty)).toMatch(/\n    stage:trial \(undone by @bea\)\n    a note \(undone by @bea\)\n      \(a note that was undone\)\n/);
    expect(await mue("contacts", "redo", note)).toMatch(/^redone\nadded a note to Ty/);
    expect(await mue("contacts", "redo", trial)).toMatch(/^redone\nadded stage:trial to Ty/);
    expect(await mue("contacts", "changes")).not.toMatch(new RegExp(`redo (${trial}|${note})`));
    expect(await mue("contacts", "tag", ty, "role:x", "--evidence", "why")).toMatch(/^\d .*takes no evidence/s);
    expect(await mue("contacts", "changes", "today")).toMatch(/^2 .*takes flags/);
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
