// Starter lead templates and the meta project (ADR 0009). The seed's four templates compile; the example meta project and a department
// project naming it as `parent:` are accepted on a fresh seeded installation by the ordinary project write, and the
// structure holds: an admin lead of leads in a restricted channel, department leads in their own lead channel.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { can, type Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { setRole } from "../src/server/people.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const ROOT = `${import.meta.dir}/..`;
const STARTERS = ["default", "manager", "security", "technical"];
const example = (slug: string) => readFileSync(`${ROOT}/examples/projects/${slug}/project.yaml`, "utf8");

let env: TestEnv;
let ada: Actor; // owner
const as = async (handle: string): Promise<Actor> => ({ memberId: (await active(env.ctx)).byHandle.get(handle)!, sessionKind: "cli" });
const channel = async (path: string) => [...(await active(env.ctx)).channels.values()].find((c) => c.path === path)!;
const leadThread = async (slug: string) => (await env.sql<{ id: string; channel_id: string }[]>`select id, channel_id from threads where lead_of = ${slug}`)[0]!;
const refused = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv("ada", { starters: true });
  ada = env.actor("ada");
});

afterAll(async () => {
  await env?.close();
});

describe("the starter lead templates", () => {
  test("the seed carries default, technical, security and manager, each with a standing prompt and no run settings", async () => {
    const snap = await active(env.ctx);
    expect([...snap.leadTemplates.keys()].sort()).toEqual(STARTERS);
    for (const name of STARTERS) {
      const t = snap.leadTemplates.get(name)!;
      expect(t.title.length).toBeGreaterThan(0);
      expect(t.model).toBeUndefined();
      expect(t.effort).toBeUndefined();
      // Every template keeps the lead's rule: it orders threads and implements nothing.
      expect(t.body).toContain("You do no implementation yourself.");
      expect(t.body).toContain("you never claim or implement work yourself");
    }
    // The default reports a large design flaw to its meta lead, else the lead member's manager, else the owner.
    expect(snap.leadTemplates.get("default")!.body).toMatch(/large design flaw[\s\S]*meta lead[\s\S]*manager in People[\s\S]*owner/);
  });

});

