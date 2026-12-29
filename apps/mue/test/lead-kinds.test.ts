// Lead kinds, instances and conclude (ADR 0009, "Ownership and lifecycle are server-held"). A kind is a standing project
// the server marks as one; anyone who may talk to its lead starts an instance with that lead, which concludes and is
// kept. A project is its row: its owner, kind, instance link and conclusion are the server's, changed only by their
// verbs (project-transfer, project-edit --kind, project-new --kind, project-conclude, project-reopen) and by the removal
// cascade, never by a write of project.yaml. Each authority test asserts the end state after a sequence of writes (I-9),
// with Eve (who may post in the lead channel and is not below the owner, and manages evebot) and Cal (who reports to the
// owner and manages calbot), through every write path, on instances of both lead-channel kinds and on a plain project.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parse as parseYaml } from "yaml";
import { readFileSync } from "node:fs";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { agentSession, authenticate } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { actInWake } from "../src/server/leadlane.ts";
import * as people from "../src/server/people.ts";
import { tagThread } from "../src/server/tags.ts";
import { getTranscript } from "../src/server/transcripts.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor; // the installation's owner, an admin
let bea: Actor; // a member who may post in the lead channel, with no agent below her
let cal: Actor; // reports to Bea, may post in the lead channel, manages calbot
let dan: Actor; // reads the lead channel, may not post there
let eve: Actor; // may post in the lead channel, neither above nor below Bea, manages evebot
let hal: Actor; // a human admin

const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
/** A refusal's reason: a project write's `plan_invalid` reason, else its code. */
const reason = async (p: Promise<unknown>) => { const e = await fails(p); return (e.extra["reason"] as string | undefined) ?? e.code; };
const id = (h: string) => env.snap.byHandle.get(h)!;
const P = (slug: string) => `projects/${slug}/project.yaml`;
const repo = () => content.workspace(env.ctx);
const read = async (slug: string) => (await (await repo()).read(P(slug)))!;
type Row = { owner_id: string | null; lead_id: string | null; kind: boolean; kind_of: string | null; concluded_at: Date | null; retired: boolean; paused: boolean; parent_slugs: string[]; lead_thread_id: string | null };
const row = async (slug: string) => (await env.sql<Row[]>`
  select owner_id, lead_id, kind, kind_of, concluded_at, retired, paused, parent_slugs, lead_thread_id from projects where slug = ${slug}`)[0]!;
/** A legacy file, as a commit from before ADR 0009's server-held owner left it: written without any check. */
const legacy = async (slug: string, text: string) => (await repo()).write({ [P(slug)]: text }, { handle: "ada", id: ada.memberId }, "legacy");

/** Sets (raw YAML text) or removes (null) top-level keys of a file. */
type Edit = Record<string, string | null>;
const apply = (text: string, e: Edit) => Object.entries(e).reduce((t, [k, v]) => {
  // The key's line and its block's indented lines (a `|` scalar).
  const re = new RegExp(`^${k}:.*\\n(?:[ \\t]+.*\\n)*`, "m");
  const line = v === null ? "" : `${k}: ${v}\n`;
  return re.test(t) ? t.replace(re, line) : t + line;
}, text);
/** Every write path a project.yaml change takes (I-0). The edit form's values are text, never YAML. */
const ways: Record<string, (actor: Actor, slug: string, e: Edit) => Promise<unknown>> = {
  editProject: (actor, slug, e) => content.editProject(env.ctx, actor, slug, { set: e as never }),
  writeDoc: async (actor, slug, e) => content.writeDoc(env.ctx, actor, { path: P(slug), text: apply(await read(slug), e), base_rev: "HEAD" }),
  writeBatch: async (actor, slug, e) => content.writeBatch(env.ctx, actor, { files: { [P(slug)]: { text: apply(await read(slug), e), base: await (await repo()).head() } } }),
  recreate: async (actor, slug, e) => {
    const text = apply(await read(slug), e);
    await content.deleteDoc(env.ctx, actor, P(slug));
    try {
      return await content.writeDoc(env.ctx, actor, { path: P(slug), text, base_rev: "HEAD" });
    } finally {
      // Put it back as it was, so the next shape starts from the same project (its owner may: N-2).
      if ((await (await repo()).read(P(slug))) === null) {
        const [, last] = await (await repo()).log(P(slug), 2);
        await content.restoreDoc(env.ctx, ada, { path: P(slug), rev: `r${last!.rev}` });
      }
    }
  },
};

