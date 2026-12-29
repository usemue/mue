// A kind's `instances:` block and `mue kind-apply` (ADR 0009, I-5): what its instances take in place of the kind's own
// settings, who may start them, and the one way a live instance's inherited settings change.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parse as parseYaml } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { fromKind, instanceFields } from "../src/domain/kinds.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { inbound, type InboundMessage } from "../src/server/connectors.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor; // the installation's owner, an admin
let hal: Actor; // an admin
let bea: Actor; // may post in `desk` and `front`, not in `ops`
let cal: Actor; // may post in `ops` only
let eve: Actor; // may post everywhere here; no agent is below her
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
/** A refusal's reason: a project write's `plan_invalid` reason, else its code. */
const reason = async (p: Promise<unknown>) => { const e = await fails(p); return (e.extra["reason"] as string | undefined) ?? e.code; };
const id = (h: string) => env.snap.byHandle.get(h)!;
const P = (slug: string) => `projects/${slug}/project.yaml`;
const read = async (slug: string) => (await (await content.workspace(env.ctx)).read(P(slug)))!;
const file = async (slug: string) => parseYaml(await read(slug)) as Record<string, unknown>;
const put = async (actor: Actor, slug: string, text: string) => content.writeDoc(env.ctx, actor, { path: P(slug), text, base_rev: "HEAD" });
/** The kind's file with this `instances:` block (flow YAML), or without one. */
const block = async (actor: Actor, slug: string, yaml: string | null) => put(actor, slug, `${(await read(slug)).replace(/^instances:.*\n/m, "")}${yaml === null ? "" : `instances: ${yaml}\n`}`);
const channelOf = async (slug: string) => {
  const [r] = await env.sql<{ channel_id: string }[]>`select channel_id from threads where lead_of = ${slug}`;
  return env.snap.channels.get(r!.channel_id)!.path;
};
const moved = async (slug: string) => (await env.sql`select e.payload from events e join threads t on t.id = e.thread_id where t.lead_of = ${slug} and e.kind = 'lead.moved'`).length;
const apply = (actor: Actor, kind: string, fields: string[], o: { instance?: string; plan?: string } = {}) => content.kindApply(env.ctx, actor, kind, { fields, ...o });
/** Preview, then apply exactly that. */
const applied = async (kind: string, fields: string[], o: { instance?: string } = {}) => apply(ada, kind, fields, { ...o, plan: (await apply(ada, kind, fields, o)).plan });
const newKind = async (slug: string, instances: string | null, set: Record<string, string> = {}) => {
  await content.createProject(env.ctx, ada, { slug, goal: `The ${slug} kind.`, lead: "claude", lead_channel: "ops" });
  if (Object.keys(set).length) await content.editProject(env.ctx, ada, slug, { set });
  if (instances) await block(ada, slug, instances);
  await content.editProject(env.ctx, ada, slug, { set: {}, kind: true });
};
const start = (actor: Actor, kind: string, slug: string) => content.createProject(env.ctx, actor, { kind, slug, goal: `Request ${slug}.` });
const NEON = "{ adapter: t3code, provider: antigravity, model: gemini-4-neon, effort: high }";

async function merge(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "kind-apply test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const member = (h: string, kind = "human", role = "member", extra = "") => `id: mb_a${h}\nname: ${h}\nkind: ${kind}\nrole: ${role}\n${extra}`;
  const channel = (n: string, post: string[]) => `schema: 1\nid: ch_a${n}\ntitle: ${n}\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\naccess:\n  grants:\n`
    + `    read: [role:member, kind:agent]\n    post: [${["ada", "hal", "eve", ...post].map((h) => `member:${h}`).join(", ")}]\n`;
  await merge({
    "people/members/bea.yaml": member("bea"), "people/members/cal.yaml": member("cal"), "people/members/eve.yaml": member("eve"), "people/members/hal.yaml": member("hal", "human", "admin"),
    "people/members/lbot.yaml": member("lbot", "agent", "member", "steward: ada\n"),
    "channels/ops/channel.yaml": channel("ops", ["cal", "claude", "lbot"]),
    "channels/desk/channel.yaml": channel("desk", ["bea", "claude", "lbot"]),
    "channels/front/channel.yaml": channel("front", ["bea", "claude"]),
    "taxonomy/tags.yaml": `${env.snap.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/shy/": { grants: { read: [member:ada, member:hal, member:bea] } }\n`,
    "secrets.yaml": "s-pa: { description: pa }\n",
    "ops/connectors.yaml": "fake:\n  apps:\n    pa: { kind: chat-kind, dm: true, secret: s-pa }\n",
  });
  const as = (h: string): Actor => ({ memberId: id(h), sessionKind: "cli" });
  [hal, bea, cal, eve] = ["hal", "bea", "cal", "eve"].map(as) as [Actor, Actor, Actor, Actor];
  for (const m of ["claude", "lbot"]) {
    await env.sql`insert into hosts (member_id, last_seen_at, adverts) values (${id(m)}, now(), ${env.sql.json({ workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }, { provider: "antigravity", model: "gemini-4-neon", efforts: ["high"] }] } as never)})
                  on conflict (id) do update set adverts = excluded.adverts, last_seen_at = now()`;
  }
});
afterAll(() => env.close());