describe("the meta project", () => {
  test("the seed's lead channels: leads: is ordinary, leads/admin restricted, dev/leads a department's; no agent it adds is an admin", async () => {
    const snap = await active(env.ctx);
    expect(snap.installation.leads).toBe("leads");
    expect((await channel("leads")).restricted).toBe(false);
    expect((await channel("leads/admin")).restricted).toBe(true);
    expect((await channel("dev/leads")).restricted).toBe(false);
    for (const path of ["leads", "leads/admin", "dev/leads"]) expect((await channel(path)).process.run).toBeDefined();
    const foreman = snap.members.get(snap.byHandle.get("foreman")!)!;
    expect(foreman).toMatchObject({ kind: "agent", role: "member", manager: "ada" });
    expect([...snap.members.values()].filter((m) => m.kind === "agent" && m.role !== "member")).toEqual([]);
  });

  test("foreman leads the meta project only once an admin makes it one (examples/README.md)", async () => {
    const lead = () => content.createProject(env.ctx, ada, { slug: "meta-early", title: "Early meta", goal: "Lead the leads.", lead: "foreman", template: "manager", lead_channel: "leads/admin" });
    expect((await refused(lead())).extra["reason"]).toBe("lead_cannot_post");
    await setRole(env.ctx, ada, "foreman", "admin");
    const snap = await active(env.ctx);
    expect(snap.members.get(snap.byHandle.get("foreman")!)!.role).toBe("admin");
  });

  test("the examples are accepted by the project write, parent first, and the page shows both ends", async () => {
    await content.writeDoc(env.ctx, ada, { path: "projects/meta/project.yaml", text: example("meta") });
    await content.writeDoc(env.ctx, ada, { path: "projects/dev-delivery/project.yaml", text: example("dev-delivery") });
    const meta = await content.getProject(env.ctx, ada, "meta");
    expect(meta).toMatchObject({ lead: "foreman", lead_template: { name: "manager", missing: false }, lead_channel: { path: "leads/admin", declared: true, missing: false }, parent: null });
    expect(meta.children).toEqual([{ slug: "dev-delivery", title: "Dev delivery", lead: "claude" }]);
    const dev = await content.getProject(env.ctx, ada, "dev-delivery");
    expect(dev).toMatchObject({ lead: "claude", lead_template: { name: "technical" }, lead_channel: { path: "dev/leads", missing: false }, parent: "meta", children: [] });
    expect((await leadThread("meta")).channel_id).toBe((await channel("leads/admin")).id);
    expect((await leadThread("dev-delivery")).channel_id).toBe((await channel("dev/leads")).id);
  });

  test("the example kind and its product-creation template are accepted, made a kind, and start an instance", async () => {
    const d = await createDraft(env.ctx, ada.memberId, { "policies/leads/product-creation.md": readFileSync(`${ROOT}/examples/lead-templates/product-creation.md`, "utf8") }, "product-creation template");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    expect((await active(env.ctx)).leadTemplates.get("product-creation")?.title).toBe("Product creation");
    // Neither owner: nor kind: is in the file: the server holds both (ADR 0009).
    expect(example("implementer")).not.toMatch(/^(owner|kind):/m);
    await content.writeDoc(env.ctx, ada, { path: "projects/implementer/project.yaml", text: example("implementer") });
    await content.editProject(env.ctx, ada, "implementer", { set: {}, kind: true });
    expect(await content.getProject(env.ctx, ada, "implementer")).toMatchObject({ kind: true, owner: "ada", lead: "claude", lead_template: { name: "product-creation", missing: false } });
    const p = await content.createProject(env.ctx, ada, { kind: "implementer", goal: "Add an export button." });
    expect(p).toMatchObject({ parent: "implementer", kind_of: "implementer", lead: "claude", lead_template: { name: "product-creation" }, lead_channel: { path: "dev/leads" } });
  });

  test("the lead of leads reaches the department lead; the department lead cannot steer the lead of leads", async () => {
    const snap = await active(env.ctx);
    const foreman = await as("foreman"), claude = await as("claude");
    const admin = await channel("leads/admin"), dept = await channel("dev/leads");
    expect(can(snap, foreman, "read", dept) && can(snap, foreman, "post", dept)).toBe(true);
    expect(can(snap, claude, "read", admin) || can(snap, claude, "post", admin)).toBe(false);
  });

  test("the same checks refuse a meta lead outside that structure", async () => {
    // Only an owner or admin names an admin agent a lead (any lead channel: outside a restricted one its lead acts as a member).
    const open = await refused(content.createProject(env.ctx, await as("claude"), { slug: "meta-open", title: "Open meta", goal: "Lead the leads.", lead: "foreman", template: "manager", owner: "claude" }));
    expect(open.extra["reason"]).toBe("lead_privileged");
    // A member agent may not read or post in the restricted channel, so it cannot lead there.
    const member = await refused(content.createProject(env.ctx, ada, { slug: "meta-member", title: "Member meta", goal: "Lead the leads.", lead: "claude", template: "manager", lead_channel: "leads/admin" }));
    expect(member.extra["reason"]).toBe("lead_cannot_post");
    // A child naming a parent that is not a project.
    const orphan = await refused(content.createProject(env.ctx, ada, { slug: "orphan", title: "Orphan", goal: "Ship.", lead: "claude", lead_channel: "dev/leads", parent: "no-such-meta" }));
    expect(orphan.extra["reason"]).toBe("parent_unknown");
  });

  test("mue project shows the projects below", async () => {
    const app = buildApp(env.ctx);
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      const p = Bun.spawn(["bun", `${ROOT}/src/cli/main.ts`, "project", "meta"], {
        env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token },
        stdout: "pipe", stderr: "pipe",
      });
      const [out, exit] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect(exit).toBe(0);
      expect(out).toContain("lead: @foreman  template: manager (Manager lead)  run: codex:gpt-6.1-sol:medium in monorepo (its channel)\n");
      expect(out).toContain("projects below: dev-delivery (@claude)\n");
    } finally {
      server.stop(true);
      await Bun.$`rm -rf ${dir}`;
    }
  });

  test("the projects below leave out a child the viewer may not read, and a retired one", async () => {
    const child = (slug: string) => example("dev-delivery").replace("title: Dev delivery", `title: ${slug}`);
    await content.writeDoc(env.ctx, ada, { path: "projects/dev-hidden/project.yaml", text: child("dev-hidden") });
    await content.writeDoc(env.ctx, ada, { path: "projects/dev-retired/project.yaml", text: child("dev-retired") });
    const snap = await active(env.ctx);
    const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `${snap.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/dev-hidden/": { grants: { read: [member:ada] } }\n` }, "hide dev-hidden");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    await content.deleteDoc(env.ctx, ada, "projects/dev-retired/project.yaml");
    const below = async (who: Actor) => (await content.getProject(env.ctx, who, "meta")).children.map((c) => c.slug);
    expect(await below(ada)).toEqual(["dev-delivery", "dev-hidden"]);
    expect(await below(await as("claude"))).toEqual(["dev-delivery"]);
  });
});