/** A project's lead in a live wake of `slug`: its agent's own session, naming the wake, as a lead run does. */
async function leadIn(lead: string, slug: string): Promise<Actor> {
  for (let i = 0; i < 50; i++) {
    const [live] = await env.sql<{ id: string }[]>`
      select c.id from claims c join threads t on t.id = c.thread_id where t.lead_of = ${slug} and c.kind = 'lead' and c.member_id = ${id(lead)} and c.status = 'active'`;
    if (live) {
      const { actor } = await authenticate(env.ctx, (await agentSession(env.ctx, id(lead)))!);
      await actInWake(env.ctx, actor, live.id);
      return actor;
    }
    const o = await w.offer(env.ctx, id(lead), null, false, "lead");
    if (!o) break;
    await w.claim(env.ctx, { memberId: id(lead), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
  }
  throw new Error(`no lead wake of ${lead} on ${slug}`);
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const human = (h: string, extra = "") => `id: mb_k${h}\nname: ${h}\nkind: human\nrole: member\n${extra}`;
  const agent = (h: string, extra = "") => `id: mb_k${h}\nname: ${h}\nkind: agent\nrole: member\n${extra}`;
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/bea.yaml": human("bea"),
    "people/members/cal.yaml": human("cal", "manager: bea\n"),
    "people/members/calbot.yaml": agent("calbot", "manager: cal\n"),
    "people/members/dan.yaml": human("dan"),
    "people/members/eve.yaml": human("eve"),
    "people/members/evebot.yaml": agent("evebot", "manager: eve\n"),
    "people/members/bot2.yaml": agent("bot2"),
    "people/members/lbot.yaml": agent("lbot", "steward: ada\n"),
    "people/members/fay.yaml": human("fay"),
    "people/members/gus.yaml": human("gus"),
    "people/members/ivy.yaml": human("ivy"),
    "people/members/hal.yaml": "id: mb_khal\nname: Hal\nkind: human\nrole: admin\n",
    "people/members/opsbot.yaml": "id: mb_kopsbot\nname: Ops bot\nkind: agent\nrole: admin\nsteward: ada\n",
    "channels/build/channel.yaml": "schema: 1\nid: ch_kbuild\ntitle: Build\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\naccess:\n  grants:\n"
      + "    read: [role:member, kind:agent]\n    post: [member:bea, member:cal, member:calbot, member:claude, member:bot2, member:eve, member:evebot, member:lbot, member:opsbot, member:fay, member:gus, member:ivy, member:hal]\n",
    // Worked by bot2, whose question goes to the thread's project lead.
    "channels/kwork/channel.yaml": "schema: 1\nid: ch_kwork\ntitle: Work\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n  exits:\n"
      + "    question:\n      kind: wait\n      description: ask the lead\n      ask: { pattern: question, to: lead, options: optional, default: hold }\naccess:\n  grants:\n    work: [member:bot2]\n",
    "ops/installation.yaml": `${env.snap.files["ops/installation.yaml"]!.trimEnd()}\nleads: build\n`,
    // Only Ada reads projects/hidden-*; only Ada edits projects/locked-*.
    "taxonomy/tags.yaml": `${env.snap.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/hidden-one/": { grants: { read: [member:ada] } }\n`
      + `  "workspace:projects/hidden-kind/": { grants: { read: [member:ada] } }\n  "workspace:projects/hidden-kind-inst/": { grants: { read: [member:ada] } }\n  "workspace:projects/locked-one/": { grants: { edit: [member:ada] } }\n`,
  }, "kinds test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
  const as = (h: string): Actor => ({ memberId: id(h), sessionKind: "cli" });
  [bea, cal, dan, eve, hal] = ["bea", "cal", "dan", "eve", "hal"].map(as) as [Actor, Actor, Actor, Actor, Actor];
  for (const m of ["claude", "lbot", "calbot", "opsbot", "bot2"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})
                  on conflict (id) do update set adverts = excluded.adverts`;
  }
  // One kind declares its lead channel; the other takes the installation's leads: channel; a third has a lead of its own.
  await content.createProject(env.ctx, ada, { slug: "implementer", title: "Implementer", goal: "Turn requests into merged work.", lead: "claude", lead_channel: "build" });
  await content.editProject(env.ctx, ada, "implementer", { set: { lead_prompt: "Post each request into the best entry channel." } });
  await content.editProject(env.ctx, ada, "implementer", { set: {}, kind: true });
  await content.createProject(env.ctx, ada, { slug: "plain-kind", title: "Plain kind", goal: "Leads from leads:.", lead: "claude" });
  await content.editProject(env.ctx, ada, "plain-kind", { set: {}, kind: true });
  // An admin agent that leads a project of its own, so it has a lead session.
  await content.createProject(env.ctx, ada, { slug: "ops-led", title: "Ops", goal: "Ops.", lead: "opsbot", lead_channel: "build" });
  await content.createProject(env.ctx, ada, { slug: "lead-kind", title: "Lead kind", goal: "Its own lead.", lead: "lbot", lead_channel: "build" });
  await content.editProject(env.ctx, ada, "lead-kind", { set: {}, kind: true });
});
afterAll(() => env.close());

describe("kinds", () => {
  test("a kind is a project the server marks as one, and says who may start an instance", async () => {
    const k = await content.getProject(env.ctx, ada, "implementer");
    expect(k).toMatchObject({ kind: true, kind_of: null, owner: "ada" });
    expect((await content.getProject(env.ctx, bea, "implementer")).can.instance).toBe(true);
    expect((await content.getProject(env.ctx, dan, "implementer")).can.instance).toBe(false);
    // Not in its file.
    expect(parseYaml(await read("implementer")).kind).toBeUndefined();
  });

  test("anyone who talks to the kind's lead starts an instance with it, owning it", async () => {
    // Bea may not make @claude a lead herself: it is not below her.
    expect(await reason(content.createProject(env.ctx, bea, { goal: "Fix the login page.", lead: "claude", lead_channel: "build" }))).toBe("lead_not_managed");
    const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Fix the login page.\nDone when it is merged." });
    expect(p).toMatchObject({ parent: "implementer", kind_of: "implementer", lead: "claude", lead_channel: { path: "build" }, owner: "bea" });
    expect(p.lead_thread).toBeTruthy();
    expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId, kind_of: "implementer", kind: false });
    const yaml = parseYaml(await read(p.slug));
    expect(yaml).toMatchObject({ parent: "implementer", lead: "claude", lead_channel: "build", lead_prompt: "Post each request into the best entry channel.\n" });
    expect(yaml.owner).toBeUndefined();
    expect(yaml.kind).toBeUndefined();
  });

  test("two instances from the same request text get their own projects", async () => {
    const a = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Add dark mode." });
    const b = await content.createProject(env.ctx, eve, { kind: "implementer", goal: "Add dark mode." });
    expect(a.slug).not.toBe(b.slug);
    expect(a.lead_thread).not.toBe(b.lead_thread);
    expect([a.owner, b.owner]).toEqual(["bea", "eve"]);
  });

  test("one who may not post in the lead channel cannot start one, from either kind", async () => {
    expect(await reason(content.createProject(env.ctx, dan, { kind: "implementer", goal: "Something." }))).toBe("lead_channel_no_post");
    expect(await reason(content.createProject(env.ctx, dan, { kind: "plain-kind", goal: "Something." }))).toBe("kind_no_post");
  });

  test("an instance takes everything from its kind: a lead, channel, template, parent or owner given is refused", async () => {
    for (const extra of [{ lead: "ada" }, { lead_channel: "build" }, { template: "default" }, { parent: "implementer" }, { owner: "bea" }]) {
      expect((await fails(content.createProject(env.ctx, bea, { kind: "implementer", goal: "x", ...extra }))).code).toBe("kind_sets_lead");
    }
    expect((await fails(content.createProject(env.ctx, bea, { kind: "no-such", goal: "x" }))).code).toBe("not_found");
    await content.createProject(env.ctx, ada, { slug: "not-kind", goal: "A plain project.", lead: "claude", lead_channel: "build" });
    expect((await fails(content.createProject(env.ctx, bea, { kind: "not-kind", goal: "x" }))).code).toBe("not_a_kind");
  });

  test("an instance never changes what it took from its kind, whoever writes it, through every write path", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Swap test." });
    const kept = await row(p.slug);
    for (const [way, write] of Object.entries(ways)) {
      for (const who of [bea, ada, eve]) {
        for (const e of [{ lead: "bot2" }, { lead_channel: null }, { lead_prompt: null }, { lead_model: "opus" }, { lead_effort: "high" }, { feed_every: "1h" }, { lead_template: "other" }, { parent: null }, { lead: null }] as Edit[]) {
          const r = await reason(write(who, p.slug, e));
          // Written back changed after a delete, by someone who does not hold it: refused before (O2-5).
          // Dropping its kind from its parents has its own refusal (ADR 0025): it keeps its kind among them.
          const ok = r === ("parent" in e ? "kind_parent" : "kind_field") || (way === "recreate" && who === eve && r === "project_exists");
          expect({ way, e, r, ok }).toEqual({ way, e, r, ok: true });
        }
      }
      expect(await row(p.slug)).toMatchObject({ ...kept, retired: false });
    }
    // A title or goal edit is accepted.
    expect((await content.editProject(env.ctx, eve, p.slug, { set: { title: "Swap test, clearer", goal: "Clearer." } })).title).toBe("Swap test, clearer");
  });

  test("making a project a kind is checked as assigning its lead, by who holds it", async () => {
    await content.createProject(env.ctx, ada, { slug: "solo", goal: "A standing project.", lead: "claude", lead_channel: "build" });
    expect((await fails(content.editProject(env.ctx, bea, "solo", { set: {}, kind: true }))).code).toBe("owner_not_yours");
    await content.transferProject(env.ctx, ada, "solo", { to: "bea" });
    // Bea holds it now, but @claude is not below her: making it a kind opens its lead to every lead-channel poster.
    expect(await reason(content.editProject(env.ctx, bea, "solo", { set: {}, kind: true }))).toBe("lead_not_managed");
    await content.editProject(env.ctx, ada, "solo", { set: {}, kind: true });
    expect(await row("solo")).toMatchObject({ kind: true });
    // Eve neither holds it nor makes it stop being one.
    expect((await fails(content.editProject(env.ctx, eve, "solo", { set: {}, kind: false }))).code).toBe("owner_not_yours");
    // kind goes alone, and is no file field.
    expect((await fails(content.editProject(env.ctx, ada, "solo", { set: { title: "x" }, kind: false }))).code).toBe("kind_alone");
    expect(await reason(content.writeDoc(env.ctx, ada, { path: P("solo"), text: `${await read("solo")}kind: true\n`, base_rev: "HEAD" }))).toBe("kind_in_file");
    // A write that drops a kind's lead is refused.
    expect(await reason(content.editProject(env.ctx, ada, "solo", { set: { lead: null } }))).toBe("kind_needs_lead");
  });

  test("--kind is refused on an instance, a concluded or a retired project, and without a lead", async () => {
    const inst = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Not a kind." });
    expect((await fails(content.editProject(env.ctx, ada, inst.slug, { set: {}, kind: true }))).code).toBe("kind_instance");
    await content.createProject(env.ctx, ada, { slug: "kind-concluded", goal: "Done.", lead: "claude", lead_channel: "build" });
    await content.concludeProject(env.ctx, ada, "kind-concluded", {});
    expect((await fails(content.editProject(env.ctx, ada, "kind-concluded", { set: {}, kind: true }))).code).toBe("project_concluded");
    await content.createProject(env.ctx, ada, { slug: "kind-retired", goal: "Gone.", lead: "claude", lead_channel: "build" });
    await content.deleteDoc(env.ctx, ada, P("kind-retired"));
    expect((await fails(content.editProject(env.ctx, ada, "kind-retired", { set: {}, kind: true }))).code).toBe("project_retired");
    await content.createProject(env.ctx, ada, { slug: "kind-leadless", goal: "No lead." });
    expect(await reason(content.editProject(env.ctx, ada, "kind-leadless", { set: {}, kind: true }))).toBe("kind_needs_lead");
  });

  test("a raw file naming a kind as parent is a plain project, with the full lead check", async () => {
    const text = `title: Raw\ngoal: Raw.\nparent: implementer\nlead: claude\nlead_channel: build\nlead_prompt: |\n  Post each request into the best entry channel.\n`;
    expect(await reason(content.writeDoc(env.ctx, eve, { path: P("raw-instance"), text }))).toBe("lead_not_managed");
    expect(await env.sql`select 1 from projects where slug = 'raw-instance'`).toHaveLength(0);
    await content.writeDoc(env.ctx, ada, { path: P("raw-instance"), text });
    expect(await row("raw-instance")).toMatchObject({ kind_of: null, owner_id: ada.memberId });
    expect((await content.getProject(env.ctx, ada, "implementer")).instances.map((i) => i.slug)).not.toContain("raw-instance");
  });

  test("an existing project that names a kind as its new parent is checked as taking that kind's lead", async () => {
    await content.createProject(env.ctx, bea, { slug: "bea-joins", goal: "Bea's own.", lead: "bea" });
    expect(await reason(content.editProject(env.ctx, bea, "bea-joins", { set: { parent: "implementer", lead: "claude", lead_channel: "build" } }))).toBe("lead_not_managed");
    // Even keeping a lead it already has: naming the kind is the change that is checked. Eve's person lead stays hers.
    await content.transferProject(env.ctx, ada, "bea-joins", { to: "eve" });
    await content.editProject(env.ctx, ada, "bea-joins", { set: { lead: "evebot" } });
    expect(await reason(content.editProject(env.ctx, bea, "bea-joins", { set: { parent: "implementer" } }))).toBe("lead_not_managed");
    expect(await row("bea-joins")).toMatchObject({ parent_slugs: [], kind_of: null });
  });

  test("a read-restricted kind starts no instance readable more widely, by any create path", async () => {
    // The review's probe (its hidden-one, which a later test uses): only Ada reads projects/hidden-kind/; its settings would land in a file every member reads.
    await content.createProject(env.ctx, ada, { slug: "hidden-kind", title: "Hidden", goal: "Hidden.", lead: "claude", lead_channel: "build" });
    await content.editProject(env.ctx, ada, "hidden-kind", { set: { lead_prompt: "SECRET-PROMPT" } });
    await content.editProject(env.ctx, ada, "hidden-kind", { set: {}, kind: true });
    // Not offered: the kind's page and the "Start from" list say what the verb does.
    expect(await content.getProject(env.ctx, ada, "hidden-kind")).toMatchObject({ can: { instance: false }, kind_restricted: true });
    expect((await content.listProjects(env.ctx, ada)).find((p) => p.slug === "hidden-kind")?.can_instance).toBe(false);
    // project-new --kind and POST /v1/projects {kind}, with a generated or an explicit slug.
    expect((await fails(content.createProject(env.ctx, ada, { kind: "hidden-kind", goal: "Do a thing." }))).code).toBe("kind_restricted");
    const refused = await fails(content.createProject(env.ctx, ada, { kind: "hidden-kind", slug: "do-a-thing", goal: "Do a thing." }));
    expect(refused.code).toBe("kind_restricted");
    // Its remedy is one that works: a short name its path rules reach, or a wider kind.
    expect(refused.extra["ui"]).toContain("mue project-new <slug> --kind hidden-kind --goal @request.md");
    // A raw create naming the kind as parent with its lead and prompt, and an existing project taking it as its parent.
    const raw = `title: Raw\ngoal: Raw.\nparent: hidden-kind\nlead: claude\nlead_channel: build\nlead_prompt: |\n  SECRET-PROMPT\n`;
    expect((await fails(content.writeDoc(env.ctx, ada, { path: P("raw-hidden"), text: raw }))).code).toBe("kind_restricted");
    await content.createProject(env.ctx, ada, { slug: "ada-plain", goal: "Ada's own.", lead: "claude", lead_channel: "build" });
    expect((await fails(content.editProject(env.ctx, ada, "ada-plain", { set: { parent: "hidden-kind" } }))).code).toBe("kind_restricted");
    // Nothing Bea may read carries the prompt or the kind's slug.
    for (const slug of ["do-a-thing", "raw-hidden"]) {
      expect(await (await repo()).read(P(slug))).toBeNull();
      expect(await env.sql`select 1 from projects where slug = ${slug}`).toHaveLength(0);
    }
    expect(await row("ada-plain")).toMatchObject({ parent_slugs: [] });
    // Where its path rules reach (no member reads it who may not read the kind), it starts one as before.
    const inst = await content.createProject(env.ctx, ada, { kind: "hidden-kind", slug: "hidden-kind-inst", goal: "Kept close." });
    expect(inst).toMatchObject({ kind_of: "hidden-kind", parent: "hidden-kind" });
    expect(await row("hidden-kind-inst")).toMatchObject({ kind_of: "hidden-kind" });
    expect(await reason(content.getProject(env.ctx, bea, "hidden-kind-inst"))).toBe("not_found");
    // A kind with no read narrowing is offered and starts instances as before.
    expect((await content.listProjects(env.ctx, bea)).find((p) => p.slug === "implementer")?.can_instance).toBe(true);
    expect(await content.getProject(env.ctx, bea, "implementer")).toMatchObject({ can: { instance: true }, kind_restricted: false });
  });

  test("can.kind offers to stop being a kind exactly when the verb accepts it", async () => {
    await content.createProject(env.ctx, ada, { slug: "parity-kind", goal: "Parity.", lead: "claude", lead_channel: "build" });
    await content.editProject(env.ctx, ada, "parity-kind", { set: {}, kind: true });
    /** `can.kind` on the kind, and whether `--no-kind` is accepted (made a kind again after). */
    const both = async () => {
      const offered = (await content.getProject(env.ctx, ada, "parity-kind")).can.kind;
      const accepted = await content.editProject(env.ctx, ada, "parity-kind", { set: {}, kind: false }).then(() => true, () => false);
      if (accepted) await content.editProject(env.ctx, ada, "parity-kind", { set: {}, kind: true });
      return { offered, accepted };
    };
    expect(await both()).toEqual({ offered: true, accepted: true });
    const p = await content.createProject(env.ctx, bea, { kind: "parity-kind", goal: "One of them." });
    expect(await both()).toEqual({ offered: false, accepted: false });
    // A concluded instance still counts, as it does for the verb.
    await content.concludeProject(env.ctx, bea, p.slug, {});
    expect(await both()).toEqual({ offered: false, accepted: false });
  });
});

describe("kind_unvouched", () => {
  test("no instance starts while the kind's file was last saved by someone its lead does not take direction from", async () => {
    await content.createProject(env.ctx, ada, { slug: "vouch-kind", goal: "Vouched.", lead: "claude", lead_channel: "build" });
    await content.editProject(env.ctx, ada, "vouch-kind", { set: {}, kind: true });
    const before = await content.createProject(env.ctx, bea, { kind: "vouch-kind", goal: "Started before." });
    // Bea may post in its lead channel when she saves the kind, then is suspended: her save vouches for nothing now.
    await content.editProject(env.ctx, bea, "vouch-kind", { set: { title: "Vouched kind" } });
    await env.sql`update members set disabled_at = now() where id = ${bea.memberId}`;
    try {
      expect(await reason(content.createProject(env.ctx, ada, { kind: "vouch-kind", goal: "Blocked." }))).toBe("kind_unvouched");
      // An instance started before keeps running.
      expect((await content.getProject(env.ctx, ada, before.slug)).lead_problem?.code).not.toBe("retired");
      expect(await row(before.slug)).toMatchObject({ paused: false });
      // A trusted save vouches again.
      await content.editProject(env.ctx, ada, "vouch-kind", { set: { title: "Vouched kind again" } });
      expect((await content.createProject(env.ctx, ada, { kind: "vouch-kind", goal: "Allowed." })).kind_of).toBe("vouch-kind");
    } finally {
      await env.sql`update members set disabled_at = null where id = ${bea.memberId}`;
    }
  });
});

describe("conclude", () => {
  test("a concluded instance is kept: its lead thread stays, it leaves the active list, its kind lists it", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Ship the export button." });
    const done = await content.concludeProject(env.ctx, bea, p.slug, { summary: "Merged in #12." });
    expect(done).toMatchObject({ paused: true, retired: false, lead_thread: p.lead_thread, lead_problem: { code: "concluded" } });
    expect(done.concluded_at).toBeTruthy();
    const [last] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${p.lead_thread!} and kind = 'post' order by created_at desc limit 1`;
    expect(last?.body).toBe("**Concluded.** Merged in #12.");
    expect((await content.listProjects(env.ctx, bea)).map((x) => x.slug)).not.toContain(p.slug);
    const kind = await content.getProject(env.ctx, bea, "implementer");
    expect(kind.instances.find((i) => i.slug === p.slug)).toMatchObject({ owner: "bea", concluded_at: expect.anything() });
    // Open instances come first.
    expect(kind.instances.at(-1)?.concluded_at).toBeTruthy();
    expect(kind.instances[0]?.concluded_at).toBeNull();
    expect(kind.instance_counts.concluded).toBeGreaterThan(0);
    expect((await fails(content.concludeProject(env.ctx, bea, p.slug, {}))).code).toBe("already_concluded");
  });

  test("a concluded project's lead wakes no more; reopen brings it back; concluded: is never a file field", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Reopen me." });
    await content.concludeProject(env.ctx, bea, p.slug, {});
    expect(await row(p.slug)).toMatchObject({ paused: true });
    for (const who of [bea, ada, eve]) {
      expect(await reason(content.writeDoc(env.ctx, who, { path: P(p.slug), text: `${await read(p.slug)}concluded: false\n`, base_rev: "HEAD" }))).toBe("concluded_in_file");
    }
    expect((await fails(content.reopenProject(env.ctx, eve, p.slug))).code).toBe("forbidden");
    const back = await content.reopenProject(env.ctx, bea, p.slug);
    expect(back).toMatchObject({ concluded_at: null, paused: false });
    expect((await fails(content.reopenProject(env.ctx, bea, p.slug))).code).toBe("not_concluded");
  });

  test("a concluded instance whose file is deleted is no instance: its kind neither lists it nor is held by it", async () => {
    await content.createProject(env.ctx, ada, { slug: "gone-kind", goal: "Its instance goes.", lead: "claude", lead_channel: "build" });
    await content.editProject(env.ctx, ada, "gone-kind", { set: {}, kind: true });
    const p = await content.createProject(env.ctx, bea, { kind: "gone-kind", goal: "Deleted after." });
    await content.concludeProject(env.ctx, bea, p.slug, {});
    await content.deleteDoc(env.ctx, ada, P(p.slug));
    const kind = await content.getProject(env.ctx, ada, "gone-kind");
    expect(kind.instances.map((i) => i.slug)).not.toContain(p.slug);
    expect(kind.instance_counts).toEqual({ open: 0, concluded: 0 });
    await content.editProject(env.ctx, ada, "gone-kind", { set: {}, kind: false });
    expect((await content.getProject(env.ctx, ada, "gone-kind")).kind).toBe(false);
  });

  test("a concluded kind starts no instances, and offers none (QA-2)", async () => {
    await content.createProject(env.ctx, ada, { slug: "old-kind", goal: "Old.", lead: "claude", lead_channel: "build" });
    await content.editProject(env.ctx, ada, "old-kind", { set: {}, kind: true });
    await content.concludeProject(env.ctx, ada, "old-kind", {});
    expect((await fails(content.createProject(env.ctx, bea, { kind: "old-kind", goal: "x" }))).code).toBe("not_a_kind");
    expect((await content.getProject(env.ctx, bea, "old-kind")).can.instance).toBe(false);
  });

  test("an instance of a concluded kind stays concluded", async () => {
    await content.createProject(env.ctx, ada, { slug: "short-kind", goal: "Short-lived.", lead: "claude", lead_channel: "build" });
    await content.editProject(env.ctx, ada, "short-kind", { set: {}, kind: true });
    const p = await content.createProject(env.ctx, bea, { kind: "short-kind", goal: "One of them." });
    const open = await content.createProject(env.ctx, bea, { kind: "short-kind", goal: "Another, open." });
    await content.concludeProject(env.ctx, bea, p.slug, {});
    // A kind with instances can be concluded: it blocks new ones, and its instances keep their own state.
    await content.concludeProject(env.ctx, ada, "short-kind", {});
    expect(await row(open.slug)).toMatchObject({ concluded_at: null });
    expect((await fails(content.reopenProject(env.ctx, bea, p.slug))).code).toBe("kind_concluded");
    expect((await content.getProject(env.ctx, bea, p.slug)).can.reopen).toBe(false);
  });

  test("a kind with instances stays a kind, file and all: it is retired by concluding it", async () => {
    await content.createProject(env.ctx, ada, { slug: "kept-kind", goal: "Kept.", lead: "claude", lead_channel: "build" });
    await content.editProject(env.ctx, ada, "kept-kind", { set: {}, kind: true });
    await content.createProject(env.ctx, bea, { kind: "kept-kind", goal: "One of them." });
    expect(await reason(content.editProject(env.ctx, ada, "kept-kind", { set: {}, kind: false }))).toBe("kind_has_instances");
    expect(await reason(content.deleteDoc(env.ctx, ada, P("kept-kind")))).toBe("kind_has_instances");
    await content.concludeProject(env.ctx, ada, "kept-kind", {});
    const refused = await fails(content.editProject(env.ctx, ada, "kept-kind", { set: {}, kind: false }));
    expect(refused.extra["reason"]).toBe("kind_has_instances");
    expect(refused.message).toContain("it is concluded");
  });

  test("a concluded project takes no new tags, and says it is concluded, not retired (QA-1); untagging works", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Concluded tag." });
    const th = await w.postRoot(env.ctx, bea, "build", { title: "Tagged", body: "x", projects: [p.slug] });
    await content.concludeProject(env.ctx, bea, p.slug, {});
    const refused = await fails(w.postRoot(env.ctx, bea, "build", { title: "More", body: "x", projects: [p.slug] }));
    expect({ code: refused.code, message: refused.message }).toEqual({ code: "project_concluded", message: `project ${p.slug} is concluded: it can be removed, not added` });
    const other = await w.postRoot(env.ctx, bea, "build", { title: "Other", body: "x" });
    expect((await fails(tagThread(env.ctx, bea, other.id, p.slug))).message).toBe(`project ${p.slug} is concluded: it can be removed, not added`);
    // Its threads stay readable, and show why it takes no tags.
    expect((await content.getProject(env.ctx, bea, p.slug)).threads.map((t) => t.id)).toContain(th.id);
    const { threadProjects } = await import("../src/server/tags.ts");
    expect(await threadProjects(env.sql, env.snap, bea, th.id)).toEqual([{ slug: p.slug, title: expect.any(String), paused: true, concluded: true, retired: false }]);
    await tagThread(env.ctx, bea, th.id, p.slug, true);
    expect(await threadProjects(env.sql, env.snap, bea, th.id)).toEqual([]);
    // A retired one says retired.
    const r = await content.createProject(env.ctx, bea, { slug: "retired-tag", goal: "Retired." });
    await content.deleteDoc(env.ctx, bea, P(r.slug));
    expect((await fails(tagThread(env.ctx, bea, other.id, r.slug))).message).toContain("is retired");
  });

  test("conclude and reopen work on a retired project, which stays paused", async () => {
    await content.createProject(env.ctx, bea, { slug: "retired-reopen", goal: "Retired, then concluded." });
    await content.deleteDoc(env.ctx, bea, P("retired-reopen"));
    expect((await content.concludeProject(env.ctx, bea, "retired-reopen", { summary: "No lead thread: kept on the event." })).concluded_at).toBeTruthy();
    const [ev] = await env.sql<{ payload: { summary?: string } }[]>`select payload from events where kind = 'project.concluded' order by id desc limit 1`;
    expect(ev?.payload.summary).toBe("No lead thread: kept on the event.");
    expect(await content.reopenProject(env.ctx, bea, "retired-reopen")).toMatchObject({ concluded_at: null, paused: true, retired: true });
  });
});

