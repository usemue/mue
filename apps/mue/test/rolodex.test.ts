// Rolodex (ADR 0024): finding people outside Mue. The shared rules (slugs, names, search, reasons, order), the book's
// history, who may know about whom (D4, P6), what agents may do (P2), the configuration, the migration and `mue contacts`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { contentHash } from "../src/domain/config.ts";
import {
  DEFAULT_GROUPS, filterTag, find, groupsWith, ignoredBy, initials, lineOf, lineText, markParts, matchingTags, noteLine, NOTE_MAX, offers, parseTag, reasonText, slug, tagLabel, togetherAtOnce, toldReasons, typedValue, vocabulary, wordsOf, writtenTag, type Contact, type ContactNote, type ContactTag,
} from "../src/domain/rolodex.ts";
import { facetGroups } from "../src/domain/doc-tags.ts";
import { Problem } from "../src/domain/problem.ts";
import { droppedContacts } from "../src/domain/run-adapters.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft as configDraft, dropContacts, mergeDraft, snapshotFor } from "../src/server/config.ts";
import * as contacts from "../src/server/contacts.ts";
import { writeDoc } from "../src/server/content.ts";
import { migrate } from "../src/server/db.ts";
import * as email from "../src/server/email.ts";
import { buildApp } from "../src/server/http.ts";
import { postRoot, type ThreadRow } from "../src/server/work.ts";
import { newId } from "../src/domain/ids.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSesMock, type SesMock } from "./ses-mock.ts";

const code = (e: unknown) => (e instanceof Problem ? `${e.status} ${e.code}` : String(e));
const fails = (p: Promise<unknown>) => p.then(() => "ok", code);

describe("the rules the page and the CLI share", () => {
  test("a group typed again after its own prefix is dropped, once, and no other", () => {
    expect(["paying", "stage:paying", " Stage : Paying now ", "stage:", "role:paying", "stage:stage:x"].map((x) => typedValue("stage", x, []))).toEqual(["paying", "paying", "Paying now", "", "role:paying", "stage:x"]);
    expect([typedValue("tech-stack", "Tech Stack: Rust", []), typedValue("concern", "Cares about: SSO", DEFAULT_GROUPS)]).toEqual(["Rust", "SSO"]);
  });

  const tag = (t: string, label = tagLabel(t, DEFAULT_GROUPS)): ContactTag => ({ id: `xt_${t}`, agent: false, tag: t, label, source: "manual", by: "ada", at: "2026-12-01T00:00:00Z", proposed_by: null, evidence: null, thread: null });
  const person = (name: string, address: string, tags: string[] = [], over: Partial<Contact> = {}): Contact => ({
    id: `ec_${address}`, address, name, summary: null, tags: tags.map((t) => tag(t)), source: "thread", added_by: null, created_at: "2026-12-01T00:00:00Z", person: true, ignored: null, notes: [],
    suppressed: false, flagged: false, last_mail_at: null, threads: 0, follow_up_due: false, ...over,
  });
  const told = (r: ReturnType<typeof toldReasons>[number]) => (r.kind === "tag" ? r.tag.tag : r.note.id);
  const summary = (text: string) => ({ text, by: "ada", at: "2026-12-01T00:00:00Z" });

  test("a value is kept as a slug: accents, case, punctuation and spaces go, other scripts stay", () => {
    expect(["Acme Corp", " Café  Zürich ", "Smith & Sons, Ltd.", "Head of Platform, EMEA", "self_host/v2", "A–B", "東京ガーデン", "Ångström", "--", "🌱"].map(slug))
      .toEqual(["acme-corp", "cafe-zurich", "smith-sons-ltd", "head-of-platform-emea", "self-host-v2", "a-b", "東京ガーデン", "angstrom", "", ""]);
  });
  test("a typed tag: a group, a value, and its spelling when the slug loses something", () => {
    const groups = [{ group: "company" }, { group: "concern", labels: { "single-sign-on": "SSO" } }];
    expect(parseTag("company:ACME Corp", groups)).toEqual({ tag: "company:acme-corp", spelling: "ACME Corp" });
    expect(parseTag("Company: acme  corp", groups)).toEqual({ tag: "company:acme-corp", spelling: "" });
    expect(parseTag("concern:sso", groups)).toEqual({ tag: "concern:single-sign-on", spelling: "" });
    for (const bad of ["sso", "company:", "company: --", `company:${"x".repeat(121)}`]) expect(parseTag(bad, groups)).toHaveProperty("problem");
    expect([filterTag("company:Acme Corp"), filterTag("role:"), filterTag("sso"), filterTag("role:!!")]).toEqual(["company:acme-corp", "role:", null, null]);
    // A filter takes a label too; a tag written as it is kept is itself, whatever a label says.
    const sso = [{ group: "concern", labels: { sso: "Single sign-on", "single-sign-on": "SSO" } }];
    expect(["concern:Single  Sign-on", "concern:SSO", "concern:sso", "concern:single-sign-on", "concern:"].map((t) => filterTag(t, sso))).toEqual(["concern:sso", "concern:single-sign-on", "concern:sso", "concern:single-sign-on", "concern:"]);
  });
  test("any group takes a tag: its name is made a slug, and one nobody can write as a tag is refused", () => {
    const groups = [{ group: "company" }, { group: "concern", label: "Cares about", labels: { sso: "Single sign-on" } }, { group: "cost", label: "Concern" }, { group: "a--b" }, { group: "g".repeat(41) }];
    for (const [typed, tag] of [
      ["technical:yes", "technical:yes"], ["Technical:Yes", "technical:yes"], [" Tech  Stack : Rust", "tech-stack:rust"], ["tech_stack:Rust", "tech-stack:rust"], ["Équipe:A", "equipe:a"], ["2026:q1", "2026:q1"], ["constructor:yes", "constructor:yes"],
      [`${"g".repeat(40)}:x`, `${"g".repeat(40)}:x`], [`${"g".repeat(41)}:x`, `${"g".repeat(41)}:x`], ["a--b:x", "a--b:x"],
      // A declared group by its label, so no second one reads the same; its own name goes before another's label.
      ["Cares about:Single Sign-on", "concern:sso"], ["cares-about:SAML", "concern:saml"], ["concern:x", "concern:x"],
    ] as const) expect([typed, parseTag(typed, groups), writtenTag(typed, groups)]).toEqual([typed, expect.objectContaining({ tag }), tag]);
    for (const [bad, why] of [[":yes", "needs a group"], ["  : yes", "needs a group"], ["東京:yes", "cannot name a group"], ["--:yes", "cannot name a group"], [`${"h".repeat(41)}:yes`, "at most 40"], ["technical:", "needs a value"], ["technical: !", "no letter or digit"], [`technical:${"x".repeat(121)}`, "at most 120"], ["technical", "group:value"]] as const) {
      expect([bad, parseTag(bad, groups)]).toEqual([bad, { problem: expect.stringContaining(why) }]);
    }
    expect(["Technical:Yes", "Tech Stack:", "Cares about:sso", "cares-about:sso", "東京:x", ":x"].map((t) => filterTag(t, groups))).toEqual(["technical:yes", "tech-stack:", "concern:sso", "cares-about:sso", null, null]);
  });
  test("groups in use follow the declared ones, A–Z, and filter, count and explain as those do", () => {
    const found = [person("Ann", "ann@x.example", ["technical:yes", "stage:trial"]), person("Bo", "bo@x.example", ["technical:no", "budget:small"]), person("Cy", "cy@x.example")];
    const names = (tags: string[], q = "") => find(found, q, tags, DEFAULT_GROUPS).shown.map((m) => [m.c.name, ...m.why.map((r) => reasonText(r, DEFAULT_GROUPS))]);
    expect([names(["technical:yes"]), names(["technical:no"]), names(["technical:"])]).toEqual([[["Ann", "Technical: Yes"]], [["Bo", "Technical: No"]], [["Cy"]]]);
    expect(names([], "technical:y")).toEqual([["Ann", "Technical: Yes"]]);
    const known = vocabulary(found, DEFAULT_GROUPS), tags = found.map((c) => ({ tags: c.tags.map((t) => t.tag) }));
    expect(groupsWith(DEFAULT_GROUPS, known.map((t) => t.tag)).map((g) => g.group)).toEqual(["company", "role", "concern", "feature", "stage", "budget", "technical"]);
    expect(facetGroups(tags, tags, new Map(), DEFAULT_GROUPS).map((g) => [g.label, ...g.values.map((v) => `${v.label} ${v.count}`)])).toEqual([["Stage", "trial 1", "Not set 2"], ["Budget", "small 1", "Not set 2"], ["Technical", "no 1", "yes 1", "Not set 1"]]);
    expect(matchingTags(known, "Technical:", DEFAULT_GROUPS).map((t) => t.tag)).toEqual(["technical:no", "technical:yes"]);
    expect(offers(known, "yes", []).map((o) => o.tag)).toEqual(["technical:yes"]);
  });
  test("a typed tag shows as the one it is written as: a label as its value, and one that is refused as near as can be", () => {
    const groups = [{ group: "stage", labels: { paying: "Paying customer", won: "customer", star: "★" } }];
    for (const [typed, tag] of [["stage:Paying customer", "stage:paying"], ["stage:paying", "stage:paying"], ["stage:customer", "stage:won"], ["stage:★", "stage:star"], ["stage:Paying Now", "stage:paying-now"]] as const) {
      expect([typed, writtenTag(typed, groups), parseTag(typed, groups)]).toEqual([typed, tag, expect.objectContaining({ tag })]);
    }
    expect([writtenTag("mood:Very odd", groups), writtenTag("stage:!!", groups)]).toEqual(["mood:very-odd", null]);
  });
  test("a tag's name: the configuration's label, else a company's spelling, else plain words", () => {
    const groups = [{ group: "company", labels: { ibm: "IBM" } }, { group: "role" }];
    expect([tagLabel("company:ibm", groups, "Ibm"), tagLabel("company:acme-corp", groups, "ACME Corp"), tagLabel("company:greenway-council", groups), tagLabel("role:site-lead", groups, "Site LEAD"), tagLabel("role:constructor", groups), tagLabel("role:", groups)])
      .toEqual(["IBM", "ACME Corp", "Greenway Council", "Site lead", "Constructor", "Not set"]);
  });
  test("initials come from the name, else from the address", () => {
    expect([["Marcus Lee", "keyholder@larkspur.example"], ["Allotment Office", "plots@allotment-office.example"], ["", "june.okafor@example.net"], ["Inès de la Cruz", "x@y.z"], ["Cher", "c@d.e"]]
      .map(([name, address]) => initials({ name: name!, address: address! }))).toEqual(["ML", "AO", "JO", "ID", "C"]);
  });
  test("a person's line is their first role and company; a second one, or a company that is their own name, stays a tag", () => {
    const cal = person("Cal", "cal@x.example", ["company:greenway-council", "company:hazel-lane", "role:it-lead"]);
    expect(lineText(cal)).toBe("It lead at Greenway Council");
    expect(lineOf(cal).company!.tag).toBe("company:greenway-council");
    expect(lineText(person("Allotment Office", "a@b.c", ["company:allotment-office"]))).toBe("");
  });

  const book = [
    person("Cal Whitaker", "cal@council.example", ["company:greenway-council", "role:it-lead", "concern:sso"], { summary: summary("Decides on sign-in for the council"), last_mail_at: "2026-12-10T00:00:00Z" }),
    person("Hal Brennan", "hal@hazel.example", ["company:hazel-lane", "concern:sso", "concern:data-residency"], { summary: summary("Asked twice about SSO and self-hosting"), last_mail_at: "2026-11-01T00:00:00Z" }),
    person("Dot Fairweather", "dot@hazel.example", ["company:hazel-lane", "role:teacher"], { last_mail_at: "2026-12-20T00:00:00Z" }),
    person("Ed", "ed@crossover.example", ["company:crossover-trust"]),
  ];
  const names = (q: string, tags: string[] = []) => find(book, q, tags, DEFAULT_GROUPS).shown.map((m) => m.c.name);
  const why = (q: string, tags: string[] = []) => find(book, q, tags, DEFAULT_GROUPS).shown.map((m) => m.why.map((r) => reasonText(r, DEFAULT_GROUPS)));

  test("“sso” lists only people who match, each with why: most reasons first, then latest contact", () => {
    // “Crossover” holds the letters s-s-o in an address, which is marked there; the company tag is no reason.
    expect(names("sso")).toEqual(["Hal Brennan", "Cal Whitaker", "Ed"]);
    expect(why("sso")).toEqual([["Cares about: Sso", "in the summary"], ["Cares about: Sso"], ["in the address"]]);
    for (const w of ["sso", "hazel", "it lead", "council", "cal", "concern:s", "a"]) for (const reasons of why(w)) expect(reasons.length).toBeGreaterThan(0);
    expect(names("role")).toEqual([]); // a group's name is not something about a person
    expect(names("sso hazel")).toEqual(["Hal Brennan"]);
    expect(names("greenhouse")).toEqual([]);
  });
  test("filters: OR within a group, AND across; a company alone lists its people by latest contact", () => {
    expect(names("", ["company:hazel-lane"])).toEqual(["Dot Fairweather", "Hal Brennan"]);
    expect(names("", ["concern:sso", "concern:data-residency"])).toEqual(["Hal Brennan", "Cal Whitaker"]);
    expect(names("", ["concern:sso", "company:hazel-lane"])).toEqual(["Hal Brennan"]);
    expect(why("", ["concern:sso", "company:hazel-lane"])).toEqual([["Cares about: Sso"]]);
    expect(names("", ["role:"])).toEqual(["Hal Brennan", "Ed"]);
  });
  test("what the line already says is not told again as a reason", () => {
    const m = find(book, "council sso", [], DEFAULT_GROUPS).shown[0]!;
    expect(m.why.length).toBe(4);
    expect(toldReasons(m.c, m.why, wordsOf("council sso")).map(told)).toEqual(["concern:sso"]);
    // Found by its slug, the line's company has no mark: it is told.
    const slugged = find(book, "greenway-council", [], DEFAULT_GROUPS).shown[0]!;
    expect(toldReasons(slugged.c, slugged.why, wordsOf("greenway-council")).map(told)).toEqual(["company:greenway-council"]);
    // Picked as a filter, it is there to read.
    const picked = find(book, "", ["company:greenway-council"], DEFAULT_GROUPS).shown[0]!;
    expect(toldReasons(picked.c, picked.why, [])).toEqual([]);
  });
  test("a note's words find its person and are the reason, told by the line they are in", () => {
    const note: ContactNote = { id: "cn_1", agent: false, evidence: null, body: "# Call\n\n- wants **one sign-in** for staff\n- hates forms", source: "manual", by: "ada", proposed_by: null, mine: false, at: "2026-12-01T00:00:00Z", edited_at: null, thread: null };
    const c = person("Cal", "cal@x.example", ["concern:sso"], { notes: [note] });
    const why = (q: string) => find([c], q, [], DEFAULT_GROUPS).shown.flatMap((m) => m.why.map((r) => reasonText(r, DEFAULT_GROUPS, wordsOf(q))));
    expect(why("SIGN-in")).toEqual(["Note: wants one sign-in for staff · @ada"]);
    expect(why("forms")).toEqual(["Note: hates forms · @ada"]);
    expect(why("sso forms")).toEqual(["Cares about: Sso", "Note: hates forms · @ada"]); // each word may be somewhere else
    expect(why("forms telephone")).toEqual([]);
    const found = find([c], "forms", [], DEFAULT_GROUPS).shown[0]!;
    expect(toldReasons(c, found.why, ["forms"]).map(told)).toEqual(["cn_1"]);
  });
  test("a note's line is cut around the word, and is plain text", () => {
    expect(noteLine("> `quoted`\nnext", [])).toBe("quoted");
    const long = `${"a ".repeat(200)}needle ${"b ".repeat(200)}`, line = noteLine(long, ["needle"]);
    expect([line.startsWith("…"), line.endsWith("…"), line.includes("needle"), line.length <= 162]).toEqual([true, true, true, true]);
    expect(noteLine("short", ["nowhere"])).toBe("short");
  });
  test("what one member did within ten minutes is one line of the timeline", () => {
    const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min));
    expect(togetherAtOnce([
      { at: at(0), by: "bea", person: true }, { at: at(0), by: "bea", added: "company:a" }, { at: at(1), by: "cal", added: "stage:lead" }, { at: at(2), by: "bea", summary: "wrote" }, { at: at(30), by: "bea", removed: "company:a" },
    ])).toEqual([
      { kind: "changes", at: at(30), by: "bea", person: false, added: [], removed: ["company:a"], summary: null },
      { kind: "changes", at: at(2), by: "bea", person: true, added: ["company:a"], removed: [], summary: "wrote" },
      { kind: "changes", at: at(1), by: "cal", person: false, added: ["stage:lead"], removed: [], summary: null },
    ]);
  });
  test("a question offers the tags its words name, and keeps the other words", () => {
    const known = vocabulary(book, DEFAULT_GROUPS);
    expect(offers(known, "budget SSO", []).map((o) => [o.tag, o.people, o.rest])).toEqual([["concern:sso", 2, "budget"]]);
    expect(offers(known, "sso", ["concern:sso"])).toEqual([]);
    expect(matchingTags(known, "company:Hazel L", DEFAULT_GROUPS).map((t) => t.tag)).toEqual(["company:hazel-lane"]);
    expect(matchingTags(known, "lane", DEFAULT_GROUPS).map((t) => t.tag)).toEqual(["company:hazel-lane"]);
    expect(matchingTags(known, "role:hazel", DEFAULT_GROUPS)).toEqual([]);
  });
  test("matches are marked in place, accents or not, on any text", () => {
    expect(markParts("Inès at Zürich", wordsOf("ines zur"))).toEqual(["", "Inès", " at ", "Zür", "ich"]);
    expect(markParts("Inès", wordsOf("inès"))).toEqual(["", "Inès", ""]);
    expect(markParts("🌱 İstanbul (a+b)", wordsOf("ist a+b"))).toEqual(["🌱 ", "İst", "anbul (", "a+b", ")"]);
    expect(markParts("nothing", [])).toEqual(["nothing"]);
    // A tag's label is matched at the start of a word, and marked only there.
    expect(markParts("Lesson Association SSO", wordsOf("sso"), true)).toEqual(["Lesson Association ", "SSO", ""]);
    expect(markParts("Allotment Association", wordsOf("sso a"), true)).toEqual(["Allotment Association"]);
    const t = performance.now();
    markParts("a".repeat(2000), wordsOf(Array.from({ length: 60 }, (_, i) => "a".repeat(i + 1)).join(" ")));
    expect(performance.now() - t).toBeLessThan(500);
  });
  test("ignore patterns are globs of whole addresses", () => {
    const p = ["No-Reply@*", "*@mailer.example"];
    expect([ignoredBy("no-reply@shop.example", p), ignoredBy("x@mailer.example", p), ignoredBy("i-no-reply@shop.example", p)]).toEqual(["No-Reply@*", "*@mailer.example", null]);
  });
});