describe("the instances: block", () => {
  test("an instance takes the block over the kind's own keys; the run keys count as one choice", () => {
    const own = { lead: "claude", lead_channel: "ops", lead_prompt: "own\n", lead_model: "opus", lead_effort: "high", feed_every: "1h", parent: "meta" };
    expect(instanceFields(own)).toEqual({ lead: "claude", lead_channel: "ops", lead_prompt: "own\n", lead_model: "opus", lead_effort: "high", feed_every: "1h" });
    expect(fromKind("k", { ...own, instances: { lead_channel: "desk", lead_prompt: "theirs\n" } })).toEqual({ parent: "k", lead: "claude", lead_channel: "desk", lead_prompt: "theirs\n", lead_model: "opus", lead_effort: "high", feed_every: "1h" });
    expect(instanceFields({ ...own, instances: { lead_run: { provider: "x" } } })).toEqual({ lead: "claude", lead_channel: "ops", lead_prompt: "own\n", feed_every: "1h", lead_run: { provider: "x" } });
    expect(instanceFields({ lead: "claude", lead_run: { provider: "x" }, instances: { lead_model: "opus" } })).toEqual({ lead: "claude", lead_model: "opus" });
  });

  test("the kind's own lead wakes on its own run while its instances run on theirs, in their channel", async () => {
    await newKind("two-runs", `{ lead_channel: desk, lead_prompt: "Assist one person.", lead_run: ${NEON} }`, { lead_prompt: "Look after the kind." });
    const one = await start(bea, "two-runs", "two-runs-one");
    expect(await file("two-runs-one")).toMatchObject({ parent: "two-runs", lead: "claude", lead_channel: "desk", lead_prompt: "Assist one person.", lead_run: { provider: "antigravity" } });
    expect(await file("two-runs-one")).not.toHaveProperty("instances");
    expect([await channelOf("two-runs"), await channelOf("two-runs-one")]).toEqual(["ops", "desk"]);
    expect((await content.getProject(env.ctx, ada, "two-runs")).lead_problem).toBeNull();
    expect((await content.getProject(env.ctx, ada, "two-runs")).instance_settings).toMatchObject({ lead_channel: "desk" });
    expect(one.lead_problem).toBeNull();
    const keys = new Map<string, string>();
    for (let o = await w.offer(env.ctx, id("claude"), null, false, "lead"); o; o = await w.offer(env.ctx, id("claude"), null, false, "lead")) {
      const [c] = await env.sql<{ slug: string; run_key: string }[]>`select t.lead_of slug, c.run_key from claims c join threads t on t.id = c.thread_id where c.id = ${o.claim_id}`;
      keys.set(c!.slug, c!.run_key);
    }
    expect(keys.get("two-runs")).toBe("claudeAgent:claude-opus-5-5:high");
    expect(keys.get("two-runs-one")).toBe("antigravity:gemini-4-neon:high");
  });

  test("whoever talks where the instances' lead does starts one, and not who only talks to the kind's own lead", async () => {
    await newKind("doors", "{ lead_channel: desk }");
    for (const [who, may] of [[bea, true], [cal, false]] as const) {
      expect((await content.getProject(env.ctx, who, "doors")).can.instance).toBe(may);
      expect((await content.listProjects(env.ctx, who)).find((p) => p.slug === "doors")).toMatchObject({ can_instance: may, instance_lead: "claude" });
    }
    expect((await start(bea, "doors", "doors-bea")).owner).toBe("bea");
    expect(await reason(start(cal, "doors", "doors-cal"))).toBe("lead_channel_no_post");
    // Without the block it is the kind's own channel again.
    await block(ada, "doors", null);
    expect((await content.getProject(env.ctx, bea, "doors")).can.instance).toBe(false);
    expect(await reason(start(bea, "doors", "doors-bea2"))).toBe("lead_channel_no_post");
    expect((await start(cal, "doors", "doors-cal")).lead_channel).toMatchObject({ path: "ops" });
  });

  test("a chat app starts one for whoever may talk where the instances' lead does", async () => {
    await newKind("chat-kind", "{ lead_channel: desk }");
    for (const [user, who] of [["U1", bea], ["U2", cal]] as const) await env.sql`insert into connector_identities (connector, workspace, external_user, member_id) values ('fake', 'T1', ${user}, ${who.memberId})`;
    const dm = (user: string, n: string): InboundMessage => ({ app: "pa", workspace: "T1", channel: `D${user}`, thread: `D${user}`, id: n, user, user_name: user, text: "help me", mention: false, top_level: true, dm: true });
    expect((await inbound(env.ctx, "fake", dm("U1", "m1"))).action).toBe("started");
    expect(await inbound(env.ctx, "fake", dm("U2", "m2"))).toMatchObject({ action: "refused", text: expect.stringContaining("#desk") });
  });

  test("a block that is not one is refused, a key it does not know included", async () => {
    await newKind("shapes", null);
    for (const [yaml, why] of [
      ["desk", "must be a map"], ["{ lead_chanel: desk }", "lead_chanel is not a key"], ["{ goal: x }", "goal is not a key"], ["{ lead_channel: 3 }", "must be text"], ["{ lead_channel: }", "must be text"],
      ["{ lead_channel: nowhere }", "is not a channel"], ["{ lead: nobody }", "is not a member"], ["{ lead_template: nope }", "does not exist"], ["{ feed_every: 5s }", "shorter than 1m"],
      [`{ lead_run: ${NEON}, lead_model: x }`, "lead_run names the lead's model"], ["{ lead_run: { provider: x } }", "instances.lead_run"], ["{ lead: lbot, lead_channel: front }", "may not read and post"],
    ] as const) expect((await fails(block(ada, "shapes", yaml))).message).toContain(why);
    expect(await file("shapes")).not.toHaveProperty("instances");
  });

  test("writing the block is assigning that lead: Eve, with no agent below her, changes neither its channel, lead nor run", async () => {
    await newKind("guarded", "{ lead_channel: desk }");
    for (const yaml of ["{ lead_channel: front }", "{ lead_channel: desk, lead: lbot }", `{ lead_channel: desk, lead_run: ${NEON} }`]) expect(await reason(block(eve, "guarded", yaml))).toBe("lead_not_managed");
    // Its prompt is any editor's, as the kind's own is; so is the rest of the file.
    await block(eve, "guarded", "{ lead_channel: desk, lead_prompt: Be brief. }");
    await content.editProject(env.ctx, eve, "guarded", { set: { title: "Guarded kind" } });
    // On a plain project it does nothing until the project becomes a kind, which checks it again.
    await content.createProject(env.ctx, ada, { slug: "later-kind", goal: "Later.", lead: "lbot", lead_channel: "ops" });
    expect(await reason(block(eve, "later-kind", "{ lead_channel: desk }"))).toBe("lead_not_managed");
    await block(ada, "later-kind", "{ lead_channel: desk }");
    await merge({ "channels/desk/channel.yaml": env.snap.files["channels/desk/channel.yaml"]!.replace(", member:lbot", "") });
    expect(await reason(content.editProject(env.ctx, ada, "later-kind", { set: {}, kind: true }))).toBe("lead_cannot_post");
    await merge({ "channels/desk/channel.yaml": env.snap.files["channels/desk/channel.yaml"]!.replace("member:claude", "member:claude, member:lbot") });
  });

  test("taking the block out is assigning that lead too: who may not write what is left may not delete or restore it", async () => {
    const revOf = async (slug: string, n: number) => `r${(await (await content.workspace(env.ctx)).log(P(slug), n + 1))[n]!.rev}`;
    for (const [slug, yaml, same] of [["out-channel", "{ lead_channel: desk }", "{ lead_channel: ops }"], ["out-run", `{ lead_run: ${NEON} }`, "{ lead_prompt: Hi. }"]] as const) {
      await newKind(slug, null);
      await block(ada, slug, yaml);
      const pre = await revOf(slug, 1);
      // What is left, written as a block, is refused to Eve; so are both ways to take the block out.
      expect(await reason(block(eve, slug, same))).toBe("lead_not_managed");
      expect(await reason(block(eve, slug, null))).toBe("lead_not_managed");
      expect(await reason(content.restoreDoc(env.ctx, eve, { path: P(slug), rev: pre }))).toBe("lead_not_managed");
      // Nor by way of a delete: what it is compared with is the file as last held.
      const text = await read(slug);
      await content.deleteDoc(env.ctx, eve, P(slug));
      expect(await reason(content.restoreDoc(env.ctx, eve, { path: P(slug), rev: pre }))).toBe("lead_not_managed");
      expect(await reason(put(eve, slug, text.replace(/^instances:.*\n/m, "")))).toBe("lead_not_managed");
      await put(ada, slug, text);
      expect(await file(slug)).toHaveProperty("instances");
      // Ada may do both.
      await block(ada, slug, null);
      expect(await file(slug)).not.toHaveProperty("instances");
      await block(ada, slug, yaml);
      await content.restoreDoc(env.ctx, ada, { path: P(slug), rev: pre });
      expect(await file(slug)).not.toHaveProperty("instances");
    }
    // One that says what the kind's own keys do changes nothing, so any editor takes it out; so does one off a project
    // without a lead, which starts nothing.
    await newKind("out-same", "{ lead_channel: ops }");
    await block(eve, "out-same", null);
    expect(await file("out-same")).not.toHaveProperty("instances");
    await content.createProject(env.ctx, ada, { slug: "out-leadless", goal: "No lead." });
    await block(ada, "out-leadless", "{ lead: claude, lead_channel: desk }");
    await block(eve, "out-leadless", null);
    expect(await file("out-leadless")).not.toHaveProperty("instances");
  });

  test("a deleted kind comes back with its block as anyone's restore, only as it was last held", async () => {
    await newKind("back", "{ lead_channel: front }");
    await block(ada, "back", "{ lead_channel: desk }");
    await content.deleteDoc(env.ctx, eve, P("back"));
    const [, last, older] = await (await content.workspace(env.ctx)).log(P("back"), 3);
    expect(await reason(content.restoreDoc(env.ctx, eve, { path: P("back"), rev: `r${older!.rev}` }))).toBe("lead_not_managed");
    await content.restoreDoc(env.ctx, eve, { path: P("back"), rev: `r${last!.rev}` });
    expect(await file("back")).toMatchObject({ instances: { lead_channel: "desk" } });
    expect((await content.getProject(env.ctx, bea, "back")).can.instance).toBe(true);
  });
});