describe("who may conclude (I-4)", () => {
  test("the owner, an admin, or an instance's own lead from a real wake of it, with a summary that ends its wake", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "lead-kind", goal: "Lead concludes." });
    const lead = await leadIn("lbot", p.slug);
    expect(lead.leadWake).toBeTruthy();
    expect((await content.getProject(env.ctx, lead, p.slug)).can.conclude).toBe(true);
    const done = await content.concludeProject(env.ctx, lead, p.slug, { summary: "Shipped in #7." });
    expect(done.concluded_at).toBeTruthy();
    const [last] = await env.sql<{ body: string; author_id: string; claim_id: string | null }[]>`select body, author_id, claim_id from messages where thread_id = ${p.lead_thread!} and kind = 'post' order by created_at desc limit 1`;
    expect(last).toMatchObject({ body: "**Concluded.** Shipped in #7.", author_id: id("lbot"), claim_id: lead.leadWake });
    const [c] = await env.sql<{ status: string; end_reason: string }[]>`select status, end_reason from claims where id = ${lead.leadWake!}`;
    expect(c).toMatchObject({ status: "ended", end_reason: "lead_revoked" });
    // The lead thread stays, with everything in it.
    expect((await w.getThread(env.sql, p.lead_thread!)).lead_of).toBe(p.slug);
    // An admin concludes someone else's instance.
    const q = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Admin concludes." });
    expect((await content.concludeProject(env.ctx, ada, q.slug, { summary: "Done for now." })).concluded_at).toBeTruthy();
  });

  test("not another member, a worker claim, nor a lead session that is not this instance's own lead in a wake of it", async () => {
    const mine = await content.createProject(env.ctx, bea, { kind: "lead-kind", goal: "Bea's, rights." });
    const eves = await content.createProject(env.ctx, eve, { kind: "lead-kind", goal: "Eve's, rights." });
    // The one lead all instances of a kind share, woken on Eve's instance, does not conclude Bea's (O2-2).
    const onEves = await leadIn("lbot", eves.slug);
    expect((await content.getProject(env.ctx, onEves, mine.slug)).can.conclude).toBe(false);
    expect((await fails(content.concludeProject(env.ctx, onEves, mine.slug, {}))).code).toBe("forbidden");
    // Nor does a lead session with no admitted wake, nor a worker claim, nor Dan, Eve or Cal.
    const { actor: bare } = await authenticate(env.ctx, (await agentSession(env.ctx, id("lbot")))!);
    expect((await fails(content.concludeProject(env.ctx, bare, mine.slug, {}))).code).toBe("forbidden");
    const claim: Actor = { memberId: id("lbot"), sessionKind: "claim", claimId: "cl_x" };
    expect((await fails(content.concludeProject(env.ctx, claim, mine.slug, {}))).code).toBe("forbidden");
    for (const who of [dan, eve, cal]) {
      expect((await content.getProject(env.ctx, who, mine.slug)).can.conclude).toBe(false);
      expect((await fails(content.concludeProject(env.ctx, who, mine.slug, {}))).code).toBe("forbidden");
    }
    // An admin agent's lead session is no admin here.
    const { actor: adminLead } = await authenticate(env.ctx, (await agentSession(env.ctx, id("opsbot")))!);
    expect((await fails(content.concludeProject(env.ctx, adminLead, mine.slug, {}))).code).toBe("forbidden");
    expect(await row(mine.slug)).toMatchObject({ concluded_at: null, owner_id: bea.memberId });
  });

  test("a plain project's lead never concludes it: Cal names calbot the lead of Bea's project, and calbot is refused (O-5)", async () => {
    await content.createProject(env.ctx, bea, { slug: "bea-plain-lead", goal: "Bea's plain." });
    // Cal reports to Bea, so a lead he chooses may carry her project.
    await content.editProject(env.ctx, cal, "bea-plain-lead", { set: { lead: "calbot", lead_channel: "build" } });
    const lead = await leadIn("calbot", "bea-plain-lead");
    expect((await fails(content.concludeProject(env.ctx, lead, "bea-plain-lead", {}))).code).toBe("forbidden");
    expect(await row("bea-plain-lead")).toMatchObject({ concluded_at: null });
  });

  test("an agent that owns a plain project does not conclude it from another instance's wake", async () => {
    await content.createProject(env.ctx, ada, { slug: "lbot-owns", goal: "lbot's own.", owner: "lbot" });
    const inst = await content.createProject(env.ctx, bea, { kind: "lead-kind", goal: "lbot leads this one." });
    const lead = await leadIn("lbot", inst.slug);
    expect((await fails(content.concludeProject(env.ctx, lead, "lbot-owns", {}))).code).toBe("forbidden");
    expect(await row("lbot-owns")).toMatchObject({ concluded_at: null });
  });

  test("an owner who reads the project but may not post where its lead talks concludes it only without a summary", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Dan's now." });
    await content.transferProject(env.ctx, ada, p.slug, { to: "dan" });
    expect((await fails(content.concludeProject(env.ctx, dan, p.slug, { summary: "Done." }))).code).toBe("summary_not_allowed");
    expect(await row(p.slug)).toMatchObject({ concluded_at: null });
    expect((await content.concludeProject(env.ctx, dan, p.slug, {})).concluded_at).toBeTruthy();
  });

  test("a concluded instance stays concluded through a delete and recreate, or a delete and restore, by anyone", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Stays concluded." });
    await content.concludeProject(env.ctx, bea, p.slug, {});
    const text = await read(p.slug);
    for (const who of [bea, ada, eve]) {
      await content.deleteDoc(env.ctx, who, P(p.slug));
      await content.writeDoc(env.ctx, who, { path: P(p.slug), text, base_rev: "HEAD" });
      expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId, retired: false, paused: true, concluded_at: expect.anything() });
      await content.deleteDoc(env.ctx, who, P(p.slug));
      const [, last] = await (await repo()).log(P(p.slug), 2);
      await content.restoreDoc(env.ctx, who, { path: P(p.slug), rev: `r${last!.rev}` });
      expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId, retired: false, paused: true, concluded_at: expect.anything() });
    }
  });
});

