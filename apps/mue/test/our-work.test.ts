// Many people's leads over one shared workflow (`#our-work`, ADR 0009 and 0013): a worker claim never uses a channel's
// admin grant outside restricted channels; a lead session uses one only when everyone who talks to its wake administers
// that channel; a project's lead operates on its own project's threads (`leadsThread`) and answers `to: lead` asks; an
// agent's `work_filter` takes only the threads it should, so another lead's work and tag-spoofed threads never reach a
// lead's personal worker.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { can, isChannelAdmin, leadsThread, mayVouch, workFilterSkips, type Actor, type ThreadTags } from "../src/domain/access.ts";
import { compile, ConfigError, type Files } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { agentSession, authenticate, createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { actInWake } from "../src/server/leadlane.ts";
import { why } from "../src/server/ops.ts";
import * as people from "../src/server/people.ts";
import { tagThread, threadTags } from "../src/server/tags.ts";
import * as views from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { request, retryBody } from "../src/web/select-mode.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const id = (h: string) => env.snap.byHandle.get(h)!;
const person = (h: string): Actor => ({ memberId: id(h), sessionKind: "cli" });
/** What the compiler says is invalid in `files`. */
const invalidIn = (files: Files) => {
  try {
    compile("cf_test", files);
    return [];
  } catch (e) {
    if (e instanceof ConfigError) return e.invalid.map((i) => i.message);
    throw e;
  }
};
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => (e instanceof Problem ? e : Promise.reject(e)));

const RUN = "process:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";
const DONE = "  exits:\n    done:\n      kind: settle\n      description: done\n";
const NEXT = "    next:\n      kind: settle\n      description: on to blocked\n      create:\n        - { id: next, channel: ../blocked, title: \"Next: {{thread.title}}\" }\n";
const ASK = "    question:\n      kind: wait\n      description: ask the lead\n      ask: { pattern: question, to: lead, options: optional, default: hold }\n";
const chan = (cid: string, grants: string, run = true, exits = DONE) => `schema: 1\nid: ${cid}\ntitle: ${cid}\n${run ? `${RUN}${exits}` : `process:\n${exits}`}${grants ? `access:\n  grants:\n${grants}` : ""}`;
const agent = (h: string, extra = "") => `id: mb_ow${h.replace(/-/g, "")}\nname: ${h}\nkind: agent\nrole: member\nteams: [agents${extra.includes("crew") ? ", crew" : ""}]\nsteward: ada\n${extra.replace(/^crew\n?/, "")}`;
const human = (h: string) => `id: mb_ow${h}\nname: ${h}\nkind: human\nrole: member\nteams: [people]\n`;
const PAIR = "    work: [member:abpc]\n";
const ADVERT = { workspaces: ["monorepo"], capacity: 50, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] };

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "our-work test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

/** A thread posted by `by` in `channel`, tagged with `projects` as its author posts it. */
const post = async (by: string, channel: string, projects: string[] = [], title = `Work in ${channel}`) =>
  (await w.postRoot(env.ctx, person(by), channel, { title, body: "Do it.", projects })).id;

/** A worker's claim on `thread`, as the wrapper and skill take it. */
async function workerClaim(worker: string, thread: string): Promise<Actor> {
  const o = await w.offer(env.ctx, id(worker), thread);
  if (!o?.claim_token) throw new Error(`no offer of ${thread} to ${worker}`);
  const actor = (await authenticate(env.ctx, o.claim_token)).actor;
  await w.claim(env.ctx, actor, thread);
  return actor;
}