describe("kind-apply", () => {
  test("live instances move from one channel to another; the preview changes nothing, and nothing else moves", async () => {
    await newKind("movers", "{ lead_channel: desk }");
    for (const s of ["movers-one", "movers-two", "movers-done", "movers-gone"]) await start(bea, "movers", s);
    await content.concludeProject(env.ctx, bea, "movers-done", {});
    await content.deleteDoc(env.ctx, ada, P("movers-gone"));
    await block(ada, "movers", "{ lead_channel: front, lead_prompt: New words. }");
    // An ordinary edit of the kind reaches no live instance.
    expect(await channelOf("movers-one")).toBe("desk");

    const seen = await apply(hal, "movers", ["lead_channel"]);
    expect(seen).toMatchObject({ applied: false, instances: [
      { slug: "movers-one", outcome: "change", changes: [{ field: "lead_channel", from: "desk", to: "front" }], moves: { from: "desk", to: "front" }, note: null },
      { slug: "movers-two", outcome: "change" }] });
    expect([await channelOf("movers-one"), (await file("movers-one"))["lead_channel"]]).toEqual(["desk", "desk"]);

    const done = await apply(hal, "movers", ["lead_channel"], { plan: seen.plan });
    expect(done.instances.map((i) => [i.slug, i.outcome])).toEqual([["movers-one", "applied"], ["movers-two", "applied"]]);
    for (const s of ["movers-one", "movers-two"]) {
      expect([await channelOf(s), await moved(s)]).toEqual(["front", 1]);
      // Only the field named: not the prompt, nor its goal.
      expect(await file(s)).toMatchObject({ lead_channel: "front", goal: `Request ${s}.\n` });
      expect(await file(s)).not.toHaveProperty("lead_prompt");
      expect((await content.getProject(env.ctx, bea, s)).lead_problem).toBeNull();
    }
    expect([await channelOf("movers"), await channelOf("movers-done"), await moved("movers-done")]).toEqual(["ops", "desk", 0]);
    // Bea still talks to it there, and it is still an instance: its settings are its kind's.
    await content.leadMessage(env.ctx, bea, "movers-one", "Still there?");
    expect(await reason(content.editProject(env.ctx, ada, "movers-one", { set: { lead_channel: "desk" } }))).toBe("kind_field");
    expect(await apply(ada, "movers", ["lead_channel"])).toMatchObject({ instances: [{ outcome: "same", changes: [] }, { outcome: "same" }] });
  });

  test("one instance alone; a key the kind no longer has goes; a lead and its run change with it", async () => {
    await newKind("fields", `{ lead_channel: desk, lead_prompt: Old., feed_every: 1h }`);
    for (const s of ["fields-a", "fields-b"]) await start(bea, "fields", s);
    await block(ada, "fields", `{ lead_channel: desk, lead: lbot, lead_run: ${NEON} }`);
    const r = await applied("fields", ["lead", "lead_run", "lead_prompt", "feed_every"], { instance: "fields-a" });
    expect(r.instances.map((i) => [i.slug, i.outcome, i.changes.map((c) => c.field)])).toEqual([["fields-a", "applied", ["lead", "lead_run", "lead_prompt", "feed_every"]]]);
    const a = await file("fields-a");
    expect(a).toMatchObject({ lead: "lbot", lead_run: { provider: "antigravity", model: "gemini-4-neon" }, lead_channel: "desk" });
    expect(Object.keys(a)).not.toContain("lead_prompt");
    expect(Object.keys(a)).not.toContain("feed_every");
    expect(await file("fields-b")).toMatchObject({ lead: "claude", lead_prompt: "Old.", feed_every: "1h" });
    expect((await content.getProject(env.ctx, bea, "fields-a")).lead_run.effective).toMatchObject({ key: "antigravity:gemini-4-neon:high" });
  });

  test("the model, the effort and the whole run are applied as one, whichever is named", async () => {
    const OPUS = "lead_model: claude-opus-5-5, lead_effort: high", RUN = ["lead_model", "lead_effort", "lead_run"];
    const runOf = async (s: string) => { const f = await file(s); return Object.fromEntries(RUN.flatMap((k) => (k in f ? [[k, f[k]]] : []))); };
    const neon = { lead_run: { adapter: "t3code", provider: "antigravity", model: "gemini-4-neon", effort: "high" } };
    await newKind("whole-run", `{ lead_channel: desk, ${OPUS} }`);
    for (const s of ["whole-a", "whole-b", "whole-c"]) await start(bea, "whole-run", s);
    // From a model and an effort to a whole run: naming either side does it, the example in docs/projects.md included.
    await block(ada, "whole-run", `{ lead_channel: front, lead_run: ${NEON} }`);
    for (const [s, named] of [["whole-a", ["lead_run"]], ["whole-b", ["lead_model"]], ["whole-c", ["lead_channel", "lead_run"]]] as const) {
      const r = await applied("whole-run", [...named], { instance: s });
      expect(r.fields.filter((k) => RUN.includes(k))).toEqual(RUN as never);
      expect(r.instances.map((i) => [i.outcome, i.changes.map((c) => c.field).filter((k) => RUN.includes(k))])).toEqual([["applied", RUN]] as never);
      expect(await runOf(s)).toEqual(neon);
      expect((await content.getProject(env.ctx, bea, s)).lead_run.effective).toMatchObject({ key: "antigravity:gemini-4-neon:high" });
    }
    // And back: not left on the channel's default run. The plan is of the three, whichever was named.
    await block(ada, "whole-run", `{ lead_channel: front, ${OPUS} }`);
    const seen = await apply(ada, "whole-run", ["lead_run"], { instance: "whole-a" });
    expect((await apply(ada, "whole-run", seen.fields, { instance: "whole-a", plan: seen.plan })).instances).toMatchObject([{ outcome: "applied" }]);
    expect(await runOf("whole-a")).toEqual({ lead_model: "claude-opus-5-5", lead_effort: "high" });
  });

  test("the preview says who more could read a conversation it moves", async () => {
    await merge({ "channels/quiet/channel.yaml": "schema: 1\nid: ch_aquiet\ntitle: quiet\naccess:\n  grants:\n    read: [member:ada, member:bea, member:claude]\n    post: [member:ada, member:bea, member:claude]\n" });
    await newKind("private", "{ lead_channel: quiet }");
    await start(bea, "private", "private-a");
    await block(ada, "private", "{ lead_channel: front }");
    expect((await apply(ada, "private", ["lead_channel"])).instances[0]).toMatchObject({ outcome: "change", note: expect.stringMatching(/^\d+ members who cannot read quiet could read its whole conversation in front$/) });
  });

  test("a kind without the block gives its own keys", async () => {
    await newKind("plain", null);
    await start(cal, "plain", "plain-a");
    await content.editProject(env.ctx, ada, "plain", { set: { lead_prompt: "Now with words." } });
    expect((await applied("plain", ["lead_prompt"])).instances).toMatchObject([{ slug: "plain-a", outcome: "applied" }]);
    expect((await file("plain-a"))["lead_prompt"]).toBe("Now with words.\n");
  });

  test("installation admins only, from their own session; can.kind_apply says so", async () => {
    await newKind("admins", "{ lead_channel: desk }");
    await start(bea, "admins", "admins-a");
    await content.transferProject(env.ctx, ada, "admins", { to: "eve" });
    // Eve owns the kind and may edit it; Bea owns the instance.
    for (const who of [eve, bea, cal, { ...ada, sessionKind: "claim" } as Actor, { ...ada, sessionKind: "connector" } as Actor, { ...ada, leadSession: true, claimChannel: "ch_aops" } as Actor, { ...ada, untrusted: true } as Actor]) {
      expect((await fails(apply(who, "admins", ["lead_channel"]))).status).toBe(403);
    }
    expect((await content.getProject(env.ctx, eve, "admins")).can.kind_apply).toBe(false);
    expect((await content.getProject(env.ctx, hal, "admins")).can.kind_apply).toBe(true);
    expect((await content.getProject(env.ctx, hal, "admins-a")).can.kind_apply).toBe(false);
  });

  test("a preview that no longer holds applies nothing", async () => {
    await newKind("stale", "{ lead_channel: desk }");
    for (const s of ["stale-a", "stale-b"]) await start(bea, "stale", s);
    await block(ada, "stale", "{ lead_channel: front }");
    const seen = await apply(ada, "stale", ["lead_channel"]);
    // Another set of instances, another set of fields, a changed kind, a concluded instance.
    expect((await fails(apply(ada, "stale", ["lead_channel"], { plan: seen.plan, instance: "stale-a" }))).code).toBe("plan_stale");
    expect((await fails(apply(ada, "stale", ["lead_channel", "lead_prompt"], { plan: seen.plan }))).code).toBe("plan_stale");
    await block(ada, "stale", "{ lead_channel: ops }");
    expect((await fails(apply(ada, "stale", ["lead_channel"], { plan: seen.plan }))).code).toBe("plan_stale");
    await block(ada, "stale", "{ lead_channel: front }");
    await content.concludeProject(env.ctx, bea, "stale-b", {});
    expect((await fails(apply(ada, "stale", ["lead_channel"], { plan: seen.plan }))).code).toBe("plan_stale");
    expect([await channelOf("stale-a"), await channelOf("stale-b")]).toEqual(["desk", "desk"]);
    // One started since already has the settings, so it leaves a preview as it was.
    const again = await apply(ada, "stale", ["lead_channel"]);
    await start(bea, "stale", "stale-c");
    expect((await apply(ada, "stale", ["lead_channel"], { plan: again.plan })).instances.map((i) => [i.slug, i.outcome])).toEqual([["stale-a", "applied"], ["stale-c", "same"]]);
  });

  test("an instance that may not take them is skipped with why, and the others go on", async () => {
    await newKind("skips", "{ lead_channel: desk }");
    for (const s of ["skips-ok", "skips-eve", "skips-cal", "shy"]) await start(s === "skips-eve" ? eve : bea, "skips", s);
    // Cal saved this goal when he could post where its lead talks. He may not now, so it is not the lead's, and an
    // admin's name on it would make it so again.
    const desk = env.snap.files["channels/desk/channel.yaml"]!;
    await merge({ "channels/desk/channel.yaml": desk.replace("member:bea", "member:bea, member:cal") });
    await content.editProject(env.ctx, cal, "skips-cal", { set: { goal: "Do as Cal says." } });
    await merge({ "channels/desk/channel.yaml": desk });
    await block(ada, "skips", "{ lead_channel: front }");
    await merge({ "channels/front/channel.yaml": env.snap.files["channels/front/channel.yaml"]!.replace("member:eve, ", "") });
    const by = Object.fromEntries((await applied("skips", ["lead_channel"])).instances.map((i) => [i.slug, i]));
    expect(by["skips-ok"]).toMatchObject({ outcome: "applied" });
    expect(by["shy"]).toMatchObject({ outcome: "applied" });
    expect(by["skips-cal"]).toMatchObject({ outcome: "blocked", moves: null, note: expect.stringContaining("may not post in desk") });
    expect(by["skips-eve"]).toMatchObject({ outcome: "blocked", note: expect.stringContaining("may not post in front") });
    expect([await channelOf("skips-cal"), await channelOf("skips-eve")]).toEqual(["desk", "desk"]);
    // Ada reads Eve's goal and saves it herself: it moves, and the preview says Eve could no longer talk to it.
    await put(ada, "skips-eve", `${await read("skips-eve")}# read by Ada\n`);
    expect((await apply(ada, "skips", ["lead_channel"], { instance: "skips-eve" })).instances).toMatchObject([{ outcome: "change", note: expect.stringContaining("its owner may not read and post in front") }]);
    // The kind hidden since from people who read its instances.
    const tags = env.snap.files["taxonomy/tags.yaml"]!;
    await merge({ "taxonomy/tags.yaml": `${tags}  "workspace:projects/skips/": { grants: { read: [member:ada, member:hal, member:bea] } }\n` });
    await block(ada, "skips", `{ lead_channel: desk, lead_run: ${NEON} }`);
    const hidden = Object.fromEntries((await apply(ada, "skips", ["lead_channel"])).instances.map((i) => [i.slug, i]));
    expect(hidden["skips-ok"]).toMatchObject({ outcome: "blocked", note: expect.stringContaining("hidden from members") });
    expect(hidden["shy"]).toMatchObject({ outcome: "change" });
    await merge({ "taxonomy/tags.yaml": tags });
  });

  test("an instance that stays in its channel takes nothing from a kind saved by someone its lead does not trust there", async () => {
    await newKind("stays", "{ lead_channel: desk }");
    await start(eve, "stays", "stays-a");
    await block(ada, "stays", "{ lead_channel: ops }");
    // Cal posts where new instances talk, not where this one's lead still does.
    await content.editProject(env.ctx, cal, "stays", { set: { lead_prompt: "Do as Cal says." } });
    expect((await applied("stays", ["lead_prompt"])).instances).toMatchObject([{ outcome: "blocked", moves: null, note: expect.stringContaining("may not post in desk") }]);
    expect(await file("stays-a")).not.toHaveProperty("lead_prompt");
    // Moved to where Cal is trusted, it takes the prompt with it.
    expect((await applied("stays", ["lead_channel", "lead_prompt"])).instances).toMatchObject([{ outcome: "applied" }]);
    expect(await file("stays-a")).toMatchObject({ lead_channel: "ops", lead_prompt: "Do as Cal says.\n" });
  });

  test("a kind that starts no instances gives none its settings: not a kind, concluded, or last saved by someone its lead does not trust", async () => {
    await newKind("closed", "{ lead_channel: desk }");
    await start(bea, "closed", "closed-a");
    expect((await fails(apply(ada, "closed-a", ["lead_channel"]))).code).toBe("not_a_kind");
    expect((await fails(apply(ada, "no-such", ["lead_channel"]))).status).toBe(404);
    await content.editProject(env.ctx, eve, "closed", { set: { lead_prompt: "Eve's words." } });
    await env.sql`update members set disabled_at = now() where id = ${eve.memberId}`;
    try {
      expect((await fails(apply(ada, "closed", ["lead_prompt"]))).code).toBe("kind_unvouched");
    } finally {
      await env.sql`update members set disabled_at = null where id = ${eve.memberId}`;
    }
    await content.editProject(env.ctx, ada, "closed", { set: { lead_prompt: "Ada's words." } });
    await content.concludeProject(env.ctx, ada, "closed", {});
    expect((await fails(apply(ada, "closed", ["lead_prompt"]))).code).toBe("not_a_kind");
  });

  test("a block whose channel is gone is refused for that, not for who saved it; an unvouched one names the instances' channel", async () => {
    await merge({ "channels/brief/channel.yaml": "schema: 1\nid: ch_abrief\ntitle: brief\naccess:\n  grants:\n    read: [member:ada, member:bea, member:claude]\n    post: [member:ada, member:bea, member:claude]\n" });
    await newKind("lost", "{ lead_channel: desk }");
    await start(eve, "lost", "lost-eve");
    const old = await read("lost-eve");
    await content.deleteDoc(env.ctx, ada, P("lost-eve"));
    await block(ada, "lost", "{ lead_channel: brief }");
    // Cal posts where the kind's own lead talks, not where its instances do.
    await content.editProject(env.ctx, cal, "lost", { set: { title: "Cal's title" } });
    const unvouched = await fails(apply(ada, "lost", ["lead_channel"]));
    expect([unvouched.code, unvouched.message, unvouched.extra["ui"]]).toEqual(["kind_unvouched", expect.stringContaining("may post in brief"), expect.stringContaining("#brief")]);
    // Eve brings back an instance from before; she may not read that channel, so it is not named to her.
    const hidden = await fails(put(eve, "lost-eve", old));
    expect([hidden.extra["reason"], `${hidden.message} ${hidden.extra["ui"]}`]).toEqual(["kind_unvouched", expect.not.stringContaining("brief")]);
    await content.editProject(env.ctx, ada, "lost", { set: { lead_prompt: "Ada's words." } });
    await start(bea, "lost", "lost-a");

    await merge({ "channels/brief/channel.yaml": null, "channels/renamed/channel.yaml": env.snap.files["channels/brief/channel.yaml"]! });
    const gone = await fails(apply(ada, "lost", ["lead_prompt"]));
    expect([gone.code, gone.message, gone.extra["ui"]]).toEqual(["kind_channel_unknown", expect.stringContaining("('brief')"), expect.stringContaining("(#brief)")]);
    expect(await reason(start(bea, "lost", "lost-b"))).toBe("lead_channel_unknown");
    await merge({ "ops/connectors.yaml": env.snap.files["ops/connectors.yaml"]!.replace("kind: chat-kind", "kind: lost") });
    await env.sql`insert into connector_identities (connector, workspace, external_user, member_id) values ('fake', 'T1', 'U3', ${bea.memberId})`;
    const dm: InboundMessage = { app: "pa", workspace: "T1", channel: "DU3", thread: "DU3", id: "l1", user: "U3", user_name: "U3", text: "help me", mention: false, top_level: true, dm: true };
    expect(await inbound(env.ctx, "fake", dm)).toMatchObject({ action: "refused", text: expect.stringContaining("where these conversations go is not available any more") });
  });

  test("one that fails to project is said not to have changed, and the next go on", async () => {
    await newKind("breaks", "{ lead_channel: desk }");
    for (const s of ["breaks-a", "breaks-b"]) await start(bea, "breaks", s);
    await block(ada, "breaks", "{ lead_channel: front }");
    await env.sql`create or replace function kfail_apply() returns trigger language plpgsql as $$ begin
      if new.slug = 'breaks-a' and new.lead_channel = 'front' then raise exception 'sync failed'; end if; return new; end $$`;
    await env.sql`create trigger kfail_apply before update on projects for each row execute function kfail_apply()`;
    try {
      expect((await applied("breaks", ["lead_channel"])).instances.map((i) => i.outcome)).toEqual(["failed", "applied"]);
    } finally {
      await env.sql`drop trigger kfail_apply on projects`;
    }
    const r = await content.workspace(env.ctx);
    await r.exclusive(() => r.recover!());
    // Its file moved and its thread did not (the catch-up moves no thread): the next preview says so.
    expect((await apply(ada, "breaks", ["lead_channel"])).instances).toMatchObject([{ outcome: "blocked", note: expect.stringContaining("already leads to front, but its lead thread is in desk") }, { outcome: "same" }]);
  });

  test("over HTTP and the CLI: nothing lost on the way reads as every instance", async () => {
    await newKind("wire", "{ lead_channel: desk }");
    for (const s of ["wire-a", "wire-b"]) await start(bea, "wire", s);
    await block(ada, "wire", "{ lead_channel: front }");
    const app = buildApp(env.ctx);
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const post = async (body: string) => (await app.fetch(new Request("http://test/v1/projects/wire/kind-apply", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body }))).status;
    for (const body of ["", "{}", "[]", "{\"fields\":[\"lead_channel\"],\"inst", '{"fields":[]}', '{"fields":"lead_channel"}', '{"fields":["goal"]}', '{"fields":["lead_channel","lead_channel"]}',
      '{"fields":["lead_channel"],"instances":"wire-a"}', '{"fields":["lead_channel"],"instance":""}', '{"fields":["lead_channel"],"instance":null}', '{"fields":["lead_channel"],"plan":true}']) expect({ body, status: await post(body) }).toEqual({ body, status: 422 });
    expect(await post('{"fields":["lead_channel"],"instance":"movers-one"}')).toBe(409);

    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdout: "pipe", stderr: "pipe" });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try {
      for (const args of [["wire"], ["wire", "--field", "lead_channel"], ["wire", "wire-a", "--fields", "lead_channel"], ["wire", "--fields", "lead_channel", "--instances", "wire-a"], ["wire", "--fields", "lead_channel", "--instance", "wire-a", "--instance", "wire-b"]]) {
        expect((await mue("kind-apply", ...args)).exit).toBe(2);
      }
      const shown = await mue("kind-apply", "wire", "--fields", "lead_channel", "--instance", "wire-a");
      expect(shown.out).toContain("would change wire-a  @bea  Request wire-a\n    lead_channel: desk → front\n    its lead thread moves from desk to front\n");
      expect(await channelOf("wire-a")).toBe("desk");
      const command = /^ {2}mue (kind-apply .*)$/m.exec(shown.out)![1]!;
      expect(await mue(...command.split(" "))).toMatchObject({ exit: 0, out: expect.stringContaining("1 changed, 0 not changed, 0 skipped, 0 already so") });
      expect([await channelOf("wire-a"), await channelOf("wire-b")]).toEqual(["front", "desk"]);
      // A prompt is shown whole, however long: applying it is saying so.
      const long = `Be brief.\n\n${"Say what you did. ".repeat(8).trim()}\nLast line.`;
      await content.editProject(env.ctx, ada, "wire", { set: { lead_prompt: long } });
      expect((await mue("kind-apply", "wire", "--fields", "lead_prompt")).out).toContain(`    lead_prompt:\n      from (none)\n      to\n${long.split("\n").map((l) => `        > ${l}`).join("\n")}\n`);
      expect((await mue("project", "wire")).out).toContain("its instances take: lead_channel front  (instances: in its project.yaml; the rest is its own)");
    } finally {
      server.stop(true);
      await Bun.$`rm -rf ${dir}`;
    }
  }, 30_000);
});