describe("the owner is server-held (I-1, I-3)", () => {
  const targets = ["implementer", "plain-kind", "plain"] as const;
  const make = async (target: (typeof targets)[number], label: string) => target === "plain"
    ? content.createProject(env.ctx, bea, { title: `Bea's ${label}`, goal: "Bea's own.", lead: "bea", lead_channel: "build" })
    : content.createProject(env.ctx, bea, { kind: target, goal: `Bea's, ${label}.` });
  /** After any write: nobody but Bea owns it, and the chain (Eve's own lead, the kind's lead, conclude) ends refused. */
  const endState = async (slug: string, target: string, by: Actor) => {
    expect(await row(slug)).toMatchObject({ owner_id: bea.memberId, concluded_at: null });
    if (target !== "plain") expect((await row(slug)).lead_id).toBe(id("claude"));
    for (const e of [{ lead: target === "plain" ? "evebot" : "eve" }]) expect(await reason(ways["editProject"]!(by, slug, e))).not.toBe("ok");
    expect((await fails(content.concludeProject(env.ctx, by, slug, {}))).code).toBe("forbidden");
    expect((await fails(content.transferProject(env.ctx, by, slug, { to: by === eve ? "eve" : "cal" }))).code).toBe("owner_not_yours");
    expect(await row(slug)).toMatchObject({ owner_id: bea.memberId, concluded_at: null });
  };

  for (const target of targets) {
    for (const [way, write] of Object.entries(ways)) {
      test(`Eve and Cal never move Bea's ownership through ${way} (${target})`, async () => {
        const p = await make(target, `owned ${way}`);
        for (const by of [eve, cal]) {
          const self = by === eve ? "eve" : "cal";
          const bot = by === eve ? "evebot" : "calbot";
          for (const e of [{ owner: self }, { owner: null }, { owner: "bea" }, { lead: self, owner: self }, { lead: bot, owner: self }, { lead: "bea", owner: self },
            { lead: null }, { parent: null }, { lead: null, parent: null, owner: self }] as Edit[]) {
            await write(by, p.slug, e).catch(() => null);
            expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId });
          }
          await endState(p.slug, target, by);
        }
      });
    }
  }

  // Every spelling of an owner, and YAML's own tricks: refused as a file field, never stored (R4, R5 QA).
  const spellings = ["bea", "eve", "cal", `"@bea"`, `"@eve"`, `'cal'`, "Bea", "EVE", `" bea "`, `" eve "`, "[bea]", "[eve]", "{ bea: 1 }", "~", "7", "true", `""`, "'@ada'", "ada", "@eve",
    `"bea\\n"`, "|\n  eve", ">\n  bea", "&o eve", "!!str bea", `"\\u0062ea"`, "null", "[]", "{}"];
  for (const target of targets) {
    for (const way of ["editProject", "writeDoc", "writeBatch"] as const) {
      test(`every spelling of an owner is refused and stores nothing (${target}, ${way}): ${spellings.length} spellings`, async () => {
        const p = await make(target, `spelled ${way}`);
        for (const s of spellings) {
          const r = await reason(ways[way]!(eve, p.slug, { owner: s })).catch(() => "ok");
          expect({ s, r: ["owner_in_file", "plan_invalid"].includes(r) }).toEqual({ s, r: true });
          expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId });
        }
        await endState(p.slug, target, eve);
      });
    }
  }

  test("YAML tricks never name an owner: a flow map, a quoted key, an anchor, a block scalar", async () => {
    const p = await make("implementer", "tricks");
    const base = parseYaml(await read(p.slug)) as Record<string, string>;
    const tricks = [
      `{ title: T, goal: G, parent: implementer, lead: claude, lead_channel: build, lead_prompt: ${JSON.stringify(base["lead_prompt"])}, owner: eve }\n`,
      `${await read(p.slug)}"owner": eve\n`,
      `x: &o eve\n${await read(p.slug)}owner: *o\n`,
      `${await read(p.slug)}owner: |\n  eve\n`,
      `${await read(p.slug)}? owner\n: eve\n`,
    ];
    for (const text of tricks) {
      const r = await reason(content.writeDoc(env.ctx, eve, { path: P(p.slug), text, base_rev: "HEAD" }));
      expect({ text, r: ["owner_in_file", "plan_invalid"].includes(r) }).toEqual({ text, r: true });
    }
    expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId });
  });

  test("a legacy owner: line is inert: kept as it is, removed, or tolerated by a restore; never changed or added", async () => {
    const p = await make("plain", "legacy");
    await legacy(p.slug, `${await read(p.slug)}owner: bea\n`);
    // Kept unchanged with another change: accepted. Changed, by any spelling: refused. Removed: accepted.
    await content.writeDoc(env.ctx, eve, { path: P(p.slug), text: (await read(p.slug)).replace(/^title: .*$/m, "title: Kept line"), base_rev: "HEAD" });
    for (const s of [`"@bea"`, "eve", "Bea", "[bea]"]) {
      expect(await reason(content.writeDoc(env.ctx, eve, { path: P(p.slug), text: (await read(p.slug)).replace(/^owner: .*$/m, `owner: ${s}`), base_rev: "HEAD" }))).toBe("owner_in_file");
    }
    const withLine = (await (await repo()).log(P(p.slug), 1))[0]!.rev;
    await content.writeDoc(env.ctx, eve, { path: P(p.slug), text: (await read(p.slug)).replace(/^owner: .*\n/m, ""), base_rev: "HEAD" });
    // The edit form drops it whenever it rewrites the file.
    await legacy(p.slug, `${await read(p.slug)}owner: bea\n`);
    await content.editProject(env.ctx, eve, p.slug, { set: { goal: "Rewritten." } });
    expect(await read(p.slug)).not.toMatch(/^owner:/m);
    // A restore of a revision that carries it is tolerated; the owner does not move.
    await content.restoreDoc(env.ctx, eve, { path: P(p.slug), rev: `r${withLine}` });
    expect(await read(p.slug)).toMatch(/^owner: bea$/m);
    expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId });
    // A new project never carries one.
    expect(await reason(content.writeDoc(env.ctx, ada, { path: P("new-with-owner"), text: "title: New\nowner: ada\n" }))).toBe("owner_in_file");
  });

  test("after a transfer, a restart's sync leaves the owner, even with a legacy line naming the old one (T2)", async () => {
    const p = await make("plain", "restart");
    await legacy(p.slug, `${await read(p.slug)}owner: bea\n`);
    await content.transferProject(env.ctx, bea, p.slug, { to: "bea" });
    await content.transferProject(env.ctx, ada, p.slug, { to: "dan" });
    const r = await repo();
    await r.exclusive(() => r.recover!());
    expect(await row(p.slug)).toMatchObject({ owner_id: dan.memberId });
  });

  test("transfer: the owner, someone above them or an admin; never Eve, Cal, a claim, an untrusted or a lead session (T4)", async () => {
    const p = await make("implementer", "transfer");
    for (const by of [eve, cal, { ...bea, untrusted: true }, { ...bea, sessionKind: "claim" as const, claimId: "cl_x" }]) {
      expect((await fails(content.transferProject(env.ctx, by, p.slug, { to: "eve" })))?.status).toBeGreaterThanOrEqual(403);
    }
    for (const lead of ["claude", "opsbot"]) {
      const { actor } = await authenticate(env.ctx, (await agentSession(env.ctx, id(lead)))!);
      expect((await fails(content.transferProject(env.ctx, actor, p.slug, { to: lead }))).code).toBe("forbidden");
    }
    expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId });
    // Cal's own project: Cal, Bea above him, and an admin each hand it on.
    const c = await content.createProject(env.ctx, cal, { kind: "implementer", goal: "Cal's." });
    expect((await content.transferProject(env.ctx, cal, c.slug, { to: "bea" })).owner).toBe("bea");
    expect((await fails(content.transferProject(env.ctx, cal, c.slug, { to: "cal" }))).code).toBe("owner_not_yours");
    expect((await content.transferProject(env.ctx, bea, c.slug, { to: "bea" })).owner).toBe("bea");
    expect((await content.transferProject(env.ctx, hal, c.slug, { to: "cal" })).owner).toBe("cal");
    expect((await content.transferProject(env.ctx, bea, c.slug, { to: "bea" })).owner).toBe("bea");
    // A hidden project is not found; concluded and retired ones transfer.
    await content.createProject(env.ctx, ada, { slug: "hidden-one", goal: "Ada's eyes only." });
    expect((await fails(content.transferProject(env.ctx, bea, "hidden-one", { to: "bea" }))).code).toBe("not_found");
    expect((await fails(content.transferProject(env.ctx, ada, "hidden-one", { to: "bea" }))).code).toBe("owner_cannot_read");
    await content.concludeProject(env.ctx, bea, c.slug, {});
    expect((await content.transferProject(env.ctx, bea, c.slug, { to: "bea" })).owner).toBe("bea");
    await content.deleteDoc(env.ctx, bea, P(c.slug));
    expect((await content.transferProject(env.ctx, ada, c.slug, { to: "cal" })).owner).toBe("cal");
    expect(await row(c.slug)).toMatchObject({ owner_id: cal.memberId, retired: true });
  });

  test("a suspended member is no target: transfer, project-new --owner and lead-options alike", async () => {
    const p = await make("plain", "suspended");
    await env.sql`update members set disabled_at = now() where id = ${dan.memberId}`;
    try {
      expect((await fails(content.transferProject(env.ctx, ada, p.slug, { to: "dan" }))).code).toBe("owner_suspended");
      expect((await fails(content.createProject(env.ctx, ada, { goal: "For Dan.", owner: "dan" }))).code).toBe("owner_suspended");
      expect((await content.leadOptions(env.ctx, ada, { project: p.slug })).owners.map((o) => o.handle)).not.toContain("dan");
      expect((await content.leadOptions(env.ctx, ada, {})).owners.map((o) => o.handle)).not.toContain("dan");
    } finally {
      await env.sql`update members set disabled_at = null where id = ${dan.memberId}`;
    }
  });

  test("after a transfer, the lead thread's asks, transcripts and follow go to the new owner", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "lead-kind", goal: "Asks follow the owner." });
    const lead = await leadIn("lbot", p.slug);
    await env.sql`insert into session_summaries (claim_id, summary, transcript, sensitive) values (${lead.leadWake!}, 'ran', 'TRANSCRIPT', false)`;
    expect((await getTranscript(env.ctx, bea, lead.leadWake!)).transcript).toBe("TRANSCRIPT");
    await content.transferProject(env.ctx, ada, p.slug, { to: "eve" });
    const [l] = await env.sql<{ owner_id: string }[]>`select l.owner_id from lineages l join threads t on t.lineage_id = l.root_id where t.id = ${p.lead_thread!}`;
    expect(l?.owner_id).toBe(eve.memberId);
    expect((await getTranscript(env.ctx, bea, lead.leadWake!)).transcript).toBeNull();
    expect((await getTranscript(env.ctx, eve, lead.leadWake!)).transcript).toBe("TRANSCRIPT");
    expect(await env.sql`select 1 from follows where member_id = ${eve.memberId} and thread_id = ${p.lead_thread!}`).toHaveLength(1);
    // A `to: lead` ask opened on a thread tagged with it names the new owner.
    const th = await w.postRoot(env.ctx, eve, "kwork", { title: "Ask the lead", body: "x", projects: [p.slug] });
    const o = await w.offer(env.ctx, id("bot2"), th.id);
    const worker = (await authenticate(env.ctx, o!.claim_token!)).actor;
    await w.claim(env.ctx, worker, th.id);
    await w.exitThread(env.ctx, worker, th.id, { exit: "question", ask: { body: "Which way?" } });
    const [q] = await env.sql<{ to_id: string }[]>`select to_id from questions where thread_id = ${th.id}`;
    expect(q?.to_id).toBe(`lead:${p.slug}:${eve.memberId}`);
  });

  test("lead options: for a project, its stored owner and whom the viewer may transfer it to, in any state, read once", async () => {
    const p = await make("implementer", "options");
    expect(await content.leadOptions(env.ctx, eve, { project: p.slug })).toMatchObject({ owner: "bea", owners: [] });
    expect((await content.leadOptions(env.ctx, bea, { project: p.slug })).owners.map((o) => o.handle)).toEqual(["bea"]);
    expect((await content.leadOptions(env.ctx, ada, { project: p.slug })).owners.length).toBeGreaterThan(5);
    // q.owner is ignored for a project.
    expect((await content.leadOptions(env.ctx, eve, { project: p.slug, owner: "eve" })).owner).toBe("bea");
    // A concluded or retired project still answers with its owner.
    await content.concludeProject(env.ctx, bea, p.slug, {});
    expect((await content.leadOptions(env.ctx, bea, { project: p.slug })).owner).toBe("bea");
    await content.deleteDoc(env.ctx, bea, P(p.slug));
    expect((await content.leadOptions(env.ctx, bea, { project: p.slug })).owners.map((o) => o.handle)).toEqual(["bea"]);
  });

  test("lead options for an instance offer only its lead, every other member left out as kind_field, as the write decides", async () => {
    const p = await make("implementer", "instance options");
    for (const who of [bea, ada]) {
      const o = await content.leadOptions(env.ctx, who, { project: p.slug });
      expect(o.members.map((m) => m.handle)).toEqual(["claude"]);
      expect(new Set(o.excluded.map((m) => m.code))).toEqual(new Set(["kind_field"]));
      for (const m of o.excluded.slice(0, 4)) expect(await reason(content.editProject(env.ctx, who, p.slug, { set: { lead: m.handle } }))).toBe("kind_field");
    }
  });
});