/** A project's lead in a live wake: its agent's own session, naming the wake (`Mue-Lead-Wake`) as a lead run does. */
const wakes = new Map<string, string>();
async function leadIn(lead: string, slug: string): Promise<Actor> {
  if (!wakes.has(slug)) {
    const o = await w.offer(env.ctx, id(lead), null, false, "lead");
    if (!o) throw new Error(`no lead wake for ${lead}`);
    expect(o.lead?.project).toBe(slug);
    await w.claim(env.ctx, { memberId: id(lead), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
    wakes.set(slug, o.claim_id);
  }
  const { actor } = await authenticate(env.ctx, (await agentSession(env.ctx, id(lead)))!);
  await actInWake(env.ctx, actor, wakes.get(slug)!);
  expect(actor.leadProject).toBe(slug);
  return actor;
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await apply({
    "people/teams.yaml": `${env.snap.files["people/teams.yaml"]!.trimEnd()}\n  crew:\n    title: Crew\n`,
    "people/members/bob.yaml": human("bob"),
    "people/members/carl.yaml": human("carl"),
    "people/members/eve.yaml": human("eve"),
    "people/members/dan.yaml": human("dan"),
    "people/members/alead.yaml": agent("alead"),
    "people/members/blead.yaml": agent("blead"),
    "people/members/slead.yaml": agent("slead"),
    "people/members/olead.yaml": agent("olead"),
    "people/members/shared.yaml": agent("shared"),
    "people/members/crewbot.yaml": agent("crewbot", "crew"),
    "people/members/apc.yaml": agent("apc", 'work_filter:\n  - "mue/**"\n  - { channel: "our-work/**", led_by: alead }\n'),
    "people/members/hlead.yaml": agent("hlead"),
    "people/members/clead.yaml": agent("clead"),
    // Two lead-scoped rules: each takes its own lead's threads, never a thread of both.
    "people/members/abpc.yaml": agent("abpc", 'work_filter:\n  - { channel: "our-work/**", led_by: alead }\n  - { channel: "our-work/**", led_by: blead }\n  - { channel: "our-work/**", led_by: clead }\n'),
    // Lead channels. ap's lets its owner Bob talk to its lead; sp's only admins; opn's every member.
    "channels/leads-a/channel.yaml": chan("ch_owleadsa", "    post: [member:ada, member:bob, member:alead]\n"),
    "channels/leads-b/channel.yaml": chan("ch_owleadsb", "    post: [member:ada, member:carl, member:blead]\n"),
    "channels/leads-s/channel.yaml": chan("ch_owleadss", "    post: [member:ada, member:slead]\n"),
    "channels/leads-open/channel.yaml": chan("ch_owleadsopen", ""),
    "channels/leads-h/channel.yaml": chan("ch_owleadsh", "    post: [member:ada, member:bob, member:hlead]\n"),
    "channels/leads-c/channel.yaml": chan("ch_owleadsc", "    post: [member:ada, member:bob, member:clead]\n"),
    "channels/leads-p/channel.yaml": chan("ch_owleadsp", "    post: [member:ada, member:bob, member:carl]\n"),
    // hush-proj's plan: Ada, Bob and its lead read it; to anyone else it is missing.
    "taxonomy/tags.yaml": `${env.snap.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/hush-proj/": { grants: { read: [member:ada, member:bob, member:hlead] } }\n`,
    // The shared workflow.
    "channels/our-work/channel.yaml": "schema: 1\nid: ch_ow\ntitle: Our work\n",
    // Dan, a person, and the shared worker's member administer it.
    "channels/our-work/build/channel.yaml": chan("ch_owbuild", "    work: [member:apc, member:shared]\n    admin: [member:dan, member:shared]\n", true, `${DONE}${NEXT}${ASK}`),
    "channels/our-work/pair/channel.yaml": chan("ch_owpair", PAIR),
    "channels/our-work/blocked/channel.yaml": chan("ch_owblocked", "    work: [member:ada]\n    claim: [member:ada, project:lead]\n", false),
    "channels/mue/dev/channel.yaml": chan("ch_owmuedev", "    work: [member:apc]\n"),
    // Named in admin grants: workers by member: and team:, leads by member:.
    "channels/capped/channel.yaml": chan("ch_owcapped", "    work: [member:shared, member:crewbot]\n    admin: [member:shared, team:crew, member:slead, member:olead]\n", true, `${DONE}    ask_admins:\n      kind: wait\n      description: ask the admins\n      ask: { pattern: question, to: admins, default: hold }\n`),
  });
  for (const m of ["alead", "blead", "slead", "olead", "shared", "crewbot", "apc", "abpc", "hlead", "clead"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json(ADVERT as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
  const project = (slug: string, owner: string, lead: string, channel: string) =>
    content.createProject(env.ctx, ada, { slug, title: `Project ${slug}`, goal: `Make ${slug} better.`, lead, lead_channel: channel, owner });
  await project("ap", "bob", "alead", "leads-a");
  await project("bp", "carl", "blead", "leads-b");
  await project("sp", "ada", "slead", "leads-s");
  await project("opn", "ada", "olead", "leads-open");
  await project("hush-proj", "bob", "hlead", "leads-h");
  await project("cp1", "ada", "clead", "leads-c");
  await project("cp2", "ada", "clead", "leads-c");
  // A person leads hum.
  await project("hum", "ada", "carl", "leads-p");
});
afterAll(() => env.close());

describe("a worker claim never administers a channel outside restricted channels", () => {
  test("named by member: or team:, it is refused waive, cancel and priority, and an ask to the channel's admins, with why", async () => {
    const ch = env.snap.channels.get("ch_owcapped")!;
    for (const worker of ["shared", "crewbot"]) {
      const target = await post("ada", "capped");
      const claim = await workerClaim(worker, await post("ada", "capped"));
      expect(isChannelAdmin(env.snap, claim, ch)).toBe(false);
      expect(can(env.snap, claim, "admin", ch)).toBe(false);
      // The same member outside a claim still administers it: the grant is the claim's to lose, not the member's.
      expect(isChannelAdmin(env.snap, { memberId: id(worker), sessionKind: "cli" }, ch)).toBe(true);
      for (const [verb, args] of [["waive", { depends_on: target }], ["cancel", {}], ["priority", { priority: 1 }]] as const) {
        const e = await refusal(w.threadVerb(env.ctx, claim, target, verb, args));
        expect([verb, e?.status]).toEqual([verb, 403]);
        expect(e!.message).toContain("#capped's admin grant does not apply to a worker claim here");
        expect(e!.extra?.["hint"]).toMatch(/only runs the step it claimed/);
      }
      // An ask to the channel's admins: its member answers it, its claim does not.
      const asked = await post("ada", "capped");
      const asker = await workerClaim(worker === "shared" ? "crewbot" : "shared", asked);
      await w.exitThread(env.ctx, asker, asked, { exit: "ask_admins", ask: { body: "Which?" } });
      const [q] = await env.sql<{ id: string; to_id: string }[]>`select id, to_id from questions where thread_id = ${asked}`;
      expect(q!.to_id).toBe("admin:ch_owcapped");
      const at = { ch, tags: undefined };
      expect(w.mayAnswer(env.snap, claim, { to_kind: "role", to_id: q!.to_id }, at)).toBe(false);
      expect((await refusal(w.answerAsk(env.ctx, claim, q!.id, "this")))?.status).toBe(403);
      expect(w.mayAnswer(env.snap, { memberId: id(worker), sessionKind: "cli" }, { to_kind: "role", to_id: q!.to_id }, at)).toBe(true);
      // Nor does it merge a change to the channel it administers by grant.
      const d = await createDraft(env.ctx, id(worker), { "channels/capped/notes.md": "x\n" }, "cap test");
      const merged = await refusal(mergeDraft(env.ctx, claim, d.id, d.version, d.diff_hash));
      expect(merged?.status).toBe(403);
      expect(merged!.message).toBe("channels/capped/notes.md is outside a subtree you administer; #capped's admin grant does not apply to a worker claim here");
    }
  });

  test("a lead session uses a channel's admin grant only from a lead channel where no one but that channel's admins posts", async () => {
    const ch = env.snap.channels.get("ch_owcapped")!;
    // sp's lead channel: Ada (an owner) and the lead itself post. opn's: every member.
    const sp = await leadIn("slead", "sp");
    const opn = await leadIn("olead", "opn");
    expect(isChannelAdmin(env.snap, sp, ch)).toBe(true);
    expect(isChannelAdmin(env.snap, opn, ch)).toBe(false);
    // No admitted wake: never, wherever its grants name it.
    const bare = (await authenticate(env.ctx, (await agentSession(env.ctx, id("slead")))!)).actor;
    expect(isChannelAdmin(env.snap, bare, ch)).toBe(false);
    const th = await post("ada", "capped");
    expect((await w.threadVerb(env.ctx, sp, th, "priority", { priority: 7 })).state).toBe("ready");
    const e = await refusal(w.threadVerb(env.ctx, opn, th, "priority", { priority: 8 }));
    expect(e?.status).toBe(403);
    expect(e!.message).toContain("#capped's admin grant does not apply to this lead session here");
    expect(e!.extra?.["hint"]).toMatch(/lead channel lets no one but that channel's admins post/);
    // Once Bob may post in sp's lead channel too, sp's lead loses the grant at its next request.
    await apply({ "channels/leads-s/channel.yaml": chan("ch_owleadss", "    post: [member:ada, member:slead, member:bob]\n") });
    expect(isChannelAdmin(env.snap, await leadIn("slead", "sp"), ch)).toBe(false);
    await apply({ "channels/leads-s/channel.yaml": chan("ch_owleadss", "    post: [member:ada, member:slead]\n") });
  });
});

describe("a project's lead operates on its own project's threads", () => {
  test("on a sole-project thread a trusted member put under it: cancel, retry, release, waive, rename, priority", async () => {
    const lead = await leadIn("alead", "ap");
    const cancelled = await post("bob", "our-work/build", ["ap"]);
    expect((await w.threadVerb(env.ctx, lead, cancelled, "cancel")).state).toBe("cancelled");

    const failed = await post("bob", "our-work/build", ["ap"]);
    await w.threadVerb(env.ctx, ada, failed, "fail", { reason: "test" });
    expect((await w.threadVerb(env.ctx, lead, failed, "retry")).state).toBe("ready");

    const held = await post("bob", "our-work/build", ["ap"]);
    await workerClaim("shared", held);
    await w.release(env.ctx, lead, held);
    expect((await w.getThread(env.sql, held)).state).toBe("ready");

    const dep = await post("bob", "our-work/build", ["ap"]);
    const waiting = await post("bob", "our-work/build", ["ap"]);
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${waiting}, ${dep}, 'hard')`;
    await env.sql`update threads set state = 'blocked' where id = ${waiting}`;
    await w.threadVerb(env.ctx, lead, waiting, "waive", { depends_on: dep });
    expect((await env.sql<{ mode: string }[]>`select mode from thread_deps where thread_id = ${waiting}`)[0]!.mode).toBe("soft");

    const named = await post("bob", "our-work/build", ["ap"]);
    await w.renameThread(env.ctx, lead, named, "Renamed by its lead");
    await w.threadVerb(env.ctx, lead, named, "priority", { priority: 3 });
    expect(await w.getThread(env.sql, named)).toMatchObject({ title: "Renamed by its lead", priority: 3 });

    // The thread page offers what the verbs accept.
    const page = await views.threadDetail(env.ctx, lead, named);
    expect(page.can).toMatchObject({ cancel: true, priority: true, waive: true, rename: true });
    // No more: not failing it, not configuration.
    expect((await refusal(w.threadVerb(env.ctx, lead, named, "fail", { reason: "no" })))?.status).toBe(403);
  });

  test("never on an untagged, cross-tagged, other project's or untrusted thread, nor from a worker claim of the same agent", async () => {
    const lead = await leadIn("alead", "ap");
    const untagged = await post("bob", "our-work/build");
    const cross = await post("bob", "our-work/build", ["ap", "bp"]);
    const other = await post("carl", "our-work/build", ["bp"]);
    // Eve may read ap's plan and post here, not talk to ap's lead: her thread, or her tag on Bob's, is not vouched.
    const spoofed = await post("eve", "our-work/build", ["ap"]);
    const tagged = await post("bob", "our-work/build");
    await tagThread(env.ctx, person("eve"), tagged, "ap");
    for (const th of [untagged, cross, other, spoofed, tagged]) {
      for (const verb of ["cancel", "priority"] as const) {
        expect([th, verb, (await refusal(w.threadVerb(env.ctx, lead, th, verb, { priority: 1 })))?.status]).toEqual([th, verb, 403]);
      }
      expect((await refusal(w.renameThread(env.ctx, lead, th, "nope")))?.status).toBe(403);
    }
    // Another project's lead, and the lead's agent acting as a worker, lead nothing here.
    const bob = await post("bob", "our-work/build", ["ap"]);
    expect((await refusal(w.threadVerb(env.ctx, await leadIn("blead", "bp"), bob, "cancel")))?.status).toBe(403);
    const tags = await threadTags(env.sql, bob);
    const ch = env.snap.channels.get("ch_owbuild")!;
    expect(leadsThread(env.snap, lead, ch, tags, () => true)).toBe(true);
    expect(leadsThread(env.snap, { memberId: id("alead"), sessionKind: "claim", claimId: "cl_x", claimChannel: "ch_owleadsa", leadProject: "ap" }, ch, tags, () => true)).toBe(false);
    expect(leadsThread(env.snap, { ...lead, leadProject: "sp" }, ch, tags, () => true)).toBe(false);
    expect(leadsThread(env.snap, { ...lead, untrusted: true }, ch, tags, () => true)).toBe(false);
    // An inherited tag carries its ancestor's tagger: Eve's tag on a parent never vouches for its successor.
    const parent = await post("bob", "our-work/build");
    await tagThread(env.ctx, person("eve"), parent, "ap");
    const out = await w.exitThread(env.ctx, await workerClaim("shared", parent), parent, { exit: "next" });
    const successor = out.successors[0]!.id;
    const inherited = await threadTags(env.sql, successor);
    expect(inherited.projects).toEqual([{ slug: "ap", leadId: id("alead"), leadChannelId: "ch_owleadsa", vouchers: [id("bob"), id("eve")] }]);
    expect((await refusal(w.exitThread(env.ctx, lead, successor, { exit: "done" })))?.status).toBe(403);
    // Bob's own thread, carried on the same way, is its lead's.
    const own = await post("bob", "our-work/build", ["ap"]);
    const carried = (await w.exitThread(env.ctx, await workerClaim("shared", own), own, { exit: "next" })).successors[0]!.id;
    expect((await w.exitThread(env.ctx, lead, carried, { exit: "done" })).state).toBe("settled");
    const fake: ThreadTags = { trusted: true, projects: [{ slug: "ap", leadId: id("alead"), leadChannelId: "ch_owleadsa", vouchers: [id("bob"), id("eve")] }], suspended: [] };
    expect(leadsThread(env.snap, lead, ch, fake, () => true)).toBe(false);
    expect(leadsThread(env.snap, lead, ch, { ...fake, projects: [{ ...fake.projects[0]!, vouchers: [id("bob")] }] }, () => true)).toBe(true);
    expect(leadsThread(env.snap, lead, ch, { ...fake, trusted: false, projects: [{ ...fake.projects[0]!, vouchers: [id("bob")] }] }, () => true)).toBe(false);
    expect(mayVouch(env.snap, lead)).toBe(true);
  });

  test("it settles a ready thread in a step whose claim grant names project:lead, only its own project's", async () => {
    const lead = await leadIn("alead", "ap");
    const mine = await post("bob", "our-work/blocked", ["ap"]);
    const theirs = await post("carl", "our-work/blocked", ["bp"]);
    const page = await views.threadDetail(env.ctx, lead, mine);
    expect(page.can.settle).toBe(true);
    expect((await w.exitThread(env.ctx, lead, mine, { exit: "done", summary: "handled by ap's lead" })).state).toBe("settled");
    expect((await refusal(w.exitThread(env.ctx, lead, theirs, { exit: "done" })))?.status).toBe(403);
    expect((await views.threadDetail(env.ctx, lead, theirs)).can.settle).toBe(false);
    // Past an open ask too, in this step alone.
    const asked = await post("bob", "our-work/blocked", ["ap"]);
    await env.sql`update threads set state = 'waiting' where id = ${asked}`;
    await env.sql`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern) values ('qn_owlead', ${asked}, true, 'member', ${id("bob")}, 'Go?', 'approval')`;
    expect((await views.threadDetail(env.ctx, lead, asked)).can).toMatchObject({ settle: true, ready: false });
    expect((await w.exitThread(env.ctx, lead, asked, { exit: "done" })).state).toBe("settled");
    // In a step without project:lead, its own project's thread waits for the step's people.
    const build = await post("bob", "our-work/build", ["ap"]);
    expect((await refusal(w.exitThread(env.ctx, lead, build, { exit: "done" })))?.status).toBe(403);
  });

  test("project:lead belongs in the claim grant only", () => {
    const files = { ...env.snap.files, "channels/our-work/blocked/channel.yaml": chan("ch_owblocked", "    work: [member:ada, project:lead]\n", false) };
    expect(invalidIn(files)).toContain("grant work: 'project:lead' belongs in the claim grant only (a project's lead settles its threads there)");
  });

  test("it never re-pins: not by repin, nor by retry --repin; a scoped retry grant does not re-pin either", async () => {
    const lead = await leadIn("alead", "ap");
    const th = await post("bob", "our-work/build", ["ap"]);
    const pin = (await w.getThread(env.sql, th)).config_rev;
    await w.threadVerb(env.ctx, ada, th, "fail", { reason: "test" });
    // The configuration moves on, so a re-pin would move the thread.
    await apply({ "channels/our-work/notes.md": "The shared workflow.\n" });
    expect(env.snap.rev).not.toBe(pin);
    for (const who of [lead, { memberId: id("shared"), sessionKind: "claim", claimId: "cl_scoped", scope: { verbs: ["retry"], threads: [th] } } as Actor]) {
      const e = await refusal(w.threadVerb(env.ctx, who, th, "retry", { repin: true }));
      expect(e?.status).toBe(403);
      expect(e!.message).toContain("retry --repin needs a channel admin, an operator or a scoped retry_repin grant");
      expect(await w.getThread(env.sql, th)).toMatchObject({ state: "failed", config_rev: pin });
    }
    // Retry alone is the lead's: the thread is ready again, on its own pin.
    expect((await w.threadVerb(env.ctx, lead, th, "retry")).state).toBe("ready");
    expect((await w.getThread(env.sql, th)).config_rev).toBe(pin);
    expect((await refusal(w.threadVerb(env.ctx, lead, th, "repin")))?.status).toBe(403);
    expect((await w.getThread(env.sql, th)).config_rev).toBe(pin);
  });

  test("project:lead is no principal in a secret's grants or a path rule's: the channel claim grant alone takes it", () => {
    for (const k of ["use", "reveal", "edit"]) {
      const files = { ...env.snap.files, "secrets.yaml": `lead-key:\n  grants: { ${k}: [project:lead] }\n` };
      expect(invalidIn(files)).toContain(`lead-key: grant ${k}: invalid principal 'project:lead'`);
    }
    for (const k of ["read", "edit"]) {
      const files = { ...env.snap.files, "taxonomy/tags.yaml": `paths:\n  "workspace:projects/ap/": { grants: { ${k}: [project:lead] } }\n` };
      expect(invalidIn(files)).toContain(`workspace:projects/ap/: grant ${k}: invalid principal 'project:lead'`);
    }
    // The ordinary principals still validate there.
    expect(invalidIn({ ...env.snap.files, "secrets.yaml": "lead-key:\n  grants: { use: [member:ada] }\n" }).filter((m) => m.startsWith("lead-key"))).toEqual([]);
  });

  test("its retry is offered and sent without a re-pin, over HTTP as the web sends it; an admin's re-pins", async () => {
    const lead = await leadIn("alead", "ap");
    const app = buildApp(env.ctx);
    const leadToken = (await agentSession(env.ctx, id("alead")))!;
    const adaToken = await createSession(env.ctx, id("ada"), "cli");
    const as = (who: "lead" | "ada") => ({ authorization: `Bearer ${who === "lead" ? leadToken : adaToken}`, ...(who === "lead" ? { "mue-lead-wake": wakes.get("ap")! } : {}) });
    /** What the thread page and the Needs me card read for `who`: `can` and the failed list's row. */
    const facts = async (who: "lead" | "ada", th: string) => {
      const page = await app.request(`/v1/threads/${th}`, { headers: as(who) });
      const list = await app.request("/v1/failed", { headers: as(who) });
      expect([page.status, list.status]).toEqual([200, 200]);
      const can = ((await page.json()) as { can: Record<string, boolean> }).can;
      const row = ((await list.json()) as { threads: { id: string; can_retry: boolean; repin: boolean }[] }).threads.find((r) => r.id === th)!;
      return { can, row };
    };
    /** Retry `th` as `who` with the body a web control builds. */
    const retry = async (who: "lead" | "ada", th: string, body: unknown) =>
      app.request(`/v1/threads/${th}/retry`, { method: "POST", headers: { ...as(who), "content-type": "application/json" }, body: JSON.stringify(body) });
    const failedOnOldPin = async () => {
      const th = await post("bob", "our-work/build", ["ap"]);
      await w.threadVerb(env.ctx, ada, th, "fail", { reason: "test" });
      return th;
    };
    const mine = await failedOnOldPin();
    const theirs = await failedOnOldPin();
    const pin = (await w.getThread(env.sql, mine)).config_rev;
    await apply({ "channels/our-work/notes.md": `The shared workflow, moved on (${mine}).\n` });
    expect(env.snap.rev).not.toBe(pin);

    // ap's lead may retry, not re-pin: every surface says so, and every Retry control sends a plain retry.
    const l = await facts("lead", mine);
    expect(l.can).toMatchObject({ retry: true, retry_repin: false });
    expect(l.row).toMatchObject({ can_retry: true, repin: false });
    expect(retryBody(l.can["retry_repin"]!)).toEqual({}); // thread page: failed card and options menu
    expect(retryBody(l.row.repin)).toEqual({}); // Needs me card
    expect(request("retry", mine, { repin: true }, [], l.can["retry_repin"])).toEqual(["threads.retry", { id: mine }, {}]); // batch picker, box ticked
    const res = await retry("lead", mine, retryBody(l.can["retry_repin"]!));
    expect(res.status).toBe(200);
    expect(await w.getThread(env.sql, mine)).toMatchObject({ state: "ready", config_rev: pin });

    // A channel admin in the same setup: its retry re-pins, and the same controls send it.
    const a = await facts("ada", theirs);
    expect(a.can).toMatchObject({ retry: true, retry_repin: true });
    expect(a.row).toMatchObject({ can_retry: true, repin: true });
    expect(retryBody(a.can["retry_repin"]!)).toEqual({ repin: true });
    expect(request("retry", theirs, { repin: true }, [], a.can["retry_repin"])).toEqual(["threads.retry", { id: theirs }, { repin: true }]);
    expect((await retry("ada", theirs, retryBody(a.row.repin))).status).toBe(200);
    expect(await w.getThread(env.sql, theirs)).toMatchObject({ state: "ready", config_rev: env.snap.rev });
  });

  test("its powers read the same in the channel list, the failed list and the thread page, and the verbs agree", async () => {
    const lead = await leadIn("alead", "ap");
    const other = await leadIn("blead", "bp");
    const failed = await post("bob", "our-work/build", ["ap"]);
    await w.threadVerb(env.ctx, ada, failed, "fail", { reason: "test" });
    const ready = await post("bob", "our-work/blocked", ["ap"]);
    /** The thread's `can` as its channel's list row and its page give it: the same. */
    const seen = async (who: Actor, th: string, channel: string, state: string) => {
      const row = (await views.channelThreads(env.ctx, who, channel, { state, limit: 100 })).threads.find((r) => r.id === th)!;
      const page = await views.threadDetail(env.ctx, who, th);
      expect(row.can).toEqual(page.can);
      return page.can;
    };
    const listed = async (who: Actor) => (await views.failedThreads(env.ctx, who)).threads.find((r) => r.id === failed);
    // ap's lead: retry and cancel everywhere, and settling through project:lead.
    expect(await seen(lead, failed, "our-work/build", "done")).toMatchObject({ retry: true, cancel: true });
    expect(await listed(lead)).toMatchObject({ can_retry: true, can_cancel: true, why_not: null });
    expect((await seen(lead, ready, "our-work/blocked", "open")).settle).toBe(true);
    // bp's lead: none of it, and the verbs refuse.
    expect(await seen(other, failed, "our-work/build", "done")).toMatchObject({ retry: false, cancel: false });
    expect(await listed(other)).toMatchObject({ can_retry: false, can_cancel: false });
    expect((await seen(other, ready, "our-work/blocked", "open")).settle).toBe(false);
    expect((await refusal(w.threadVerb(env.ctx, other, failed, "retry")))?.status).toBe(403);
    expect((await refusal(w.exitThread(env.ctx, other, ready, { exit: "done" })))?.status).toBe(403);
    expect((await w.threadVerb(env.ctx, lead, failed, "retry")).state).toBe("ready");
    expect((await w.exitThread(env.ctx, lead, ready, { exit: "done" })).state).toBe("settled");
  });

  test("a lead whose wake no longer admits it settles nothing: the exit rechecks its admission", async () => {
    const lead = await leadIn("alead", "ap");
    const th = await post("bob", "our-work/blocked", ["ap"]);
    const wake = wakes.get("ap")!;
    const [c] = await env.sql<{ status: string }[]>`select status from claims where id = ${wake}`;
    await env.sql`update claims set status = 'ended' where id = ${wake}`;
    try {
      expect((await refusal(w.exitThread(env.ctx, lead, th, { exit: "done" })))?.code).toBe("claim_superseded");
    } finally {
      await env.sql`update claims set status = ${c!.status} where id = ${wake}`;
    }
    expect((await w.getThread(env.sql, th)).state).toBe("ready");
  });
});

describe("an ask to: lead", () => {
  /** A worker's question on a new thread posted by `by`, tagged `projects`: the ask's row. */
  async function asked(by: string, projects: string[]) {
    const th = await post(by, "our-work/build", projects);
    await w.exitThread(env.ctx, await workerClaim("shared", th), th, { exit: "question", ask: { body: "Which way?" } });
    const [q] = await env.sql<{ id: string; to_kind: string; to_id: string }[]>`select id, to_kind, to_id from questions where thread_id = ${th}`;
    return { th, q: q! };
  }

  test("is answered by the project's lead from its wake, or by its owner; not by its agent's worker claim or another lead", async () => {
    const { th, q } = await asked("bob", ["ap"]);
    expect(q).toMatchObject({ to_kind: "role", to_id: `lead:ap:${id("bob")}` });
    const lead = await leadIn("alead", "ap");
    const at = { ch: env.snap.channels.get("ch_owbuild"), tags: await threadTags(env.sql, th) };
    const claimOfLead: Actor = { memberId: id("alead"), sessionKind: "claim", claimId: "cl_x", claimChannel: "ch_owbuild" };
    expect(w.mayAnswer(env.snap, claimOfLead, q, at)).toBe(false);
    expect(w.mayAnswer(env.snap, await leadIn("blead", "bp"), q, at)).toBe(false);
    expect(w.mayAnswer(env.snap, person("carl"), q, at)).toBe(false);
    expect(w.mayAnswer(env.snap, person("bob"), q, at)).toBe(true);
    expect(w.mayAnswer(env.snap, ada, q, at)).toBe(true);
    expect(w.mayAnswer(env.snap, lead, q, at)).toBe(true);
    // A lead session with no admitted wake is not the lead.
    expect(w.mayAnswer(env.snap, (await authenticate(env.ctx, (await agentSession(env.ctx, id("alead")))!)).actor, q, at)).toBe(false);
    expect((await w.answerAsk(env.ctx, lead, q.id, "left")).state).toBe("ready");
    expect((await w.getThread(env.sql, th)).state).toBe("ready");
    // Its owner answers the next one.
    const next = await asked("bob", ["ap"]);
    expect((await w.answerAsk(env.ctx, person("bob"), next.q.id, "right")).state).toBe("ready");
  });

  test("falls back to the lineage owner with no project, several, or no live lead", async () => {
    for (const projects of [[], ["ap", "bp"]]) {
      const { q } = await asked("bob", projects);
      expect(q).toMatchObject({ to_kind: "member", to_id: id("bob") });
    }
    await content.createProject(env.ctx, ada, { slug: "np", title: "No lead", goal: "Nothing runs.", owner: "carl" });
    const { q } = await asked("bob", ["np"]);
    expect(q).toMatchObject({ to_kind: "member", to_id: id("bob") });
  });

  test("goes to the owner when its tag is not vouched, and the lead answers only while the thread is led under its project", async () => {
    const lead = await leadIn("alead", "ap");
    // Eve may read ap's plan and post here, not talk to ap's lead: her thread, and her tag on Bob's, reach the owner.
    const own = await asked("eve", ["ap"]);
    expect(own.q).toMatchObject({ to_kind: "member", to_id: id("eve") });
    const th = await post("bob", "our-work/build");
    await tagThread(env.ctx, person("eve"), th, "ap");
    await w.exitThread(env.ctx, await workerClaim("shared", th), th, { exit: "question", ask: { body: "Which way?" } });
    const [tagged] = await env.sql<{ id: string; to_kind: string; to_id: string }[]>`select id, to_kind, to_id from questions where thread_id = ${th}`;
    expect(tagged).toMatchObject({ to_kind: "member", to_id: id("bob") });
    for (const q of [own.q, tagged!]) expect((await refusal(w.answerAsk(env.ctx, lead, q.id, "left")))?.status).toBe(403);
    // A lead ask on a thread cross-tagged since: no longer its lead's (ledProject), still its owner's.
    const later = await asked("bob", ["ap"]);
    expect(later.q.to_id).toBe(`lead:ap:${id("bob")}`);
    await tagThread(env.ctx, person("eve"), later.th, "bp");
    expect((await refusal(w.answerAsk(env.ctx, lead, later.q.id, "left")))?.status).toBe(403);
    expect((await w.answerAsk(env.ctx, person("bob"), later.q.id, "right")).state).toBe("ready");
  });

  test("is answered by an admin of the thread's channel, a person or an agent's own session, never by a worker claim", async () => {
    for (const who of [person("dan"), { memberId: id("shared"), sessionKind: "cli" } as Actor]) {
      const { th, q } = await asked("bob", ["ap"]);
      expect((await views.threadDetail(env.ctx, who, th)).questions.find((x) => x.id === q.id)?.can_answer).toBe(true);
      expect((await w.answerAsk(env.ctx, who, q.id, "left")).state).toBe("ready");
    }
    // The same member's grant, through a capped worker claim (ADR 0013): refused.
    const { q } = await asked("bob", ["ap"]);
    const claim = await workerClaim("shared", await post("bob", "our-work/build"));
    expect((await refusal(w.answerAsk(env.ctx, claim, q.id, "left")))?.status).toBe(403);
  });

  test("a person who leads the project answers it from their own sessions", async () => {
    const { q } = await asked("bob", ["hum"]);
    expect(q.to_id).toBe(`lead:hum:${id("ada")}`);
    expect((await refusal(w.answerAsk(env.ctx, person("eve"), q.id, "left")))?.status).toBe(403);
    expect((await w.answerAsk(env.ctx, person("carl"), q.id, "left")).state).toBe("ready");
  });

  test("names its project only to who reads the project's plan: the thread page, over HTTP, and the inbox", async () => {
    const { th, q } = await asked("bob", ["hush-proj"]);
    expect(q.to_id).toBe(`lead:hush-proj:${id("bob")}`);
    const app = buildApp(env.ctx);
    const page = async (who: string) => {
      const res = await app.request(`/v1/threads/${th}`, { headers: { authorization: `Bearer ${await createSession(env.ctx, id(who), "cli")}` } });
      expect(res.status).toBe(200);
      return ((await res.json()) as { questions: { id: string; to_id: string }[] }).questions;
    };
    // Eve reads the thread, not hush-proj: the ask says a lead, not which.
    const eve = await page("eve");
    expect(JSON.stringify(eve)).not.toContain("hush-proj");
    expect(eve.find((x) => x.id === q.id)?.to_id).toBe("lead");
    expect((await page("bob")).find((x) => x.id === q.id)?.to_id).toBe(q.to_id);
    // Dan administers the channel, so the ask is his to answer, in his inbox, without the project.
    const inbox = (await views.needsMe(env.ctx, person("dan"))).decide.find((x) => x.id === q.id);
    expect(inbox?.to_id).toBe("lead");
    expect(JSON.stringify(inbox)).not.toContain("hush-proj");
    expect((await views.needsMe(env.ctx, person("bob"))).decide.find((x) => x.id === q.id)?.to_id).toBe(q.to_id);
  });
});

describe("a lead's personal worker takes its lead's work only", () => {
  test("its lead's #our-work threads and plain #mue threads, never another lead's, a cross-tagged or a tag-spoofed one; a shared worker takes all", async () => {
    // Other leads' threads ahead of it in the queue never fill its candidate window.
    const others = [];
    for (let i = 0; i < 7; i++) others.push(await post("carl", "our-work/build", ["bp"], `bp ${i}`));
    const cross = await post("bob", "our-work/build", ["ap", "bp"]);
    const spoofed = await post("eve", "our-work/build", ["ap"]);
    const untagged = await post("bob", "our-work/build");
    const mine = await post("bob", "our-work/build", ["ap"]);
    const mue = await post("eve", "mue/dev");
    for (const th of [...others, cross, spoofed, untagged]) expect(await w.offer(env.ctx, id("apc"), th)).toBeNull();
    // Its next offer is its lead's work (an earlier test's, or this one's), whatever waits ahead of it.
    const next = (await w.offer(env.ctx, id("apc")))!;
    expect([...others, cross, spoofed, untagged]).not.toContain(next.thread.id);
    expect((await threadTags(env.sql, next.thread.id)).projects.map((p) => p.leadId)).toEqual([id("alead")]);
    for (const th of [mine, mue]) expect((await w.offer(env.ctx, id("apc"), th))?.thread.id).toBe(th);

    // `mue why` names each skip.
    const said = async (th: string) => (await why(env.ctx, ada, th)).reasons.find((r) => r.startsWith("@apc:")) ?? "";
    expect(await said(others[0]!)).toMatch(/^@apc: work_filter skips it: .*led by @alead, one lead per rule; this one is tagged bp \(led by @blead\)/);
    expect(await said(cross)).toMatch(/work_filter skips it: .*tagged bp/);
    expect(await said(spoofed)).toMatch(/work_filter skips it: its tag on ap is not vouched/);
    expect(await said(untagged)).toMatch(/work_filter skips it: .*this thread has no project/);
    expect((await why(env.ctx, ada, others[0]!)).candidates).toEqual(["@shared"]);

    // The shared worker, with no filter, takes the rest.
    for (const th of [...others, cross, spoofed, untagged]) expect((await w.offer(env.ctx, id("shared"), th))?.thread.id).toBe(th);
  });

  test("an offer whose thread is cross-tagged before it starts lapses, and a run is never staged for it there", async () => {
    const th = await post("bob", "our-work/build", ["ap"]);
    const o = (await w.offer(env.ctx, id("apc"), th))!;
    await tagThread(env.ctx, person("bob"), th, "bp");
    const actor = (await authenticate(env.ctx, o.claim_token!)).actor;
    expect((await refusal(w.claim(env.ctx, actor, th)))?.code).toBe("offer_lapsed");
    expect((await w.getThread(env.sql, th)).state).toBe("ready");
    const e = await refusal(w.runThread(env.ctx, ada, th, { for: "apc" }));
    expect(e?.code).toBe("cannot_run_here");
    expect(e!.message).toMatch(/@apc would never be offered it: .*tagged bp/);
    expect(w.runnableChannels(env.snap, id("apc")).map((c) => c.path).sort()).toEqual(["mue/dev", "our-work/blocked", "our-work/build", "our-work/pair"]);
  });

  test("the filter is pure: no filter takes everything, a plain glob opens a channel, led_by needs every tag vouched", () => {
    const ch = env.snap.channels.get("ch_owbuild")!;
    const t = (leadId: string, vouchers = [id("bob")]): ThreadTags["projects"][number] => ({ slug: "x", leadId, leadChannelId: "ch_owleadsa", vouchers });
    expect(workFilterSkips(env.snap, id("shared"), ch, { trusted: true, projects: [], suspended: [] }, ada)).toBeNull();
    expect(workFilterSkips(env.snap, id("apc"), env.snap.channels.get("ch_owmuedev")!, { trusted: false, projects: [], suspended: [] }, ada)).toBeNull();
    expect(workFilterSkips(env.snap, id("apc"), ch, { trusted: true, projects: [t(id("alead"))], suspended: [] }, ada)).toBeNull();
    expect(workFilterSkips(env.snap, id("apc"), ch, { trusted: true, projects: [t(id("alead"))], suspended: [id("bob")] }, ada)).toMatch(/not vouched/);
    expect(workFilterSkips(env.snap, id("apc"), env.snap.channels.get("ch_owcapped")!, { trusted: true, projects: [], suspended: [] }, ada)).toBe("#capped matches none of its work_filter rules");
  });

  test("its rules are taken whole: one rule's lead leads every tagged project, so a thread of two leads is no rule's", async () => {
    // Ada may post in every lead channel, so each of her tags is vouched: only the rules decide.
    const both = await post("ada", "our-work/pair", ["ap", "bp"]);
    const e = await refusal(w.runThread(env.ctx, ada, both, { for: "abpc" }));
    expect(e?.code).toBe("cannot_run_here");
    expect(e!.message).toMatch(/one lead per rule; this one is tagged with projects of different leads: ap \(led by @alead\), bp \(led by @blead\)/);
    expect(await w.offer(env.ctx, id("abpc"), both)).toBeNull();
    // Cross-tagged threads ahead of it never fill its candidate window.
    for (let i = 0; i < 6; i++) await post("ada", "our-work/pair", ["ap", "bp"], `both ${i}`);
    const mine = await post("ada", "our-work/pair", ["bp"]);
    expect((await w.offer(env.ctx, id("abpc")))?.thread.id).toBe(mine);
    // One offered while it had one lead lapses once it is cross-tagged.
    const later = await post("ada", "our-work/pair", ["ap"]);
    const o = (await w.offer(env.ctx, id("abpc"), later))!;
    await tagThread(env.ctx, ada, later, "bp");
    expect((await refusal(w.claim(env.ctx, (await authenticate(env.ctx, o.claim_token!)).actor, later)))?.code).toBe("offer_lapsed");
  });

  test("the offer query and the pure predicate agree, rule by rule", async () => {
    const ch = env.snap.channels.get("ch_owpair")!;
    const cases: [string[], boolean][] = [[["ap"], true], [["bp"], true], [["cp1", "cp2"], true], [["ap", "bp"], false], [["ap", "cp1"], false], [[], false]];
    for (const [projects, takes] of cases) {
      const th = await post("ada", "our-work/pair", projects);
      const pure = workFilterSkips(env.snap, id("abpc"), ch, await threadTags(env.sql, th), null) === null;
      const offered = (await w.offer(env.ctx, id("abpc"), th)) !== null;
      expect({ projects, pure, offered }).toEqual({ projects, pure: takes, offered: takes });
    }
  });

  test("why, a staged run and run --for name a project and its lead only to who reads its plan; the decision is the same", async () => {
    const dan = person("dan");
    const leak = /hush-proj|hlead/;
    // Dan administers #our-work/build, so he may stage runs there, but hush-proj is missing to him.
    const hidden = await post("bob", "our-work/build", ["hush-proj"]);
    expect((await views.threadDetail(env.ctx, dan, hidden)).projects).toEqual([]);
    const said = async (who: Actor, th: string) => (await why(env.ctx, who, th)).reasons.find((r) => r.startsWith("@apc:")) ?? "";
    expect(await said(dan, hidden)).toMatch(/^@apc: work_filter skips it: .*one lead per rule; this one is tagged with a project led by someone else$/);
    expect(await said(dan, hidden)).not.toMatch(leak);
    expect(await said(person("bob"), hidden)).toMatch(/this one is tagged hush-proj \(led by @hlead\)/);
    const refused = await refusal(w.runThread(env.ctx, dan, hidden, { for: "apc" }));
    expect(refused?.code).toBe("cannot_run_here");
    expect(refused!.message).not.toMatch(leak);
    expect((await refusal(w.runThread(env.ctx, person("bob"), hidden, { for: "apc" })))?.code).toBe("forbidden");
    expect((await refusal(w.runThread(env.ctx, ada, hidden, { for: "apc" })))!.message).toMatch(/tagged hush-proj \(led by @hlead\)/);
    // A run staged while the thread was ap's alone, then cross-tagged with hush-proj.
    const staged = await post("bob", "our-work/build", ["ap"]);
    await w.runThread(env.ctx, ada, staged, { for: "apc" });
    await tagThread(env.ctx, person("bob"), staged, "hush-proj");
    const blocker = async (who: Actor) => (await why(env.ctx, who, staged)).run!.blockers.find((b) => b.includes("work_filter")) ?? "";
    expect(await blocker(dan)).toMatch(/^@apc's work_filter skips it: .*this one is tagged with a project led by someone else$/);
    expect(await blocker(dan)).not.toMatch(leak);
    expect(await blocker(person("bob"))).toMatch(/tagged hush-proj \(led by @hlead\)/);
  });

  test("only an agent has a work_filter, and its led_by names a member", () => {
    const files = { ...env.snap.files, "people/members/eve.yaml": `${human("eve")}work_filter: ["mue/**"]\n`, "people/members/apc.yaml": agent("apc", "work_filter:\n  - { channel: \"our-work/**\", led_by: nobody }\n") };
    const messages = invalidIn(files);
    expect(messages).toContain("work_filter narrows an agent's offers: only an agent has one");
    expect(messages).toContain("work_filter: unknown led_by 'nobody'");
  });
});

describe("removing a member", () => {
  test("drops only the work_filter rules it leads, in either spelling; a filter left empty matches nothing", async () => {
    await apply({
      "people/members/xlead.yaml": agent("xlead"),
      "people/members/xpc.yaml": agent("xpc", 'work_filter:\n  - "mue/**"\n  - { channel: "our-work/**", led_by: "@xlead" }\n  - { channel: "our-work/**", led_by: blead }\n'),
      "people/members/xonly.yaml": agent("xonly", 'work_filter:\n  - { channel: "our-work/**", led_by: xlead }\n'),
      "channels/our-work/pair/channel.yaml": chan("ch_owpair", "    work: [member:abpc, member:xonly]\n"),
    });
    await env.sql`insert into hosts (member_id, adverts) values (${id("xonly")}, ${env.sql.json(ADVERT as never)}) on conflict (id) do update set adverts = excluded.adverts`;
    await people.remove(env.ctx, ada, "xlead");
    env.snap = await active(env.ctx);
    expect(env.snap.byHandle.has("xlead")).toBe(false);
    expect(env.snap.members.get(id("xpc"))!.work_filter).toEqual(["mue/**", { channel: "our-work/**", led_by: "blead" }]);
    expect(env.snap.members.get(id("xonly"))!.work_filter).toEqual([]);
    // Empty is not absent: xonly takes nothing, not everything.
    for (const projects of [[], ["ap"]]) expect(await w.offer(env.ctx, id("xonly"), await post("ada", "our-work/pair", projects))).toBeNull();
    expect(w.runnableChannels(env.snap, id("xonly"))).toEqual([]);
  });
});