describe("the book", () => {
  let env: TestEnv, mock: SesMock;
  let ada: Actor, bea: Actor, cal: Actor, claude: Actor;
  let n = 0;
  const app = () => buildApp(env.ctx);
  const mail = async (from: string, to = "rolodesk", name = "Someone") => {
    const r = await email.snsPost(env.ctx, mock.deliver(`From: ${name} <${from}>\r\nTo: ${to}@in.mue.example\r\nSubject: Hello ${++n}\r\nMessage-ID: <rx-${n}@out.example>\r\n\r\nHi\r\n`, { recipients: [`${to}@in.mue.example`] }).body);
    return r.thread!;
  };
  const list = async (who: Actor, o: Parameters<typeof contacts.listContacts>[2] = {}) => (await contacts.listContacts(env.ctx, who, o)).contacts.map((c) => c.address).sort();
  const configure = async (files: Record<string, string>) => {
    const d = await configDraft(env.ctx, env.snap.byHandle.get("ada")!, files, "rolodex").catch((e: Problem) => { throw new Error(JSON.stringify(e.extra)); });
    await mergeDraft(env.ctx, env.actor("ada"), d.id, d.version, d.diff_hash);
  };

  beforeAll(async () => {
    env = await testEnv();
    mock = startSesMock();
    env.ctx.emailOptions = mock.providerOptions();
    await configure({
      "ops/email.yaml": `${mock.emailYaml()}limits: { per_address_minute: 1000000, per_sender_hour: 1000000 }\n`,
      "people/members/bea.yaml": "id: mb_rxbea\nname: Bea\nkind: human\nrole: member\n",
      "people/members/cal.yaml": "id: mb_rxcal\nname: Cal\nkind: human\nrole: member\n",
      "people/members/dan.yaml": "id: mb_rxdan\nname: Dan\nkind: human\nrole: member\n",
      "channels/vault/channel.yaml": "schema: 1\nid: ch_rxvault\ntitle: Vault\naccess:\n  grants:\n    read: [member:cal]\n    post: [member:cal]\n    reply: [member:cal]\n",
      "channels/front/channel.yaml": "schema: 1\nid: ch_rxfront\ntitle: Front\naccess:\n  grants:\n    read: [member:bea, member:cal, member:claude]\n    post: [member:bea]\n    reply: [member:bea, member:cal, member:claude]\n",
      "ops/email/mue.example.yaml": "routes:\n  - address: rolodesk\n    channel: front\n  - address: rolovault\n    channel: vault\n",
    });
    const now = await active(env.ctx);
    const actor = (h: string): Actor => ({ memberId: now.byHandle.get(h)!, sessionKind: "cli" });
    ada = actor("ada"), bea = actor("bea"), cal = actor("cal"), claude = actor("claude");
  });
  afterAll(async () => {
    mock.stop();
    await env.close();
  });

  test("People are those someone wrote about or added; the rest are addresses", async () => {
    await mail("wren@out.example");
    expect(await list(bea, { view: "people" })).toEqual([]);
    expect(await list(bea, { view: "all" })).toEqual(["wren@out.example"]);
    await contacts.tagContact(env.ctx, bea, "wren@out.example", "role:Gardener");
    await contacts.addContactByHand(env.ctx, bea, { address: "rosa@out.example", name: "Rosa Delgado", tags: ["company:ACME Corp", "company:Second Co"], summary: "Runs the beds" });
    expect(await list(bea, { view: "people" })).toEqual(["rosa@out.example", "wren@out.example"]);
    const rosa = (await contacts.getContact(env.ctx, bea, "ROSA@out.example")).contact;
    expect(rosa).toMatchObject({ summary: { text: "Runs the beds", by: "bea" }, added_by: "bea", last_mail_at: null, person: true });
    expect(rosa.tags.map((t) => [t.tag, t.label, t.by, t.source])).toEqual([["company:acme-corp", "ACME Corp", "bea", "manual"], ["company:second-co", "Second Co", "bea", "manual"]]);
    // One company, one name: whoever it was spelled for.
    await contacts.tagContact(env.ctx, bea, "wren@out.example", "company:acme-corp");
    const wren = async () => (await contacts.getContact(env.ctx, bea, "wren@out.example")).contact.tags.map((t) => t.label);
    expect(await wren()).toEqual(["Gardener", "ACME Corp"]);
    // The spelling given last wins, on a tag that was already there too.
    await contacts.tagContact(env.ctx, bea, "wren@out.example", "company:Acme CORP");
    await contacts.tagContact(env.ctx, bea, "rosa@out.example", "company:ACME corp.");
    expect(await wren()).toEqual(["Gardener", "ACME corp."]);
  });

  test("the line: company and role are replaced where they stand, history kept; a second company never takes over", async () => {
    const line = async () => lineText((await contacts.getContact(env.ctx, bea, "rosa@out.example")).contact);
    await contacts.editContact(env.ctx, bea, "rosa@out.example", { company: "Third Co", role: "Site lead" });
    expect(await line()).toBe("Site lead at Third Co");
    await contacts.editContact(env.ctx, bea, "rosa@out.example", { company: "third co" }); // the same company, no new spelling
    expect(await line()).toBe("Site lead at Third Co");
    await contacts.editContact(env.ctx, bea, "rosa@out.example", { company: "THIRD Co" });
    expect(await line()).toBe("Site lead at THIRD Co");
    await contacts.editContact(env.ctx, bea, "rosa@out.example", { company: "", role: "" });
    expect(await line()).toBe("Second Co");
    // Choosing the company that is already there as a second tag leaves it once.
    await contacts.tagContact(env.ctx, bea, "rosa@out.example", "company:Fourth");
    const r = await contacts.editContact(env.ctx, bea, "rosa@out.example", { company: "Fourth" });
    expect(r.tags.map((t) => t.tag)).toEqual(["company:fourth"]);
    const h = await contacts.tagHistory(env.ctx, bea, "rosa@out.example", "company:Third Co");
    expect(h).toMatchObject({ on: false, history: [{ by: "bea", source: "manual", undone_by: "bea", evidence: null, thread: null }] });
  });

  test("a tag is added once, keeps its history when taken off, and gets its spelling back when put back", async () => {
    expect((await contacts.tagContact(env.ctx, bea, "rosa@out.example", "company:Fourth")).added).toBe(false);
    expect((await contacts.tagContact(env.ctx, bea, "rosa@out.example", "company:eBay Garden")).added).toBe(true);
    await contacts.untagContact(env.ctx, cal, "rosa@out.example", "company:ebay-garden");
    expect(await fails(contacts.untagContact(env.ctx, cal, "rosa@out.example", "company:ebay-garden"))).toBe("404 not_found");
    expect((await contacts.tagContact(env.ctx, cal, "rosa@out.example", "company:ebay-garden")).contact.tags.at(-1)).toMatchObject({ label: "eBay Garden", by: "cal" });
    const h = (await contacts.tagHistory(env.ctx, bea, "rosa@out.example", "company:ebay-garden")).history;
    expect(h.map((x) => [x.by, x.undone_by])).toEqual([["cal", null], ["bea", "cal"]]);
    // Two people adding the same tag at once leave one.
    await Promise.all([bea, cal, ada].map((a) => contacts.tagContact(env.ctx, a, "rosa@out.example", "stage:trial")));
    expect((await env.sql`select count(*)::int n from email_contact_tags where tag = 'stage:trial'`)[0]!["n"]).toBe(1);
  });

  test("what is refused: text that is no tag, unknown fields, long or many-line summaries, hidden characters", async () => {
    const edit = (f: Record<string, unknown>) => fails(contacts.editContact(env.ctx, bea, "rosa@out.example", f));
    for (const bad of ["vip", ":yes", "mood:", "東京:yes", `${"g".repeat(41)}:yes`]) expect([bad, await fails(contacts.tagContact(env.ctx, bea, "rosa@out.example", bad))]).toEqual([bad, "422 bad_tag"]);
    expect(await fails(contacts.tagContact(env.ctx, bea, "rosa@out.example", "mo\u200bod:happy"))).toBe("422 bad_contact");
    expect(await edit({ summary: "x".repeat(281) })).toBe("422 bad_contact");
    expect(await edit({ summary: "two\nlines" })).toBe("422 bad_contact");
    expect(await edit({ company: "A‮B" })).toBe("422 bad_contact");
    expect(await edit({ sumary: "typo" })).toBe("422 bad_contact");
    expect(await edit({})).toBe("422 nothing_to_change");
    expect(await fails(contacts.addContactByHand(env.ctx, bea, { address: "new@out.example", name: "N", tags: ["nope"] }))).toBe("422 bad_tag");
    expect(await list(bea, { q: "new@out" })).toEqual([]); // nothing half-written
    expect(await fails(contacts.listContacts(env.ctx, bea, { view: "everyone" }))).toBe("422 bad_view");
    expect(await fails(contacts.listContacts(env.ctx, bea, { tags: ["sso"] }))).toBe("422 bad_tag");
  });

  test("ignored by hand or by a pattern: out of People, All addresses and suggestions; taken back, the pattern no longer applies", async () => {
    await mail("no-reply@parcel.example");
    await contacts.tagContact(env.ctx, bea, "no-reply@parcel.example", "concern:parcels");
    await contacts.ignoreContact(env.ctx, bea, "wren@out.example", true);
    await configure({ "taxonomy/tags.yaml": "contacts:\n  ignore: ['no-reply@*']\n" });
    expect(await list(bea, { view: "ignored" })).toEqual(["no-reply@parcel.example", "wren@out.example"]);
    expect(await list(bea, { view: "all" })).toEqual(["rosa@out.example"]);
    expect((await contacts.suggestTags(env.ctx, bea, "concern:")).tags).toEqual([]);
    expect((await contacts.getContact(env.ctx, bea, "no-reply@parcel.example")).contact.ignored).toEqual({ pattern: "no-reply@*" });
    expect((await contacts.getContact(env.ctx, bea, "wren@out.example")).contact.ignored).toMatchObject({ by: "bea" });
    for (const a of ["no-reply@parcel.example", "wren@out.example"]) expect((await contacts.ignoreContact(env.ctx, cal, a, false)).ignored).toBeNull();
    expect(await list(bea, { view: "ignored" })).toEqual([]);
  });

  test("someone seen only in a channel you cannot read is not there: lists, search, counts, suggestions, names, opening, writing", async () => {
    const thread = await mail("secret@hidden.example", "rolovault", "Sly Secret");
    await contacts.tagContact(env.ctx, cal, "secret@hidden.example", "company:Hidden Co");
    expect(await list(cal, { q: "secret" })).toEqual(["secret@hidden.example"]);
    const id = (await contacts.getContact(env.ctx, cal, "secret@hidden.example")).contact.id;
    for (const view of [undefined, "people", "all", "ignored"]) {
      const r = await contacts.listContacts(env.ctx, bea, view ? { view } : {});
      expect(JSON.stringify(r)).not.toMatch(/hidden|secret/i);
      const all = await contacts.listContacts(env.ctx, cal, view ? { view } : {});
      expect(all.total - r.total).toBe(view === "ignored" ? 0 : 1);
    }
    expect((await contacts.suggestTags(env.ctx, bea, "hidden")).tags).toEqual([]);
    expect((await contacts.suggestTags(env.ctx, cal, "hidden")).tags.map((t) => [t.tag, t.label, t.people])).toEqual([["company:hidden-co", "Hidden Co", 1]]);
    for (const ref of [id, "secret@hidden.example"]) {
      expect(await fails(contacts.getContact(env.ctx, bea, ref))).toBe("404 not_found");
      expect(await fails(contacts.tagHistory(env.ctx, bea, ref, "company:hidden-co"))).toBe("404 not_found");
      expect(await fails(contacts.tagContact(env.ctx, bea, ref, "stage:lead"))).toBe("404 not_found");
      expect(await fails(contacts.ignoreContact(env.ctx, bea, ref, true))).toBe("404 not_found");
    }
    // Adding them is refused, saying only that the address is there.
    const e = await contacts.addContactByHand(env.ctx, bea, { address: "secret@hidden.example", name: "Guess" }).catch((x: Problem) => x) as Problem;
    expect([code(e), e.extra["contact"]]).toEqual(["409 contact_exists", undefined]);
    const known = await contacts.addContactByHand(env.ctx, cal, { address: "secret@hidden.example", name: "Guess" }).catch((x: Problem) => x) as Problem;
    expect(known.extra["contact"]).toEqual({ id, name: "Sly Secret" });
    // A draft to them names nobody to who may not know them.
    expect([...(await contacts.namesFor(env.sql, await active(env.ctx), bea, ["secret@hidden.example", "rosa@out.example"])).keys()]).toEqual(["rosa@out.example"]);
    // Their thread moves to a channel bea reads: known from then on, as the thread's channel is read live.
    await env.sql`update threads set channel_id = 'ch_rxfront' where id = ${thread}`;
    expect(await list(bea, { q: "secret" })).toEqual(["secret@hidden.example"]);
    await env.sql`update threads set channel_id = 'ch_rxvault' where id = ${thread}`;
    expect(await list(bea, { q: "secret" })).toEqual([]);
  });

  test("added by hand they stay visible, and mail in a closed channel does not show in their last contact", async () => {
    await mail("rosa@out.example", "rolovault", "Rosa");
    const seen = async (who: Actor) => (await contacts.getContact(env.ctx, who, "rosa@out.example"));
    expect((await seen(bea)).contact).toMatchObject({ last_mail_at: null, threads: 0 });
    expect((await seen(bea)).mail).toEqual([]);
    expect((await seen(cal)).contact.last_mail_at).not.toBeNull();
    expect((await seen(cal)).mail.map((m) => m.channel_path)).toEqual(["vault"]);
  });

  test("evidence shows only to who may read its thread", async () => {
    const thread = await mail("evi@out.example", "rolovault");
    await mail("evi@out.example");
    const id = (await contacts.getContact(env.ctx, bea, "evi@out.example")).contact.id;
    await env.sql`insert into email_contact_tags (id, contact_id, tag, source, added_by, evidence, evidence_thread_id)
                  values (${newId("xt")}, ${id}, 'concern:sso', 'email', ${claude.memberId}, 'Asked for it', ${thread})`;
    const of = async (who: Actor) => (await contacts.getContact(env.ctx, who, id)).contact.tags.map((t) => [t.tag, t.by, t.evidence, t.thread]);
    expect(await of(bea)).toEqual([["concern:sso", "claude", null, null]]);
    expect(await of(cal)).toEqual([["concern:sso", "claude", "Asked for it", thread]]);
    expect((await contacts.tagHistory(env.ctx, bea, id, "concern:sso")).history[0]).toMatchObject({ evidence: null, thread: null });
    expect((await contacts.listContacts(env.ctx, bea, { q: "sso" })).contacts.map((c) => c.why)).toEqual([["Cares about: Sso"]]);
  });

  test("a follow-up due and a Bcc count as knowing them, from threads you may read", async () => {
    const thread = await mail("fay@out.example");
    await env.sql`insert into email_outbound (id, thread_id, address, state, to_addrs, bcc_addrs, subject, body, drafted_by, follow_up_state, sent_at)
                  values (${newId("eo")}, ${thread}, 'rolodesk', 'sent', '{fay@out.example}', '{bcc@out.example}', 's', 'b', ${bea.memberId}, 'due', now())`;
    await env.sql`insert into email_contacts (id, address, source) values (${newId("ec")}, 'bcc@out.example', 'thread')`;
    const got = (await contacts.listContacts(env.ctx, bea, { q: "out.example" })).contacts;
    expect(got.find((c) => c.address === "fay@out.example")!.follow_up_due).toBe(true);
    expect(got.find((c) => c.address === "bcc@out.example")!.last_mail_at).not.toBeNull();
    expect(got.find((c) => c.address === "wren@out.example")!.follow_up_due).toBe(false);
    const bcc = await contacts.getContact(env.ctx, bea, "bcc@out.example");
    expect([bcc.contact.threads, bcc.mail.map((m) => m.id)]).toEqual([1, [thread]]);
  });

  test("agents read and do not write; only an administrator deletes; who may not reply on an email channel is refused", async () => {
    expect((await contacts.listContacts(env.ctx, claude, {})).can_edit).toBe(false);
    const writes = (who: Actor) => Promise.all([
      contacts.addContactByHand(env.ctx, who, { address: "agent@out.example", name: "A" }), contacts.editContact(env.ctx, who, "rosa@out.example", { summary: "x" }), contacts.tagContact(env.ctx, who, "rosa@out.example", "stage:lead"),
      contacts.untagContact(env.ctx, who, "rosa@out.example", "stage:trial"), contacts.ignoreContact(env.ctx, who, "rosa@out.example", true), contacts.removeContact(env.ctx, who, "rosa@out.example"),
      contacts.addNote(env.ctx, who, "rosa@out.example", { body: "x" }), contacts.editNote(env.ctx, who, "cn_any", { body: "x" }), contacts.removeNote(env.ctx, who, "cn_any"), contacts.restoreNote(env.ctx, who, "cn_any"),
    ].map(fails));
    const none = Array(10).fill("403 forbidden");
    expect(await writes(claude)).toEqual(none);
    // A person's claim is a run too, not the person.
    expect(await writes({ ...bea, sessionKind: "claim", claimId: "cl_x" })).toEqual(none);
    expect(await fails(contacts.listContacts(env.ctx, { ...claude, sessionKind: "claim", claimId: "cl_x", untrusted: true }))).toBe("403 forbidden");
    expect(await fails(contacts.listContacts(env.ctx, { memberId: "mb_rxdan", sessionKind: "cli" }))).toBe("403 forbidden");
    expect(await fails(contacts.removeContact(env.ctx, bea, "wren@out.example"))).toBe("403 forbidden");
    expect((await contacts.listContacts(env.ctx, ada, {})).can_delete).toBe(true);
    await contacts.removeContact(env.ctx, ada, "wren@out.example");
    expect((await env.sql`select count(*)::int n from email_contact_tags t left join email_contacts c on c.id = t.contact_id where c.id is null`)[0]!["n"]).toBe(0);
  });

  test("a note linked to a thread is only for who reads its channel, and so is who is known from it: list, search, counts, page, timeline, source", async () => {
    // Someone nobody here has mail with: known only by a note about a thread in the closed channel.
    const thread = await mail("vic@out.example", "rolovault");
    await env.sql`insert into email_contacts (id, address, name, source) values ('ec_noted', 'noted@quiet.example', 'Nora Quiet', 'thread')`;
    const written = newId("cn");
    await env.sql`insert into email_contact_notes (id, contact_id, body, added_by, thread_id) values (${written}, 'ec_noted', 'Knows the zeppelin plan', ${cal.memberId}, ${thread})`;
    const { note } = await contacts.addNote(env.ctx, cal, "rosa@out.example", { body: "Rosa asked about the **zeppelin** too", thread });
    expect(note).toMatchObject({ by: "cal", mine: true, source: "manual", edited_at: null, thread: { id: thread, channel_path: "vault", closed: true } });
    const open = (await contacts.addNote(env.ctx, cal, "rosa@out.example", { body: "Prefers mornings" })).note;

    const before = await contacts.listContacts(env.ctx, bea, {}), all = await contacts.listContacts(env.ctx, cal, {});
    expect(JSON.stringify(before)).not.toMatch(/zeppelin|quiet\.example/i);
    expect(all.contacts.map((c) => c.address)).toContain("noted@quiet.example"); // under People: a note is something written about them
    expect(all.contacts.find((c) => c.address === "noted@quiet.example")!.person).toBe(true);
    expect(await list(bea, { q: "zeppelin" })).toEqual([]);
    expect(await list(bea, { q: "mornings" })).toEqual(["rosa@out.example"]);
    const hits = (await contacts.listContacts(env.ctx, cal, { q: "zeppelin" })).contacts;
    expect(hits.map((c) => [c.address, c.why]).sort()).toEqual([["noted@quiet.example", ["Note: Knows the zeppelin plan · @cal"]], ["rosa@out.example", ["Note: Rosa asked about the zeppelin too · @cal"]]]);
    const notes = async (who: Actor) => (await contacts.getContact(env.ctx, who, "rosa@out.example")).contact.notes.map((n) => n.id);
    expect(await notes(bea)).toEqual([open.id]);
    expect(await notes(cal)).toEqual([open.id, note.id]);
    for (const f of [contacts.getContact, contacts.contactTimeline]) expect(await fails(f(env.ctx, bea, "ec_noted"))).toBe("404 not_found");
    for (const id of [written, note.id]) {
      expect(await fails(contacts.noteSource(env.ctx, bea, id))).toBe("404 not_found");
      expect(await fails(contacts.editNote(env.ctx, bea, id, { body: "x" }))).toBe("404 not_found");
      expect(await fails(contacts.removeNote(env.ctx, bea, id))).toBe("404 not_found");
      expect(await fails(contacts.restoreNote(env.ctx, bea, id))).toBe("404 not_found");
    }
    expect(await fails(contacts.addNote(env.ctx, bea, "rosa@out.example", { body: "x", thread }))).toBe("404 not_found"); // nor can one be linked there
    expect(await contacts.noteSource(env.ctx, cal, note.id)).toMatchObject({ by: "cal", contact: { address: "rosa@out.example" }, undone_by: null });

    // The thread moves to a channel bea reads: its notes, and who they make known, come with it.
    await env.sql`update threads set channel_id = 'ch_rxfront' where id = ${thread}`;
    expect(await list(bea, { q: "zeppelin" })).toEqual(["noted@quiet.example", "rosa@out.example"]);
    expect((await contacts.listContacts(env.ctx, bea, {})).total).toBe(before.total + 2); // and who mailed on it
    await env.sql`update threads set channel_id = 'ch_rxvault' where id = ${thread}`;
    expect(await list(bea, { q: "zeppelin" })).toEqual([]);
    // The note that made them known is deleted: its author can no longer open them, but can put it back.
    expect(await contacts.removeNote(env.ctx, cal, written)).toMatchObject({ contact: null, note: { id: written } });
    expect(await fails(contacts.getContact(env.ctx, cal, "ec_noted"))).toBe("404 not_found");
    expect((await contacts.restoreNote(env.ctx, cal, written)).contact).toMatchObject({ id: "ec_noted", person: true });
    await contacts.removeContact(env.ctx, cal, "ec_noted").catch(() => {});
    await env.sql`delete from email_contacts where id = 'ec_noted'`;
    expect((await env.sql`select count(*)::int n from email_contact_notes where id = ${written}`)[0]!["n"]).toBe(0);
  });

  test("a note whose thread link got lost on the way is refused, over HTTP too, and nothing is saved", async () => {
    const vault = await mail("lost@out.example", "rolovault");
    await mail("lost@out.example");
    const token = await createSession(env.ctx, cal.memberId, "cli");
    const post = async (body: unknown) => {
      const r = await app().fetch(new Request("http://test/v1/email/contacts/lost@out.example/notes", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }));
      return r.status;
    };
    const saved = async () => (await env.sql`select n.thread_id from email_contact_notes n join email_contacts c on c.id = n.contact_id where c.address = 'lost@out.example'`).map((r) => r["thread_id"]);
    const body = "vault only";
    for (const lost of [{ thread: "" }, { thread: "  " }, { thread: false }, { thread: 0 }, { thread: [] }, { thread: [vault] }, { thread: { id: vault } }, { thread_id: vault }, { thread_id: null }, { Thread: vault }]) {
      expect([lost, await post({ body, ...lost })]).toEqual([lost, 422]);
    }
    for (const text of [`{"body":"vault only","thread":"${vault}"`, `body=x&thread=${vault}`, `["vault only","${vault}"]`]) expect(await post(text)).toBe(422);
    expect(await saved()).toEqual([]);
    for (const ok of [{ body }, { body, thread: null }, { body, thread: vault }]) expect(await post(ok)).toBe(200);
    expect((await saved()).sort()).toEqual([null, null, vault].sort());
    // Nor does an edit take a thread and leave the note as open as it was.
    const { note } = await contacts.addNote(env.ctx, cal, "lost@out.example", { body });
    expect(await fails(contacts.editNote(env.ctx, cal, note.id, { body: "for the vault", thread: vault }))).toBe("422 bad_note");
    expect((await contacts.noteSource(env.ctx, cal, note.id)).body).toBe(body);
  });

  test("authors edit and delete their own notes, administrators delete any; a deleted one can be put back", async () => {
    const { note } = await contacts.addNote(env.ctx, bea, "rosa@out.example", { body: "  First\r\nline  " });
    expect(note.body).toBe("First\nline");
    const ids = async () => (await contacts.getContact(env.ctx, cal, "rosa@out.example")).contact.notes.map((n) => n.id);
    expect(await fails(contacts.editNote(env.ctx, cal, note.id, { body: "x" }))).toBe("403 forbidden");
    expect(await fails(contacts.editNote(env.ctx, ada, note.id, { body: "x" }))).toBe("403 forbidden");
    expect(await fails(contacts.removeNote(env.ctx, cal, note.id))).toBe("403 forbidden");
    expect((await contacts.editNote(env.ctx, bea, note.id, { body: "First\nline" })).note.edited_at).toBeNull(); // nothing changed
    expect((await contacts.editNote(env.ctx, bea, note.id, { body: "Second" })).note).toMatchObject({ body: "Second", by: "bea" });
    expect((await contacts.noteSource(env.ctx, cal, note.id)).edited_at).not.toBeNull();
    for (const [body, want] of [["  ", "422 missing_body"], [undefined, "422 missing_body"], ["x".repeat(NOTE_MAX + 1), "422 bad_note"], ["a\u202eb", "422 bad_note"]] as const) {
      expect(await fails(contacts.editNote(env.ctx, bea, note.id, { body }))).toBe(want);
      expect(await fails(contacts.addNote(env.ctx, bea, "rosa@out.example", { body }))).toBe(want);
    }
    await contacts.removeNote(env.ctx, ada, note.id);
    expect(await ids()).not.toContain(note.id);
    expect(await list(cal, { q: "second" })).not.toContain("rosa@out.example");
    // Deleted by an administrator: its author does not find it, nor puts it back.
    for (const f of [contacts.noteSource, contacts.restoreNote]) expect(await fails(f(env.ctx, bea, note.id))).toBe("404 not_found");
    expect(await contacts.noteSource(env.ctx, ada, note.id)).toMatchObject({ undone_by: "ada" });
    await contacts.restoreNote(env.ctx, ada, note.id);
    expect(await ids()).toContain(note.id);
    await contacts.removeNote(env.ctx, bea, note.id);
    expect(await fails(contacts.removeNote(env.ctx, bea, note.id))).toBe("404 not_found");
    expect(await fails(contacts.editNote(env.ctx, bea, note.id, { body: "x" }))).toBe("404 not_found");
    expect((await contacts.restoreNote(env.ctx, bea, note.id)).note.body).toBe("Second");
  });

  test("the timeline: a line for each thread, never what a mail says, and what was written about them; notes are not in it", async () => {
    const thread = await mail("tim@out.example"), hidden = await mail("tim@out.example", "rolovault");
    await env.sql`insert into email_outbound (id, thread_id, address, state, to_addrs, bcc_addrs, subject, body, drafted_by, follow_up_state, sent_at)
                  values (${newId("eo")}, ${thread}, 'rolodesk', 'sent', '{tim@out.example}', '{}', 's', 'b', ${bea.memberId}, 'due', now())`;
    await contacts.tagContact(env.ctx, bea, "tim@out.example", "company:Tim & Co");
    await contacts.untagContact(env.ctx, cal, "tim@out.example", "company:tim-co");
    await contacts.editContact(env.ctx, bea, "tim@out.example", { summary: "Mends clocks" });
    await contacts.addNote(env.ctx, bea, "tim@out.example", { body: "a private thought" });
    const events = async (who: Actor, kind?: string) => (await contacts.contactTimeline(env.ctx, who, "tim@out.example", kind)).events;
    const seen = await events(bea);
    expect(seen.filter((e) => e.kind === "email")).toMatchObject([{ thread: { id: thread, channel_path: "front" }, mails: 1, from: null, follow_up: "due", flagged: false }]);
    expect(seen.filter((e) => e.kind === "changes")).toMatchObject([{ by: "bea", added: ["company:tim-co"], removed: [], summary: "wrote" }, { by: "cal", removed: ["company:tim-co"] }]);
    expect(JSON.stringify(seen)).not.toMatch(/\bHi\b|private thought/);
    expect((await events(cal, "email")).map((e) => e.kind === "email" && e.thread.id).sort()).toEqual([thread, hidden].sort());
    expect((await events(bea, "changes")).every((e) => e.kind === "changes")).toBe(true);
    expect(await fails(contacts.contactTimeline(env.ctx, bea, "tim@out.example", "notes"))).toBe("422 bad_kind");
    expect((await contacts.contactTimeline(env.ctx, bea, "rosa@out.example")).events.filter((e) => e.kind === "changes" && e.person)).toMatchObject([{ by: "bea" }]);
  });

  test("a person comes with who else is at their company, and the documents about it, that this reader may know", async () => {
    const add = (address: string, name: string, tags = ["company:Mossy Yard"]) => contacts.addContactByHand(env.ctx, bea, { address, name, tags });
    const moe = await add("moe@out.example", "Moe");
    await add("mia@out.example", "Mia");
    await add("max@out.example", "Max", ["company:elsewhere", "company:Mossy Yard"]); // a second company is theirs too
    const sly = await add("mum@out.example", "Mum");
    await env.sql`update email_contacts set source = 'thread' where id = ${sly.id}`; // no longer added by hand, and no mail: nobody knows them
    await contacts.ignoreContact(env.ctx, bea, "mia@out.example", true);
    await writeDoc(env.ctx, ada, { path: "docs/mossy.md", text: "# Mossy Yard's setup\n", tags: ["company:Mossy Yard"] });
    await writeDoc(env.ctx, ada, { path: "docs/other.md", text: "# Other\n", tags: ["company:elsewhere"] });
    const r = await contacts.getContact(env.ctx, bea, moe.id);
    expect(r.team.map((c) => c.name)).toEqual(["Max"]);
    expect(r.documents.map((d) => [d.path, d.title, d.tags])).toEqual([["docs/mossy.md", "Mossy Yard's setup", ["company:Mossy Yard"]]]);
    expect((await contacts.getContact(env.ctx, bea, "tim@out.example")).team).toEqual([]);
  });

  test("more than 500 people: every one is listed, counted and found", async () => {
    await env.sql`insert into email_contacts (id, address, name, source, summary) select 'ec_many' || i, 'many' || i || '@crowd.example', 'Many ' || i, 'hand', 'Crowd' from generate_series(1, 1200) i`;
    const r = await contacts.listContacts(env.ctx, bea, { view: "people", q: "crowd" });
    expect(r.contacts.length).toBe(1200);
    expect(await list(bea, { q: "many1199@" })).toEqual(["many1199@crowd.example"]);
    await env.sql`delete from email_contacts where id like 'ec_many%'`;
  });

  test("a group of one's own: added, filtered, suggested, taken off, and unknown to who cannot see its only person", async () => {
    await mail("ann@own.example"), await mail("bo@own.example"), await mail("sly@own.example", "rolovault");
    const suggested = async (who: Actor, q: string) => (await contacts.suggestTags(env.ctx, who, q)).tags.map((t) => `${t.tag} ${t.people}/${t.docs}`).sort();
    await writeDoc(env.ctx, ada, { path: "docs/own.md", text: "# Own\n", tags: ["technical:maybe", "clearance:low"] });
    expect([await suggested(cal, "technical:"), await suggested(cal, "clearance:")]).toEqual([[], []]); // a document's group alone is not about people
    expect(await contacts.tagContact(env.ctx, bea, "ann@own.example", "Technical:Yes")).toMatchObject({ tag: "technical:yes", added: true });
    await contacts.tagContact(env.ctx, bea, "bo@own.example", "technical:no");
    await contacts.addContactByHand(env.ctx, bea, { address: "cy@own.example", name: "Cy", tags: ["Tech Stack:Rust"] });
    await contacts.tagContact(env.ctx, cal, "sly@own.example", "clearance:top");
    const own = async (who: Actor, ...tags: string[]) => (await list(who, { tags })).filter((a) => a.endsWith("@own.example"));
    expect([await own(bea, "technical:yes"), await own(bea, "Technical:No"), await own(bea, "technical:"), await own(bea, "tech-stack:rust")]).toEqual([["ann@own.example"], ["bo@own.example"], ["cy@own.example"], ["cy@own.example"]]);
    expect((await contacts.listContacts(env.ctx, bea, { tags: ["technical:yes"] })).contacts[0]!.why).toEqual(["Technical: Yes"]);
    expect(await suggested(bea, "technical:")).toEqual(["technical:maybe 0/1", "technical:no 1/0", "technical:yes 1/0"]);
    // D4: the group of someone only Cal may see is nowhere for Bea, though a document of hers has it too.
    expect([await suggested(cal, "clearance:"), await suggested(bea, "clearance:")]).toEqual([["clearance:low 0/1", "clearance:top 1/0"], []]);
    expect([await own(cal, "clearance:top"), await own(bea, "clearance:top")]).toEqual([["sly@own.example"], []]);
    expect(JSON.stringify([await contacts.suggestTags(env.ctx, bea), await contacts.listContacts(env.ctx, bea, { q: "clearance" }), await contacts.listContacts(env.ctx, bea)])).not.toContain("clearance");
    // On someone she may see, it is a group here for her too.
    await contacts.tagContact(env.ctx, bea, "ann@own.example", "clearance:none");
    expect(await suggested(bea, "clearance:")).toEqual(["clearance:low 0/1", "clearance:none 1/0"]);
    expect((await contacts.untagContact(env.ctx, bea, "ann@own.example", "Technical:Yes")).tag).toBe("technical:yes");
  });

  test("the configuration: groups with labels, ignore patterns, and what it refuses", async () => {
    await configure({ "taxonomy/tags.yaml": "contacts:\n  tags:\n    - { group: concern, label: Cares about, values: [sso], labels: { sso: SSO } }\n    - group: region\n  ignore: ['*@bot.example']\n" });
    const r = await contacts.listContacts(env.ctx, bea, { q: "sso" });
    expect(r.groups.map((g) => g.group)).toEqual(["company", "role", "concern", "region"]); // a person's line needs the first two
    expect(r.contacts.map((c) => c.why)).toEqual([["Cares about: SSO"]]);
    // A group no longer declared is one like any other.
    expect((await contacts.tagContact(env.ctx, bea, "rosa@out.example", "stage:lead")).added).toBe(true);
    await contacts.untagContact(env.ctx, bea, "rosa@out.example", "stage:lead");
    expect((await contacts.untagContact(env.ctx, bea, "rosa@out.example", "stage:trial")).tag).toBe("stage:trial");
    for (const [yaml, message] of [
      ["tags: [{ group: Region }]", "lower-case"], ["tags: [{ group: a }, { group: a }]", "declared twice"], ["tags: [{ group: a, labels: { SSO: x } }]", "written as a tag is kept: 'sso'"],
      ["tags: [{ group: a, labels: { x: ' ' } }]", "is empty"], ["ignore: ['no-reply']", "whole addresses"],
    ]) expect(String(await configure({ "taxonomy/tags.yaml": `contacts:\n  ${yaml}\n` }).catch((x) => x))).toContain(message!);
  });

  test("an address in To and in Cc of one mail is one mail in the timeline", async () => {
    const thread = await mail("twice@out.example");
    const [m] = await env.sql`insert into messages (id, thread_id, author_kind, author_id, via, trust, kind, body) values (${newId("ms")}, ${thread}, 'member', ${bea.memberId}, 'email', 'untrusted', 'external', 'x') returning id`;
    await env.sql`insert into email_messages (address, message_id_header, direction, channel_id, thread_id, message_id, from_addr, to_addrs, cc_addrs, subject)
                  values ('rolodesk', 'twice-out', 'out', 'ch_rxfront', ${thread}, ${m!["id"]}, 'rolodesk@in.mue.example', '{twice@out.example}', '{twice@out.example}', 's')`;
    expect((await contacts.contactTimeline(env.ctx, bea, "twice@out.example", "email")).events).toMatchObject([{ mails: 2, from: "bea" }]);
  });

  test("someone's first mail on a thread tells open pages to read again, and names nobody; their next one there does not", async () => {
    const told = async () => [...await env.sql`select thread_id, channel_id, actor_id, payload from events where kind = 'email.contact_mailed' order by id`];
    const before = (await told()).length;
    const thread = await mail("first@out.example");
    expect((await told()).slice(before)).toEqual([{ thread_id: null, channel_id: null, actor_id: null, payload: null }] as never);
    const again = await email.snsPost(env.ctx, mock.deliver(`From: First <first@out.example>\r\nTo: rolodesk@in.mue.example\r\nSubject: Re: Hello\r\nIn-Reply-To: <rx-${n}@out.example>\r\nMessage-ID: <rx-again@out.example>\r\n\r\nHi\r\n`, { recipients: ["rolodesk@in.mue.example"] }).body);
    expect(again.thread).toBe(thread);
    expect((await told()).length).toBe(before + 1);
  });

  test("a thread says who started it by name, and opens Rolodex only for who may use it", async () => {
    const shown = async (who: Actor, id: string) => {
      const snap = await active(env.ctx), [th] = await env.sql<ThreadRow[]>`select * from threads where id = ${id}`;
      const v = (await email.threadEmail(env.ctx, snap, who, th!, snap.channels.get(th!.channel_id)!))!;
      return [v.started_by, v.started_by_name, v.can_rolodex];
    };
    const lee = await mail("keyholder@larkspur.example", "rolodesk", "Marcus Lee"), bare = await mail("plain@larkspur.example", "rolodesk", "");
    const dan: Actor = { memberId: (await active(env.ctx)).byHandle.get("dan")!, sessionKind: "cli" };
    expect(await shown(bea, lee)).toEqual(["keyholder@larkspur.example", "Marcus Lee", true]);
    expect(await shown(bea, bare)).toEqual(["plain@larkspur.example", null, true]);
    // The same people the book itself refuses: who may reply on no channel with an address, and a run reading outside mail.
    for (const who of [dan, { ...claude, untrusted: true }]) {
      expect(await shown(who, lee)).toEqual(["keyholder@larkspur.example", "Marcus Lee", false]);
      expect(await fails(contacts.getContact(env.ctx, who, "keyholder@larkspur.example"))).toBe("403 forbidden");
    }
    // The name someone gives them is the one the thread shows.
    await contacts.editContact(env.ctx, bea, "plain@larkspur.example", { name: "Allotment Office" });
    expect(await shown(bea, bare)).toEqual(["plain@larkspur.example", "Allotment Office", true]);
  });

  test("over HTTP: repeated ?tag=, tags in paths, and one read or write per route", async () => {
    const token = await createSession(env.ctx, bea.memberId, "cli");
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await app().fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      return { status: r.status, json: (await r.json()) as any };
    };
    await call("POST", "/v1/email/contacts/rosa@out.example/tags", { tag: "concern:東京 Data" });
    expect((await call("GET", `/v1/email/contacts?tag=concern:sso&tag=${encodeURIComponent("concern:東京-data")}`)).json.contacts.map((c: Contact) => c.address).sort()).toEqual(["evi@out.example", "rosa@out.example"]);
    expect((await call("GET", `/v1/email/contacts?tag=concern:sso&tag=company:fourth`)).json.contacts).toEqual([]);
    expect((await call("GET", `/v1/email/contacts/rosa@out.example/tags/${encodeURIComponent("concern:東京-data")}`)).json).toMatchObject({ on: true });
    expect((await call("DELETE", `/v1/email/contacts/rosa@out.example/tags/${encodeURIComponent("concern:東京-data")}`)).status).toBe(200);
    expect((await call("GET", "/v1/email/contact-tags?q=company:")).json.tags.length).toBeGreaterThan(0);
    const { note } = (await call("POST", "/v1/email/contacts/rosa@out.example/notes", { body: "Over the wire" })).json;
    expect((await call("PATCH", `/v1/email/contact-notes/${note.id}`, { body: "Over HTTP" })).json.note.body).toBe("Over HTTP");
    expect((await call("GET", `/v1/email/contact-notes/${note.id}`)).json).toMatchObject({ by: "bea", contact: { address: "rosa@out.example" } });
    expect((await call("DELETE", `/v1/email/contact-notes/${note.id}`)).json.contact.notes.map((n: ContactNote) => n.id)).not.toContain(note.id);
    expect((await call("PUT", `/v1/email/contact-notes/${note.id}/restored`)).json.contact.notes.map((n: ContactNote) => n.id)).toContain(note.id);
    expect((await call("GET", "/v1/email/contacts/rosa@out.example/timeline?kind=changes")).json.events.length).toBeGreaterThan(0);
  });

  test("mue contacts, its alias, and the verbs before it", async () => {
    const server = Bun.serve({ port: 0, fetch: (req) => app().fetch(req) });
    const home = mkdtempSync(`${tmpdir()}/mue-rolodex-cli-`);
    const token = await createSession(env.ctx, bea.memberId, "cli");
    const mueAll = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli/main.ts`, ...args], {
        env: { PATH: process.env["PATH"]!, HOME: home, TMPDIR: tmpdir(), MUE_CONFIG_DIR: home, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { out, err, exit };
    };
    const mue = async (...args: string[]) => { const { out, err, exit } = await mueAll(...args); return exit ? `${exit} ${err}` : out; };
    try {
      expect(await mue("contacts", "add", "gus@out.example", "--name", "Gus Okonkwo", "--tag", "company:Bin & Co", "--tag", "concern:sso", "--summary", "Owns the bins")).toContain("nobody was mailed");
      const found = await mue("contacts", "--q", "sso", "--tag", "company:Bin & Co", "--why");
      expect(found).toMatch(/gus@out\.example\s+Gus Okonkwo, Bin & Co · Owns the bins · no contact yet\n\s+Company: Bin & Co\n\s+Cares about: SSO\n1 of \d+ people/);
      expect(await mue("rolodex", "--q", "sso")).toContain("gus@out.example");
      expect(await mue("contacts", "edit", "gus@out.example", "--role", "Bin lead")).toContain("Bin lead at Bin & Co");
      expect(await mue("contacts", "tag", "gus@out.example", "region:North", "region:north")).toBe("added region:north\nalready there: region:north\n");
      // A refusal after others went through says what they did, and still fails.
      const partly = await mueAll("contacts", "tag", "gus@out.example", "region:South", "mood:", "region:west");
      expect([partly.out, partly.exit]).toEqual(["added region:south\n", 3]);
      expect(partly.err).toContain("mood");
      const json = await mueAll("contacts", "untag", "gus@out.example", "region:south", "region:west", "--json");
      expect([JSON.parse(json.out).map((r: { tag: string }) => r.tag), json.exit]).toEqual([["region:south"], 5]);
      expect((await mueAll("contacts", "untag", "gus@out.example", "region:west", "region:north")).out).toBe("");
      expect(await mue("contacts", "--tag", "concern:sso")).toContain("gus@out.example");
      expect(await mue("contacts", "edit", "gus@out.example", "--company", "@Acme")).toContain("Bin lead at @Acme");
      expect(await mue("contacts", "edit", "gus@out.example", "--company", "Bin & Co")).toContain("Bin lead at Bin & Co");
      expect(await mue("contacts", "tags", "--q", "region:")).toMatch(/region:north\s+North · 1 person, 0 documents/);
      expect(await mue("contacts", "untag", "gus@out.example", "region:north")).toBe("removed region:north\n");
      expect(await mue("contacts", "why", "gus@out.example", "region:north")).toMatch(/not on them now\n.*added by @bea \(manual\); taken off by @bea/);
      expect(await mue("contacts", "ignore", "gus@out.example")).toContain("unignore gus@out.example");
      expect(await mue("contacts", "--view", "ignored")).toContain("[ignored by @bea]");
      expect(await mue("contacts", "unignore", "gus@out.example")).toBe("back under People\n");
      expect(await mue("contacts", "show", "gus@out.example")).toMatch(/company:bin-co \(Bin & Co\) · @bea[\s\S]*added by @bea/);
      const vault = (await env.sql`select id from threads where channel_id = 'ch_rxvault' limit 1`)[0]!["id"] as string, front = (await env.sql`select id from threads where channel_id = 'ch_rxfront' limit 1`)[0]!["id"] as string;
      expect(await mue("contacts", "note", "add", "gus@out.example", "--body", "hidden", "--thread", vault)).toMatch(/^4 |^5 .*not found/i);
      // `--thread "$TH"` with nothing in it, or a thread that is no flag: refused, not saved for everyone.
      for (const lost of [["--thread", ""], ["--thread="], ["--thread", " "], ["--thread", front, "--thread", vault], [vault]]) {
        expect(await mue("contacts", "note", "add", "gus@out.example", "--body", "vault only", ...lost)).toMatch(/^2 .*thread/);
      }
      expect(await mue("contacts", "show", "gus@out.example")).not.toContain("vault only");
      const added = await mue("contacts", "note", "add", "gus@out.example", "--body", "Wants **weekly** bins\nand lids", "--thread", front);
      expect(added).toMatch(/^added; everyone who can read #front can read it\ncn_/);
      const note = added.match(/cn_\w+/)![0];
      expect(await mue("contacts", "--q", "weekly", "--why")).toContain("Note: Wants weekly bins · @bea");
      expect(await mue("contacts", "show", "gus@out.example")).toMatch(new RegExp(`notes:\n  ${note} @bea [\\d-]+ · ${front} #front .*only people in #front\\]\n      Wants \\*\\*weekly\\*\\* bins\n      and lids`));
      expect(await mue("contacts", "note", "edit", note, "--body", "Wants lids")).toMatch(/^saved\n.*\(edited\)/);
      expect(await mue("contacts", "why", note)).toMatch(/^note about Gus Okonkwo <gus@out\.example>\n[\s\S]*written by @bea \(manual\)\n.*edited/);
      expect(await mue("contacts", "note", "rm", note)).toBe(`deleted (put it back: mue contacts note restore ${note})\n`);
      expect(await mue("contacts", "why", "gus@out.example", note)).toContain("deleted by @bea");
      // An address may start as a note's ID does.
      expect(await mue("contacts", "add", "cn_box@out.example", "--name", "Box", "--tag", "region:lead")).toContain("nobody was mailed");
      expect(await mue("contacts", "why", "cn_box@out.example", "region:lead")).toMatch(/^region:lead [\s\S]*added by @bea/);
      expect(await mue("rolodex", "note", "restore", note)).toMatch(/^put back\n/);
      // Any group works, however it is typed.
      expect(await mue("contacts", "tag", "cn_box@out.example", "Technical:Yes", "Tech Stack:Rust")).toBe("added technical:yes\nadded tech-stack:rust\n");
      expect(await mue("contacts", "--tag", "Technical:yes", "--why")).toMatch(/cn_box@out\.example[^\n]*\n +Technical: Yes\n1 of/);
      expect(await mue("contacts", "--tag", "technical:", "--tag", "region:lead")).toMatch(/^0 of/);
      expect(await mue("contacts", "tags", "--q", "technical:")).toMatch(/^technical:yes +Yes · 1 person, 0 documents\n/m);
      expect(await mue("contacts", "untag", "cn_box@out.example", "Tech Stack:Rust")).toBe("removed tech-stack:rust\n");
      expect(await mue("contacts", "timeline", "gus@out.example")).toMatch(/@bea .*added them by hand, added .*company:bin-co.* and wrote the summary/);
      expect(await mue("contacts", "timeline", "gus@out.example", "--kind", "email")).toBe("(nothing yet)\n");
      expect(await mue("contacts", "rm", "gus@out.example")).toMatch(/^5 .*administrator/);
      // A mistyped filter is refused: ignored, it would list everyone.
      expect(await mue("contacts", "--tags", "concern:sso")).toMatch(/^2 .*has no --tags/);
      expect(await mue("contacts", "sso")).toMatch(/^2 /);
      // The contact book's verbs before Rolodex.
      expect(await mue("email", "contacts", "add", "hana@out.example", "--name", "Hana", "--organisation", "Old Org", "--role", "Clerk", "--note", "By phone")).toContain("added: hana@out.example");
      expect(await mue("email", "contacts", "--q", "hana")).toMatch(/Hana, Clerk at Old Org · By phone/);
      expect(await mue("email", "contacts", "edit", "hana@out.example", "--note", "By mail")).toContain("saved: hana@out.example Hana");
      expect(await mue("email", "contacts", "list", "--filter", "threads", "--q", "hana")).toBe("(no contacts)\n");
      expect(await mue("email", "contacts", "remove", "hana@out.example")).toMatch(/^5 /);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("migrations 0059 and 0061", () => {
  test("organisation and role become tags that keep their wording, a short note the summary; nothing is lost", async () => {
    const m = await testEnv();
    try {
      await m.sql`drop table email_contact_proposals, email_contact_notes, email_contact_tags`;
      await m.sql`alter table email_contacts add column organisation text not null default '', add column role text not null default ''`;
      await m.sql`alter table email_contacts drop column summary, drop column summary_by, drop column summary_at, drop column ignored, drop column ignored_by, drop column ignored_at`;
      await m.sql`delete from schema_migrations where name in ('0059_rolodex.sql', '0061_rolodex_notes.sql', '0064_rolodex_proposals.sql', '0065_rolodex_agent_changes.sql')`;
      const values = ["Acme Corp", "Café  Zürich", "Smith & Sons, Ltd.", "Head of Platform, EMEA", "self_host/v2", "A–B", "東京ガーデン", "Ångström", "O'Brien’s “Best”", "x-", "R&D (EU) #1", "Łódź Ogród", "ДОМ сад",
        "Acorn\u00a0Corp", "Acorn\u3000Corp\u2003Ltd", "Smith＆Sons！（EU）", "東京「ガーデン」・株式会社", "A－B〜C", "Ａｃｍｅ：Ｃｏｒｐ", "zero\u200bwidth", "a\u0085b",
        // A capital Σ that ends a word is ς, one inside it or alone σ.
        "ΟΔΟΣ", "ΟΔΟΣ ΑΘΗΝΑΣ", "ΣΑΣ-ΣΑΣ", "ΣΑΣ.ΣΑΣ", "ΌΣ (ΟΕ)", "ΑΣ’", "Σ", "Σ Σ", "ΑΣΣ", "Οδός", "ΑΣ\u00adΒ"];
      // Every assigned character that is no letter, mark or digit, 50 to a value, each between letters.
      const odd = Array.from({ length: 0x10ffff }, (_, i) => i + 1).filter((i) => i < 0xd800 || i > 0xdfff).map((i) => String.fromCodePoint(i)).filter((ch) => /[^\p{L}\p{M}\p{N}\p{Cn}\p{Co}]/u.test(ch));
      for (let i = 0; i < odd.length; i += 50) values.push(`x${odd.slice(i, i + 50).join("a")}x`);
      // The same beside every other character: Unicode's rule decides, not the database's locale.
      const beside = Array.from({ length: 0xfffd }, (_, i) => i + 1).filter((i) => i < 0xd800 || i > 0xf8ff).map((i) => String.fromCodePoint(i)).filter((ch) => /[^\p{Cn}\p{Lu}]/u.test(ch) && ch.toLowerCase() === ch)
        // 0059 spells out Unicode 15.1's rule (Bun 1.3.3). A Bun with a newer Unicode (1.4) lower-cases Σ beside these its own way.
        .filter((ch) => process.versions["unicode"] === "15.1" || !/[\u0295\u0897\u1acf-\u1add\u1ae0-\u1aeb\u1c8a\ua7cd\ua7cf\ua7db\ua7f1]/.test(ch));
      for (let i = 0; i < beside.length; i += 50) values.push(beside.slice(i, i + 50).map((ch) => `ΑΣ${ch}Α Α${ch}Σ`).join(" "));
      const old = async (id: string, f: { organisation?: string; role?: string; note?: string }) =>
        m.sql`insert into email_contacts (id, address, source, organisation, role, note) values (${id}, ${`${id}@x.example`}, 'hand', ${f.organisation ?? ""}, ${f.role ?? ""}, ${f.note ?? ""})`;
      for (const [i, v] of values.entries()) await old(`v${i}`, { organisation: v, role: v });
      await old("odd", { organisation: "--", role: "?", note: "Call first" });
      await old("short", { note: "  Prefers mornings " });
      await old("long", { note: "y".repeat(281) });
      await old("lines", { note: "one\ntwo" });
      await old("bare", {});
      await migrate(m.sql);
      const tags = await m.sql<{ contact_id: string; tag: string; spelling: string; added_by: string | null; source: string }[]>`select contact_id, tag, spelling, added_by, source from email_contact_tags order by tag`;
      for (const [i, v] of values.entries()) {
        expect(tags.filter((t) => t.contact_id === `v${i}`)).toEqual(["company", "role"].map((g) => ({ contact_id: `v${i}`, tag: `${g}:${slug(v)}`, spelling: v, added_by: null, source: "manual" })));
      }
      expect(tags.length).toBe(values.length * 2);
      const row = async (id: string) => (await m.sql`select summary, note from email_contacts where id = ${id}`)[0]!;
      expect(await row("odd")).toEqual({ summary: "", note: "Organisation: --\nRole: ?\nCall first" });
      expect(await row("short")).toEqual({ summary: "Prefers mornings", note: "" });
      expect(await row("long")).toEqual({ summary: "", note: "y".repeat(281) });
      expect(await row("lines")).toEqual({ summary: "", note: "one\ntwo" });
      expect(await row("bare")).toEqual({ summary: "", note: "" });
      const ada = m.actor("ada");
      // What did not fit a summary is a team note, as it was written, by nobody; `note` keeps it for the release before.
      const notes = async (id: string) => (await contacts.getContact(m.ctx, ada, id)).contact.notes;
      expect(await notes("long")).toMatchObject([{ body: "y".repeat(281), by: null, mine: false, source: "manual", edited_at: null, thread: null }]);
      expect((await notes("lines"))[0]!.body).toBe("one\ntwo");
      expect((await notes("odd"))[0]!.body).toBe("Organisation: --\nRole: ?\nCall first");
      expect((await m.sql`select count(*)::int n from email_contact_notes`)[0]!["n"]).toBe(3);
      expect((await contacts.getContact(m.ctx, ada, "long")).contact).toMatchObject({ person: true, summary: null });
      expect((await contacts.noteSource(m.ctx, ada, (await notes("long"))[0]!.id)).by).toBeNull();
      expect(await fails(contacts.editNote(m.ctx, ada, (await notes("long"))[0]!.id, { body: "x" }))).toBe("403 forbidden"); // nobody's to reword
      expect((await contacts.getContact(m.ctx, ada, "v0")).contact.tags.map((t) => [t.label, t.by])).toEqual([["Acme Corp", null], ["Acme corp", null]]);
      // The server from before Rolodex, once the two columns are put back (docs/integrations.md, "Rolodex"): its add, its list's search and its edit.
      await m.sql`alter table email_contacts add column organisation text not null default '', add column role text not null default ''`;
      await m.sql`insert into email_contacts (id, address, name, organisation, role, note, source, added_by)
                  values ('ec_back', 'back@x.example', 'Back', 'Put Back Ltd', 'Lead', '', 'hand', ${ada.memberId}) on conflict (address) do nothing returning 1`;
      const listed = (q: string) => m.sql`select c.*, s.reason suppressed from email_contacts c left join email_suppressions s on s.address = c.address
        where (${q} = '' or c.name ilike ${`%${q}%`} or c.address ilike ${`%${q}%`} or c.organisation ilike ${`%${q}%`} or c.role ilike ${`%${q}%`})
        order by (s.address is not null), lower(coalesce(nullif(c.name, ''), c.address)) limit 500`;
      expect((await listed("put back"))[0]).toMatchObject({ id: "ec_back", organisation: "Put Back Ltd", role: "Lead" });
      expect(await m.sql`update email_contacts set organisation = coalesce(${"Other"}, organisation), role = coalesce(${null}, role), note = coalesce(${null}, note), updated_at = now() where id = 'ec_back' returning organisation, role`)
        .toEqual([{ organisation: "Other", role: "Lead" }] as never);
      // This release does not read them.
      expect((await contacts.getContact(m.ctx, ada, "ec_back")).contact.tags).toEqual([]);
    } finally {
      await m.close();
    }
  });

  test("0061: an organisation or role written after 0059 is kept in a note, unless a tag or the note already says it", async () => {
    const m = await testEnv();
    try {
      await m.sql`drop table email_contact_proposals, email_contact_notes`;
      await m.sql`alter table email_contact_tags drop column proposed_by, drop column change_id`;
      await m.sql`alter table email_contacts add column organisation text not null default '', add column role text not null default ''`;
      await m.sql`delete from schema_migrations where name in ('0061_rolodex_notes.sql', '0064_rolodex_proposals.sql', '0065_rolodex_agent_changes.sql')`;
      const old = (id: string, organisation: string, role: string, note: string) => m.sql`insert into email_contacts (id, address, source, organisation, role, note) values (${id}, ${`${id}@x.example`}, 'hand', ${organisation}, ${role}, ${note})`;
      await old("tagged", "Acme Corp", "Lead", "");
      await m.sql`insert into email_contact_tags (id, contact_id, tag, spelling, undone_at) values ('xt_1', 'tagged', 'company:acme-corp', 'Acme Corp', null), ('xt_2', 'tagged', 'role:lead', 'Lead', now())`; // taken off since: a tag said it
      await old("later", " Later Ltd ", "Boss", "Two\nlines");
      await old("said", "--", "", "Organisation: --\nCall first");
      await old("blank", " ", "", "  \n ");
      await migrate(m.sql);
      expect([...await m.sql`select contact_id, body from email_contact_notes order by contact_id`]).toEqual([
        { contact_id: "later", body: "Organisation: Later Ltd\nRole: Boss\nTwo\nlines" }, { contact_id: "said", body: "Organisation: --\nCall first" },
      ] as never);
      expect((await m.sql`select note from email_contacts where id = 'later'`)[0]).toEqual({ note: "Two\nlines" });
    } finally {
      await m.close();
    }
  });

  test("0061: an old note makes nobody known: who could not see the person before still cannot, whoever could reads it", async () => {
    const m = await testEnv(), mock = startSesMock();
    try {
      const d = await configDraft(m.ctx, m.snap.byHandle.get("ada")!, {
        "ops/email.yaml": mock.emailYaml(),
        "people/members/bea.yaml": "id: mb_rxbea\nname: Bea\nkind: human\nrole: member\n",
        "people/members/cal.yaml": "id: mb_rxcal\nname: Cal\nkind: human\nrole: member\n",
        "channels/vault/channel.yaml": "schema: 1\nid: ch_rxvault\ntitle: Vault\naccess:\n  grants:\n    read: [member:cal]\n    post: [member:cal]\n    reply: [member:cal]\n",
        "channels/front/channel.yaml": "schema: 1\nid: ch_rxfront\ntitle: Front\naccess:\n  grants:\n    read: [member:bea, member:cal]\n    post: [member:bea, member:cal]\n    reply: [member:bea, member:cal]\n",
        "ops/email/mue.example.yaml": "routes:\n  - address: rolodesk\n    channel: front\n  - address: rolovault\n    channel: vault\n",
      }, "rolodex").catch((e: Problem) => { throw new Error(JSON.stringify(e.extra)); });
      await mergeDraft(m.ctx, m.actor("ada"), d.id, d.version, d.diff_hash);
      const snap = await active(m.ctx), who = (h: string): Actor => ({ memberId: snap.byHandle.get(h)!, sessionKind: "cli" });
      const bea = who("bea"), cal = who("cal");
      const vault = (await postRoot(m.ctx, cal, "vault", { title: "Closed", body: "x" })).id, front = (await postRoot(m.ctx, cal, "front", { title: "Open", body: "x" })).id;
      await m.sql`drop table email_contact_proposals, email_contact_notes`;
      await m.sql`alter table email_contact_tags drop column proposed_by, drop column change_id`;
      await m.sql`alter table email_contacts add column organisation text not null default '', add column role text not null default ''`;
      await m.sql`delete from schema_migrations where name in ('0061_rolodex_notes.sql', '0064_rolodex_proposals.sql', '0065_rolodex_agent_changes.sql')`;
      const old = (id: string, source: string, thread: string | null, note: string, organisation = "") => m.sql`insert into email_contacts (id, address, source, thread_id, organisation, note) values (${id}, ${`${id}@x.example`}, ${source}, ${thread}, ${organisation}, ${note})`;
      await old("closed", "thread", vault, "secret\nplan");
      await old("org", "thread", vault, "", "Secret Org");
      await old("unlinked", "thread", null, "secret\nlost"); // the thread it was seen in is gone
      await old("mailed", "thread", null, "secret\nmail"); // the same, with mail in the closed channel
      await old("open", "thread", front, "open\nnote");
      await old("hand", "hand", null, "hand\nnote");
      const [msg] = await m.sql`select id from messages where thread_id = ${vault} limit 1`;
      await m.sql`insert into email_messages (address, message_id_header, direction, channel_id, thread_id, message_id, from_addr, subject) values ('rolovault', 'm-1', 'in', 'ch_rxvault', ${vault}, ${msg!["id"]}, 'mailed@x.example', 's')`;
      await migrate(m.sql);
      const known = async (a: Actor) => (await contacts.listContacts(m.ctx, a)).contacts.map((c) => [c.id, c.notes.length]).sort();
      expect(await known(bea)).toEqual([["hand", 1], ["open", 1]]);
      expect(await known(cal)).toEqual([["closed", 1], ["hand", 1], ["mailed", 1], ["open", 1], ["org", 1]]);
      expect(JSON.stringify([await contacts.listContacts(m.ctx, bea, { q: "secret" }), await contacts.suggestTags(m.ctx, bea)])).not.toMatch(/secret/i);
      const noteId = async (id: string) => (await m.sql`select id from email_contact_notes where contact_id = ${id}`)[0]!["id"] as string;
      for (const id of ["closed", "org", "unlinked", "mailed"]) {
        for (const f of [contacts.getContact, contacts.contactTimeline]) expect(await fails(f(m.ctx, bea, id))).toBe("404 not_found");
        for (const f of [contacts.noteSource, contacts.removeNote, contacts.restoreNote]) expect(await fails(f(m.ctx, bea, await noteId(id)))).toBe("404 not_found");
      }
      expect((await contacts.noteSource(m.ctx, cal, await noteId("closed"))).body).toBe("secret\nplan");
      expect((await contacts.noteSource(m.ctx, bea, await noteId("open"))).body).toBe("open\nnote");
    } finally {
      mock.stop();
      await m.close();
    }
  });
});

describe("putting an older server back", () => {
  const TAGS = "taxonomy/tags.yaml";

  test("contacts: comes out of taxonomy/tags.yaml with the rest of it kept, or the file is named", () => {
    const out = (text: string) => droppedContacts({ [TAGS]: text, "docs/x.md": "contacts: kept" });
    const docs = "docs:\n  tags:\n    - { group: maturity } # how far\n";
    for (const block of ["contacts:\n  tags:\n    - { group: concern, labels: { sso: SSO } }\n  ignore: ['a@*']\n", "contacts: { ignore: ['a@*'] }\n", "contacts: {}\n", "\"contacts\":\n  ignore: &i ['a@*']\n"]) {
      for (const text of [docs + block, block + docs]) {
        const next = out(text);
        expect(Object.keys(next)).toEqual([TAGS]);
        expect(parse(next[TAGS]!)).toEqual({ docs: { tags: [{ group: "maturity" }] } });
        expect(next[TAGS]).toContain("# how far");
        expect(droppedContacts(next)).toEqual({});
      }
      expect(parse(out(block)[TAGS]!)).toEqual({});
    }
    // It refers to a part that stays: only the reference goes.
    expect(parse(out("docs:\n  tags: &t [{ group: a }]\ncontacts:\n  tags: *t\n")[TAGS]!)).toEqual({ docs: { tags: [{ group: "a" }] } });
    for (const none of [docs, "", "# contacts: none\n", "paths: {}\n"]) expect(out(none)).toEqual({});
    expect(droppedContacts({ "channels/a/channel.yaml": "title: contacts\n" })).toEqual({});
    expect(() => out("contacts:\n  tags: &t [{ group: a }]\ndocs:\n  tags: *t\n")).toThrow(`${TAGS}: `);
  });

  test("drop-contacts takes it out of every stored revision, one a thread is pinned to too; a file it cannot change stops it", async () => {
    const env = await testEnv();
    try {
      const ada = env.actor("ada");
      const apply = async (text: string, more: Record<string, string> = {}) => { const d = await configDraft(env.ctx, ada, { ...more, [TAGS]: text }, "rolodex"); await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash); };
      const revisions = () => env.sql<{ id: string; files: Record<string, string>; content_hash: string }[]>`select id, files, content_hash from config_revisions order by number`;
      await apply("contacts:\n  ignore: ['no-reply@*']\n", { "channels/yard/channel.yaml": "schema: 1\nid: ch_rxyard\ntitle: Yard\naccess:\n  grants:\n    read: [member:ada]\n    post: [member:ada]\n" });
      const pinned = await postRoot(env.ctx, ada, "yard", { title: "while it was merged", body: "" });
      await apply("docs:\n  tags: [{ group: maturity }]\ncontacts:\n  ignore: ['bot@*']\n");
      await apply("contacts:\n  tags: &t [{ group: a }]\ndocs:\n  tags: *t\n");

      const stored = await revisions();
      await expect(dropContacts(env.ctx)).rejects.toThrow(`${TAGS}: `);
      expect(await revisions()).toEqual(stored);
      const last = (await active(env.ctx)).rev, fixed = { ...stored.find((r) => r.id === last)!.files, [TAGS]: "contacts: {}\n" };
      await env.sql`update config_revisions set files = ${env.sql.json(fixed)} where id = ${last}`;

      expect(await dropContacts(env.ctx)).toEqual({ revisions: 3 });
      env.ctx.snapshots.clear();
      for (const r of await revisions()) {
        expect(parse(r.files[TAGS] ?? "") ?? {}).not.toHaveProperty("contacts");
        expect(r.content_hash).toBe(contentHash(r.files));
      }
      expect((await env.sql`select config_rev from threads where id = ${pinned.id}`)[0]).toEqual({ config_rev: pinned.config_rev });
      expect((await snapshotFor(env.ctx, pinned.config_rev)).contacts.ignore).toEqual([]);
      expect(await dropContacts(env.ctx)).toEqual({ revisions: 0 });
    } finally {
      await env.close();
    }
  });
});