describe("every project has an owner from its first commit (I-2)", () => {
  test("a raw create is its writer's; project-new is its creator's, or the --owner they may name", async () => {
    await content.writeDoc(env.ctx, eve, { path: P("eve-raw"), text: "title: Eve raw\ngoal: Mine.\n" });
    expect(await row("eve-raw")).toMatchObject({ owner_id: eve.memberId, kind_of: null, retired: false });
    expect((await content.createProject(env.ctx, cal, { goal: "Cal's goal." })).owner).toBe("cal");
    expect((await content.createProject(env.ctx, cal, { goal: "Bea's goal.", owner: "bea" })).owner).toBe("bea");
    expect((await fails(content.createProject(env.ctx, cal, { goal: "Eve's goal.", owner: "eve" }))).code).toBe("owner_not_above");
  });

  test("a write refused by its checks or its rights leaves no row", async () => {
    expect((await fails(content.writeDoc(env.ctx, eve, { path: P("locked-one"), text: "title: Locked\n" }))).code).toBe("forbidden");
    expect((await fails(content.writeBatch(env.ctx, eve, { files: { [P("locked-one")]: { text: "title: Locked\n", base: null } } }))).code).toBe("forbidden");
    expect(await reason(content.writeDoc(env.ctx, eve, { path: P("refused-one"), text: "title: Refused\nlead: claude\n" }))).toBe("lead_not_managed");
    expect(await env.sql`select 1 from projects where slug in ('locked-one', 'refused-one')`).toHaveLength(0);
  });

  test("the startup reconcile fills a null or removed owner, keeps a suspended one, and drops a crash's stub", async () => {
    const a = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Reconciled." });
    const b = await content.createProject(env.ctx, bea, { title: "Reconciled two", goal: "Two." });
    await env.sql`update projects set owner_id = null where slug = ${a.slug}`;
    await env.sql`update projects set owner_id = 'mb_nobody' where slug = ${b.slug}`;
    await env.sql`insert into projects (id, repo, slug, title, owner_id, retired) values ('pj_kstub', 'workspace', 'crash-stub', 'crash-stub', ${bea.memberId}, true)`;
    await env.sql`update members set disabled_at = now() where id = ${cal.memberId}`;
    const c = await content.createProject(env.ctx, ada, { title: "Cal's, suspended", goal: "Kept.", owner: "bea" });
    await env.sql`update projects set owner_id = ${cal.memberId} where slug = ${c.slug}`;
    try {
      await content.reconcileProjects(env.ctx);
      await content.reconcileProjects(env.ctx);
      expect(await row(a.slug)).toMatchObject({ owner_id: ada.memberId, kind_of: "implementer" });
      expect(await row(b.slug)).toMatchObject({ owner_id: ada.memberId });
      expect(await row(c.slug)).toMatchObject({ owner_id: cal.memberId });
      expect(await env.sql`select 1 from projects where slug = 'crash-stub'`).toHaveLength(0);
      const [l] = await env.sql<{ owner_id: string }[]>`select l.owner_id from lineages l join threads t on t.lineage_id = l.root_id where t.id = ${a.lead_thread!}`;
      expect(l?.owner_id).toBe(ada.memberId);
    } finally {
      await env.sql`update members set disabled_at = null where id = ${cal.memberId}`;
    }
  });

  test("a sync or label failure after an instance's commit: project_pending, then the owner and kind_of are intact; other writes go on", async () => {
    const r = await repo();
    await env.sql`create or replace function kfail_sync() returns trigger language plpgsql as $$ begin
      if new.slug = 'sync-fail' and new.head_sha is not null then raise exception 'sync failed'; end if; return new; end $$`;
    await env.sql`create trigger kfail_sync before insert or update on projects for each row execute function kfail_sync()`;
    try {
      expect((await fails(content.createProject(env.ctx, bea, { slug: "sync-fail", kind: "implementer", goal: "Fails to sync." }))).code).toBe("project_pending");
      expect(await row("sync-fail")).toMatchObject({ owner_id: bea.memberId, kind_of: "implementer", retired: true });
      // The next write catches up tolerantly: one broken project stops nobody else.
      expect((await content.createProject(env.ctx, bea, { slug: "after-fail", goal: "Goes on." })).owner).toBe("bea");
      await r.exclusive(() => r.recover!());
      // The reconcile keeps a stub whose commit landed.
      await content.reconcileProjects(env.ctx);
      expect(await env.sql`select 1 from projects where slug = 'sync-fail'`).toHaveLength(1);
    } finally {
      await env.sql`drop trigger kfail_sync on projects`;
    }
    await r.exclusive(() => r.recover!());
    expect(await row("sync-fail")).toMatchObject({ owner_id: bea.memberId, kind_of: "implementer", retired: false, lead_id: id("claude") });
    // Its slug is taken: a retry is no restore.
    expect((await fails(content.createProject(env.ctx, bea, { slug: "sync-fail", goal: "Again." }))).code).toBe("project_exists");

    await env.sql`create or replace function kfail_label() returns trigger language plpgsql as $$ begin raise exception 'label failed'; end $$`;
    await env.sql`create trigger kfail_label before insert on repo_revisions for each row execute function kfail_label()`;
    try {
      expect((await fails(content.createProject(env.ctx, bea, { slug: "label-fail", kind: "implementer", goal: "Fails to label." }))).code).toBe("project_pending");
    } finally {
      await env.sql`drop trigger kfail_label on repo_revisions`;
    }
    await r.exclusive(async () => {});
    expect(await row("label-fail")).toMatchObject({ owner_id: bea.memberId, kind_of: "implementer", retired: false });
  });

  test("a retired or concluded project's slug stays taken: Eve's project-new gets a new slug or project_exists, and the old row is untouched", async () => {
    await content.createProject(env.ctx, bea, { slug: "retire-me", title: "Retire me", goal: "Retired." });
    await content.deleteDoc(env.ctx, bea, P("retire-me"));
    const inst = await content.createProject(env.ctx, bea, { title: "Conclude me", kind: "implementer", goal: "Concluded." });
    await content.concludeProject(env.ctx, bea, inst.slug, {});
    await content.deleteDoc(env.ctx, bea, P(inst.slug));
    for (const [slug, title] of [["retire-me", "Retire me"], [inst.slug, "Conclude me"]] as const) {
      const before = await row(slug);
      expect((await content.createProject(env.ctx, eve, { title, goal: "Eve's now?" })).slug).not.toBe(slug);
      expect((await fails(content.createProject(env.ctx, eve, { slug, title, goal: "Eve's now?" }))).code).toBe("project_exists");
      expect(await row(slug)).toEqual(before);
    }
  });

  test("a retired project written back changed only by who holds it; restored as it was by anyone (O2-5, N-2)", async () => {
    await content.createProject(env.ctx, bea, { slug: "bea-leadless", title: "Leadless", goal: "Bea's leadless." });
    const text = await read("bea-leadless");
    await content.deleteDoc(env.ctx, eve, P("bea-leadless"));
    for (const changed of [apply(text, { parent: "implementer" }), apply(text, { title: "Eve's title" })]) {
      expect((await fails(content.writeDoc(env.ctx, eve, { path: P("bea-leadless"), text: changed, base_rev: "HEAD" }))).code).toBe("project_exists");
      expect((await fails(content.writeBatch(env.ctx, eve, { files: { [P("bea-leadless")]: { text: changed, base: null } } }))).code).toBe("project_exists");
    }
    expect(await row("bea-leadless")).toMatchObject({ owner_id: bea.memberId, retired: true });
    // An identical write-back is anyone's; a changed one is Bea's.
    await content.writeDoc(env.ctx, eve, { path: P("bea-leadless"), text, base_rev: "HEAD" });
    await content.deleteDoc(env.ctx, eve, P("bea-leadless"));
    await content.writeDoc(env.ctx, bea, { path: P("bea-leadless"), text: apply(text, { title: "Bea's title" }), base_rev: "HEAD" });
    expect(await row("bea-leadless")).toMatchObject({ owner_id: bea.memberId, retired: false });
  });

  test("its owner, an admin and Eve restore a retired instance as it was; not once its kind is concluded, retired or unvouched", async () => {
    const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Restored." });
    const restore = async (who: Actor) => {
      await content.deleteDoc(env.ctx, cal, P(p.slug));
      const [, last] = await (await repo()).log(P(p.slug), 2);
      return content.restoreDoc(env.ctx, who, { path: P(p.slug), rev: `r${last!.rev}` });
    };
    for (const who of [bea, ada, eve]) {
      await restore(who);
      expect(await row(p.slug)).toMatchObject({ owner_id: bea.memberId, lead_id: id("claude"), paused: false });
    }
    await content.createProject(env.ctx, ada, { slug: "brief-kind", goal: "Brief.", lead: "claude", lead_channel: "build" });
    await content.editProject(env.ctx, ada, "brief-kind", { set: {}, kind: true });
    const q = await content.createProject(env.ctx, bea, { kind: "brief-kind", goal: "Its kind goes." });
    await content.concludeProject(env.ctx, ada, "brief-kind", {});
    await content.deleteDoc(env.ctx, bea, P(q.slug));
    const [, last] = await (await repo()).log(P(q.slug), 2);
    expect(await reason(content.restoreDoc(env.ctx, bea, { path: P(q.slug), rev: `r${last!.rev}` }))).toBe("kind_not_live");
    expect(await reason(content.writeDoc(env.ctx, bea, { path: P(q.slug), text: (await (await repo()).read(P(q.slug), last!.sha))!, base_rev: "HEAD" }))).toBe("kind_not_live");
  });
});

describe("a removed member's projects (I-6)", () => {
  const owned = async (handle: string) => {
    const who: Actor = { memberId: id(handle), sessionKind: "cli" };
    await content.createProject(env.ctx, ada, { slug: `${handle}-plain`, goal: "Plain.", owner: handle });
    const inst = await content.createProject(env.ctx, who, { kind: "implementer", goal: `${handle}'s instance.` });
    const done = await content.createProject(env.ctx, who, { kind: "implementer", goal: `${handle}'s concluded.` });
    await content.concludeProject(env.ctx, who, done.slug, {});
    await content.createProject(env.ctx, ada, { slug: `${handle}-kind`, goal: "A kind.", lead: "claude", lead_channel: "build", owner: handle });
    await content.editProject(env.ctx, ada, `${handle}-kind`, { set: {}, kind: true });
    await content.createProject(env.ctx, ada, { slug: `${handle}-gone`, goal: "Retired.", owner: handle });
    // Its last revision still names them, as a legacy file would.
    await legacy(`${handle}-gone`, `${await read(`${handle}-gone`)}owner: ${handle}\n`);
    await content.deleteDoc(env.ctx, ada, P(`${handle}-gone`));
    return [`${handle}-plain`, inst.slug, done.slug, `${handle}-kind`, `${handle}-gone`];
  };
  /** An ordinary configuration change that removes a member: their file, and their grant in #build. */
  const withoutMember = async (handle: string) => ({
    [`people/members/${handle}.yaml`]: null,
    "channels/build/channel.yaml": (await active(env.ctx)).files["channels/build/channel.yaml"]!.replace(`, member:${handle}`, ""),
  });
  const owners = async (slugs: string[]) => (await env.sql<{ owner_id: string }[]>`select owner_id from projects where slug = any(${slugs})`).map((r) => r.owner_id);

  for (const [how, handle, remove, handTo] of [
    ["people.remove by Ada", "fay", () => people.remove(env.ctx, ada, "fay"), () => ada.memberId],
    ["a draft merged by Hal, a person", "gus", async () => {
      const d = await createDraft(env.ctx, hal.memberId, await withoutMember("gus"), "remove gus");
      await mergeDraft(env.ctx, hal, d.id, d.version, d.diff_hash);
    }, () => hal.memberId],
    ["a draft merged by an agent: the default owner", "ivy", async () => {
      const ops: Actor = { memberId: id("opsbot"), sessionKind: "cli" };
      const d = await createDraft(env.ctx, ops.memberId, await withoutMember("ivy"), "remove ivy");
      await mergeDraft(env.ctx, ops, d.id, d.version, d.diff_hash);
    }, () => ada.memberId],
  ] as const) {
    test(`${how}: every project they own, in any state, goes to one owner, lineage and all`, async () => {
      const slugs = await owned(handle);
      const inst = slugs[1]!;
      expect(new Set(await owners(slugs))).toEqual(new Set([id(handle)]));
      await remove();
      expect(new Set(await owners(slugs))).toEqual(new Set([handTo()]));
      const [l] = await env.sql<{ owner_id: string }[]>`select l.owner_id from lineages l join threads t on t.lineage_id = l.root_id join projects p on p.lead_thread_id = t.id where p.slug = ${inst}`;
      expect(l?.owner_id).toBe(handTo());
      // Editors keep editing; lead options name the new owner.
      expect((await content.editProject(env.ctx, bea, `${handle}-plain`, { set: { goal: "Still going." } })).owner_id).toBe(handTo());
      expect((await content.leadOptions(env.ctx, bea, { project: inst })).owner).toBe(env.snap.members.get(handTo())?.handle ?? (await active(env.ctx)).members.get(handTo())!.handle);
      // Restoring the retired file whose last revision names them leaves the owner as handed on, by an admin or Eve.
      for (const who of [eve, ada]) {
        const [, last] = await (await repo()).log(P(`${handle}-gone`), 2);
        await content.restoreDoc(env.ctx, who, { path: P(`${handle}-gone`), rev: `r${last!.rev}` });
        expect(await row(`${handle}-gone`)).toMatchObject({ owner_id: handTo(), retired: false });
        await content.deleteDoc(env.ctx, ada, P(`${handle}-gone`));
      }
    });
  }

  describe("an agent default_owner: projects still go to a person", () => {
    const opsbot = (): Actor => ({ memberId: id("opsbot"), sessionKind: "cli" });
    let was: string;
    const follows = async (m: string, th: string) => (await env.sql`select 1 from follows where member_id = ${m} and thread_id = ${th}`).length === 1;
    beforeAll(async () => {
      const snap = await active(env.ctx);
      was = snap.files["ops/installation.yaml"]!;
      expect(was).toMatch(/^default_owner: "?ada"?$/m);
      const human = (h: string) => `id: mb_k${h}\nname: ${h}\nkind: human\nrole: member\n`;
      const d = await createDraft(env.ctx, ada.memberId, {
        "people/members/kim.yaml": human("kim"),
        "people/members/lou.yaml": human("lou"),
        "channels/build/channel.yaml": snap.files["channels/build/channel.yaml"]!.replace("member:hal", "member:hal, member:kim, member:lou"),
        "ops/installation.yaml": was.replace(/^default_owner:.*$/m, "default_owner: opsbot"),
      }, "an agent default owner");
      await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
      env.snap = await active(env.ctx);
    });
    afterAll(async () => {
      const d = await createDraft(env.ctx, ada.memberId, { "ops/installation.yaml": was }, "default owner back");
      await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
      env.snap = await active(env.ctx);
    });

    test("the stored revision loads again from the database, and the startup reconcile runs on it", async () => {
      env.ctx.snapshots.clear();
      const snap = await active(env.ctx);
      expect(snap.installation.default_owner).toBe("opsbot");
      expect(w.defaultOwner(snap)).toBe(id("opsbot"));
      expect(w.projectFallbackOwner(snap)).toBe(ada.memberId);
      await content.reconcileProjects(env.ctx);
    });

    for (const [how, handle, remove] of [
      ["people.remove by an admin agent", "kim", () => people.remove(env.ctx, opsbot(), "kim")],
      ["a draft merged by an agent", "lou", async () => {
        const d = await createDraft(env.ctx, id("opsbot"), await withoutMember("lou"), "remove lou");
        await mergeDraft(env.ctx, opsbot(), d.id, d.version, d.diff_hash);
      }],
    ] as const) {
      test(`${how}: their projects go to the human owner, who follows the lead thread; the event says removed`, async () => {
        const slugs = await owned(handle);
        const inst = slugs[1]!;
        const lead = (await row(inst)).lead_thread_id!;
        expect(await follows(ada.memberId, lead)).toBe(false);
        await remove();
        expect(new Set(await owners(slugs))).toEqual(new Set([ada.memberId]));
        const [l] = await env.sql<{ owner_id: string }[]>`select l.owner_id from lineages l join threads t on t.lineage_id = l.root_id where t.id = ${lead}`;
        expect(l?.owner_id).toBe(ada.memberId);
        expect(await follows(ada.memberId, lead)).toBe(true);
        const ev = await env.sql<{ payload: { to: string; removed: boolean } }[]>`
          select e.payload from events e join projects p on p.id = e.payload->>'project_id' where e.kind = 'project.transferred' and p.slug = ${inst}`;
        expect(ev.map((e) => e.payload)).toEqual([expect.objectContaining({ to: ada.memberId, removed: true })]);
      });
    }

    test("the startup reconcile gives an orphaned project to the human owner, lineage and follow", async () => {
      const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: "Orphaned under an agent default owner." });
      await env.sql`update projects set owner_id = 'mb_nobody' where slug = ${p.slug}`;
      expect(await follows(ada.memberId, p.lead_thread!)).toBe(false);
      await content.reconcileProjects(env.ctx);
      expect(await row(p.slug)).toMatchObject({ owner_id: ada.memberId });
      const [l] = await env.sql<{ owner_id: string }[]>`select l.owner_id from lineages l join threads t on t.lineage_id = l.root_id where t.id = ${p.lead_thread!}`;
      expect(l?.owner_id).toBe(ada.memberId);
      expect(await follows(ada.memberId, p.lead_thread!)).toBe(true);
    });
  });
});

describe("one resolver for the row's fields (I-7)", () => {
  for (const [way, write] of Object.entries(ways)) {
    test(`an instance's lead, however spelled, is refused or stores exactly the same lead (${way})`, async () => {
      const p = await content.createProject(env.ctx, bea, { kind: "implementer", goal: `Spelled lead, ${way}.` });
      for (const s of way === "editProject" ? ["@claude", "Claude", " claude ", "claude"] : [`"@claude"`, "[claude]", "Claude", `" claude "`, "claude", "'claude'"]) {
        await write(eve, p.slug, { lead: s }).catch(() => null);
        expect(await row(p.slug)).toMatchObject({ lead_id: id("claude"), owner_id: bea.memberId });
      }
    });
  }
});

describe("the project list", () => {
  test("a live kind says whether the viewer may start an instance of it", async () => {
    expect((await content.listProjects(env.ctx, bea)).find((x) => x.slug === "implementer")).toMatchObject({ kind: true, can_instance: true });
    expect((await content.listProjects(env.ctx, dan)).find((x) => x.slug === "implementer")?.can_instance).toBe(false);
    expect((await content.listProjects(env.ctx, bea)).find((x) => x.slug === "solo-two" || x.slug === "bea-joins")?.can_instance).toBe(false);
  });
});

describe("the kind rules (src/domain/kinds.ts)", () => {
  test("an instance takes its kind's lead settings and the kind as parent; the row is compared field by field", async () => {
    const { changedFields, fromKind, liveKind, projectRow } = await import("../src/domain/kinds.ts");
    expect(fromKind("impl", { lead: "claude", lead_channel: "build", lead_prompt: "p\n", parent: "meta" })).toEqual({ parent: "impl", lead: "claude", lead_channel: "build", lead_prompt: "p\n" });
    expect(liveKind({ kind: true, concluded_at: null, retired: false })).toBe(true);
    expect(liveKind({ kind: true, concluded_at: new Date(), retired: false })).toBe(false);
    expect(liveKind({ kind: true, concluded_at: null, retired: true })).toBe(false);
    expect(liveKind(null)).toBe(false);
    const a = projectRow(env.snap, { lead: "@claude", lead_channel: "build" });
    expect(a).toMatchObject({ lead_id: id("claude"), lead_template: "default", lead_channel: "build", parent_slugs: [] });
    expect(changedFields(a, projectRow(env.snap, { lead: "claude", lead_channel: "build" }))).toEqual([]);
    expect(changedFields(a, projectRow(env.snap, { lead: "claude", lead_channel: "build", lead_model: "opus", parent: "x" }))).toEqual(["lead_model", "parent_slugs"]);
    expect(projectRow(env.snap, { lead: "Claude" }).lead_id).toBeNull();
  });
});

describe("the CLI", () => {
  test("project-new --kind, project, project-conclude, project-reopen and project-transfer", async () => {
    const { buildApp } = await import("../src/server/http.ts");
    const { createSession } = await import("../src/server/auth.ts");
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const tokens = new Map<string, string>();
    const mue = async (as: string, ...args: string[]) => {
      if (!tokens.has(as)) tokens.set(as, await createSession(env.ctx, id(as), "cli"));
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
        env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: tokens.get(as)! }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try {
      await content.createProject(env.ctx, ada, { slug: "cli-kind", goal: "CLI kind.", lead: "claude", lead_channel: "build" });
      expect(await mue("ada", "project-edit", "cli-kind", "--kind")).toMatchObject({ exit: 0, out: "cli-kind is a kind: anyone who may talk to its instances' lead starts an instance (mue project-new --kind cli-kind --goal @request.md)\n" });
      const made = await mue("bea", "project-new", "cli-one", "--kind", "cli-kind", "--goal", "First request.");
      expect(made.out).toMatch(/^cli-one created \(an instance of cli-kind\); lead @claude/);
      await mue("eve", "project-new", "cli-two", "--kind", "cli-kind", "--goal", "Second request.");
      // Following departments (ADR 0025): the kind offers ops-led; Eve's instance follows it and stops; Bea may not.
      await content.writeDoc(env.ctx, ada, { path: P("cli-kind"), text: `${await read("cli-kind")}departments: [ops-led]\n`, base_rev: "HEAD" });
      expect(await mue("eve", "follows", "cli-two")).toMatchObject({ exit: 0, out: "cli-two follows: (none)\nits kind cli-kind offers: ops-led\n" });
      expect(await mue("eve", "follow", "cli-two", "ops-led")).toMatchObject({ exit: 0, out: "cli-two follows: ops-led\nits kind cli-kind offers: ops-led\n" });
      expect((await mue("eve", "project", "cli-two")).out).toContain("parents: cli-kind, ops-led\n");
      expect((await mue("bea", "unfollow", "cli-two", "ops-led")).err).toContain("forbidden");
      expect(await mue("eve", "unfollow", "cli-two", "ops-led")).toMatchObject({ exit: 0, out: "cli-two follows: (none)\nits kind cli-kind offers: ops-led\n" });
      const shown = (await mue("bea", "project", "cli-kind")).out;
      expect(shown).toContain("owner: @ada\n");
      expect(shown).toContain("kind: 2 open, 0 concluded  (start one: mue project-new --kind cli-kind --goal @request.md)");
      expect(shown).toMatch(/ {2}open {6}cli-(one|two) /);
      expect((await mue("bea", "project-conclude", "cli-one", "--summary", "Done."))).toMatchObject({ exit: 0, out: expect.stringContaining("cli-one concluded; it is kept") });
      expect((await mue("bea", "project", "cli-kind")).out).toContain("kind: 1 open, 1 concluded");
      expect((await mue("eve", "project-conclude", "cli-one")).exit).not.toBe(0);
      expect((await mue("bea", "project-reopen", "cli-one"))).toMatchObject({ exit: 0, out: "cli-one reopened\n" });
      expect((await mue("bea", "project-transfer", "cli-one", "--to", "eve")).err).toContain("owner_not_above");
      expect(await mue("ada", "project-transfer", "cli-one", "--to", "eve")).toMatchObject({ exit: 0, out: "cli-one now belongs to @eve\n" });
      // A concluded kind offers no instance (QA-2).
      await mue("ada", "project-conclude", "cli-kind");
      expect((await mue("bea", "project", "cli-kind")).out).toMatch(/kind: 2 open, 0 concluded\n/);
      expect((await mue("ada", "project-edit", "cli-kind", "--kind", "--title", "x")).exit).toBe(2);
    } finally {
      server.stop(true);
      await Bun.$`rm -rf ${dir}`;
    }
  }, 30_000);
});

describe("ADR 0009 names the tests that prove it (I-8)", () => {
  test("every test the section 'Ownership and lifecycle are server-held' cites exists", () => {
    const adr = readFileSync(`${import.meta.dir}/../docs/adr/0009-project-leads.md`, "utf8");
    const section = adr.slice(adr.indexOf("## Ownership and lifecycle are server-held"));
    const cited = [...section.matchAll(/`(test\/[\w.-]+\.test\.ts)`: “([^”]+)”/g)].map((m) => [m[1]!, m[2]!] as const);
    expect(cited.length).toBeGreaterThan(10);
    for (const [file, name] of cited) {
      const src = readFileSync(`${import.meta.dir}/../${file}`, "utf8");
      expect({ file, name, found: src.includes(name) }).toEqual({ file, name, found: true });
    }
  });
});

describe("several parents and following departments (ADR 0025)", () => {
  beforeAll(async () => {
    for (const d of ["support", "sales", "not-offered"]) await content.createProject(env.ctx, ada, { slug: d, goal: `The ${d} department.` });
    // A kind whose instances may follow support and sales: its own list, never copied into an instance.
    await content.createProject(env.ctx, ada, { slug: "assist", title: "Assistant", goal: "Assist one person.", lead: "lbot", lead_channel: "build" });
    await content.writeDoc(env.ctx, ada, { path: P("assist"), text: `${await read("assist")}departments: [support, sales]\n`, base_rev: "HEAD" });
    await content.editProject(env.ctx, ada, "assist", { set: {}, kind: true });
  });
  const follows = async (slug: string) => (await content.projectFollows(env.ctx, ada, slug)).follows;

  test("at most one parent is a kind", async () => {
    expect(await reason(content.createProject(env.ctx, ada, { slug: "two-kinds", goal: "Two kinds.", parent: ["implementer", "plain-kind"] }))).toBe("parent_kinds");
    expect(await row("two-kinds")).toBeUndefined();
  });

  test("an instance keeps its kind among its parents, and may take other parents beside it", async () => {
    const inst = await content.createProject(env.ctx, bea, { kind: "assist", goal: "Bea's assistant, parents." });
    expect(parseYaml(await read(inst.slug)).departments).toBeUndefined();
    expect(await reason(content.editProject(env.ctx, bea, inst.slug, { set: { parent: "support" } }))).toBe("kind_parent");
    expect(await reason(content.editProject(env.ctx, bea, inst.slug, { set: { parent: null } }))).toBe("kind_parent");
    expect(await reason(content.editProject(env.ctx, bea, inst.slug, { set: { parent: ["assist", "implementer"] } }))).toBe("parent_kinds");
    expect((await content.editProject(env.ctx, bea, inst.slug, { set: { parent: ["assist", "support"] } })).parents).toEqual(["assist", "support"]);
    expect(await row(inst.slug)).toMatchObject({ parent_slugs: ["assist", "support"], kind_of: "assist" });
  });

  test("who may follow: the instance's own lead in a wake of it, its owner, an admin; not another instance's lead nor another member", async () => {
    const mine = await content.createProject(env.ctx, bea, { kind: "assist", goal: "Bea's assistant, follows." });
    const eves = await content.createProject(env.ctx, eve, { kind: "assist", goal: "Eve's assistant, follows." });
    const lead = await leadIn("lbot", mine.slug);
    expect(await content.followDepartment(env.ctx, lead, mine.slug, "support", true)).toMatchObject({ follows: ["support"], offered: ["support", "sales"], can: { follow: true } });
    expect(await row(mine.slug)).toMatchObject({ parent_slugs: ["assist", "support"] });
    // The same agent woken on Eve's instance, or with no admitted wake, does not.
    const onEves = await leadIn("lbot", eves.slug);
    expect((await fails(content.followDepartment(env.ctx, onEves, mine.slug, "sales", true))).code).toBe("forbidden");
    const { actor: bare } = await authenticate(env.ctx, (await agentSession(env.ctx, id("lbot")))!);
    expect((await fails(content.followDepartment(env.ctx, bare, mine.slug, "sales", true))).code).toBe("forbidden");
    for (const who of [dan, eve, cal]) expect((await fails(content.followDepartment(env.ctx, who, mine.slug, "sales", true))).code).toBe("forbidden");
    expect((await content.projectFollows(env.ctx, eve, mine.slug)).can.follow).toBe(false);
    // Its owner, from her own session; an admin.
    expect((await content.followDepartment(env.ctx, bea, mine.slug, "sales", true)).follows).toEqual(["support", "sales"]);
    expect((await content.followDepartment(env.ctx, ada, mine.slug, "support", false)).follows).toEqual(["sales"]);
    expect((await content.followDepartment(env.ctx, hal, mine.slug, "support", true)).follows).toEqual(["sales", "support"]);
    expect(await row(mine.slug)).toMatchObject({ parent_slugs: ["assist", "sales", "support"] });
    // Each change is one event, IDs and slugs only; one that changes nothing posts none.
    await content.followDepartment(env.ctx, bea, mine.slug, "sales", true);
    const events = await env.sql<{ kind: string; thread_id: string; payload: Record<string, string> }[]>`
      select kind, thread_id, payload from events where kind in ('project.followed', 'project.unfollowed') and payload->>'project_id' = (select id from projects where slug = ${mine.slug}) order by id`;
    expect(events.map((e) => [e.kind, e.payload["department"]])).toEqual([["project.followed", "support"], ["project.followed", "sales"], ["project.unfollowed", "support"], ["project.followed", "support"]]);
    expect(events.every((e) => e.thread_id === mine.lead_thread)).toBe(true);
  });

  test("only a department its kind offers, never its kind, only an instance", async () => {
    const inst = await content.createProject(env.ctx, bea, { kind: "assist", goal: "Bea's assistant, offers." });
    expect((await fails(content.followDepartment(env.ctx, bea, inst.slug, "not-offered", true))).code).toBe("department_not_offered");
    expect((await fails(content.followDepartment(env.ctx, bea, inst.slug, "no-such", true))).code).toBe("department_not_offered");
    for (const on of [true, false]) expect((await fails(content.followDepartment(env.ctx, bea, inst.slug, "assist", on))).code).toBe("follow_kind");
    expect((await fails(content.followDepartment(env.ctx, ada, "support", "sales", true))).code).toBe("not_an_instance");
    expect(await follows(inst.slug)).toEqual([]);
    expect(await row(inst.slug)).toMatchObject({ parent_slugs: ["assist"] });
  });

  const follow = (who: Actor, slug: string, d: string, on = true) => content.followDepartment(env.ctx, who, slug, d, on);
  const setDepartments = async (list: string) => content.writeDoc(env.ctx, ada, { path: P("assist"), text: (await read("assist")).replace(/^departments: .*$/m, `departments: [${list}]`), base_rev: "HEAD" });
  const followEvents = async (slug: string) => (await env.sql<{ kind: string; d: string; actor_id: string | null }[]>`
    select kind, payload->>'department' d, actor_id from events where kind in ('project.followed', 'project.unfollowed') and thread_id = (select lead_thread_id from projects where slug = ${slug}) order by id`)
    .map((e) => `${e.kind === "project.followed" ? "+" : "-"}${e.d}${e.actor_id === bea.memberId ? "" : ` by ${e.actor_id}`}`);

  test("a project that is no instance follows nothing, whatever its parents", async () => {
    await content.createProject(env.ctx, ada, { slug: "plain-child", goal: "Below support.", parent: "support" });
    expect(await content.projectFollows(env.ctx, ada, "plain-child")).toEqual({ slug: "plain-child", kind_of: null, follows: [], offered: [], can: { follow: false, unfollow: false } });
  });

  test("an owner who may not edit the instance is offered no follow, and gets none", async () => {
    const inst = await content.createProject(env.ctx, bea, { kind: "assist", slug: "no-edit", goal: "Bea's, not hers to edit." });
    const before = env.snap.files["taxonomy/tags.yaml"] ?? "";
    const merge = async (text: string) => {
      const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": text }, "no-edit rule");
      await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
      env.snap = await active(env.ctx);
    };
    await merge(`${/^paths:/m.test(before) ? before.trimEnd() : `${before.trimEnd()}\npaths:`}\n  "workspace:projects/no-edit/": { grants: { edit: [member:ada] } }\n`);
    try {
      expect((await content.projectFollows(env.ctx, bea, inst.slug)).can).toEqual({ follow: false, unfollow: false });
      expect((await fails(follow(bea, inst.slug, "support"))).code).toBe("forbidden");
      expect((await content.projectFollows(env.ctx, ada, inst.slug)).can).toEqual({ follow: true, unfollow: true });
    } finally {
      await merge(before);
    }
  });

  test("a followed department that becomes a kind, or is deleted, never blocks its follower's edits or unfollows", async () => {
    for (const d of ["later-a", "later-b", "gone-a", "gone-b"]) await content.createProject(env.ctx, ada, { slug: d, goal: `Department ${d}.`, lead: "lbot", lead_channel: "build" });
    await setDepartments("support, sales, later-a, later-b, gone-a, gone-b");
    const one = (await content.createProject(env.ctx, bea, { kind: "assist", goal: "Follows one." })).slug;
    const two = (await content.createProject(env.ctx, bea, { kind: "assist", goal: "Follows two." })).slug;
    const gone = (await content.createProject(env.ctx, bea, { kind: "assist", goal: "Follows two that go." })).slug;
    await follow(bea, one, "later-a");
    for (const d of ["later-a", "later-b"]) await follow(bea, two, d);
    for (const d of ["gone-a", "gone-b"]) await follow(bea, gone, d);
    for (const d of ["later-a", "later-b"]) await content.editProject(env.ctx, ada, d, { set: {}, kind: true });
    for (const d of ["gone-a", "gone-b"]) await content.deleteDoc(env.ctx, ada, P(d));
    // Neither is offered any more, and neither blocks an edit.
    expect((await content.projectFollows(env.ctx, bea, one)).offered).toEqual(["support", "sales"]);
    for (const s of [one, two, gone]) expect((await content.editProject(env.ctx, bea, s, { set: { title: "Renamed" } })).title).toBe("Renamed");
    expect((await follow(bea, one, "support")).follows).toEqual(["later-a", "support"]);
    expect((await follow(bea, two, "later-a", false)).follows).toEqual(["later-b"]);
    expect((await follow(bea, two, "later-b", false)).follows).toEqual([]);
    expect((await follow(bea, gone, "gone-a", false)).follows).toEqual(["gone-b"]);
    // A write still adds no second kind.
    expect((await fails(follow(bea, two, "later-a"))).extra["reason"]).toBe("parent_kinds");
    await setDepartments("support, sales");
  });

  test("nothing new is followed when either side is concluded; what is followed can be unfollowed", async () => {
    await content.createProject(env.ctx, ada, { slug: "closing", goal: "A department that closes." });
    await setDepartments("support, sales, closing, no-such");
    const inst = (await content.createProject(env.ctx, bea, { kind: "assist", goal: "Bea's assistant, concluded." })).slug;
    const other = (await content.createProject(env.ctx, bea, { kind: "assist", goal: "Bea's assistant, stays." })).slug;
    // A slug that names no project is not offered.
    expect((await content.projectFollows(env.ctx, bea, inst)).offered).toEqual(["support", "sales", "closing"]);
    expect((await fails(follow(bea, inst, "no-such"))).code).toBe("department_not_offered");
    await follow(bea, inst, "closing");
    await content.concludeProject(env.ctx, ada, "closing", {});
    expect(await content.projectFollows(env.ctx, bea, other)).toMatchObject({ follows: [], offered: ["support", "sales"] });
    expect((await fails(follow(bea, other, "closing"))).code).toBe("project_concluded");
    await content.concludeProject(env.ctx, bea, inst, {});
    expect(await content.projectFollows(env.ctx, bea, inst)).toMatchObject({ follows: ["closing"], can: { follow: false, unfollow: true } });
    expect((await fails(follow(bea, inst, "support"))).code).toBe("project_concluded");
    expect((await follow(bea, inst, "closing", false)).follows).toEqual([]);
    await setDepartments("support, sales");
  });

  test("every way of changing what an instance follows posts its event once, with the parents", async () => {
    const { slug } = await content.createProject(env.ctx, bea, { kind: "assist", goal: "Bea's assistant, events." });
    expect(await followEvents(slug)).toEqual([]);
    await content.editProject(env.ctx, bea, slug, { set: { parent: ["assist", "support", "sales"] } });
    expect(await followEvents(slug)).toEqual(["+support", "+sales"]);
    const text = await read(slug);
    await content.writeDoc(env.ctx, bea, { path: P(slug), text: text.replace(/^parent:\n(?: +- .*\n)+/m, "parent: [sales, assist]\n"), base_rev: "HEAD" });
    expect(await row(slug)).toMatchObject({ parent_slugs: ["sales", "assist"] });
    expect(await followEvents(slug)).toEqual(["+support", "+sales", "-support"]);
    await follow(bea, slug, "sales", false);
    await follow(bea, slug, "sales", false);
    // An edit that leaves them alone, a delete and a restore post none.
    await content.editProject(env.ctx, bea, slug, { set: { title: "Events" } });
    await content.deleteDoc(env.ctx, bea, P(slug));
    await content.restoreDoc(env.ctx, bea, { path: P(slug), rev: `r${(await (await repo()).log(P(slug), 2))[1]!.rev}` });
    expect(await followEvents(slug)).toEqual(["+support", "+sales", "-support", "-sales"]);
  });
});
