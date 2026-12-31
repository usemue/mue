// Lead templates and the installation's leads channel, managed by admins from the UI and the CLI (ADR 0009).
// Both are configuration: each change is one applied draft, on `policies/leads/<name>.md` or `ops/installation.yaml`,
// and the configuration's own validation stays the rule. Its messages come back without the file's path, so every
// surface can show them as they are.
import { adminActor, planReadable, refuse, type Actor } from "../domain/access.ts";
import { Problem, conflict, forbidden, invalid, notFound } from "../domain/problem.ts";
import { activeFor, createDraft, mergeDraft, type Changes, type Expect } from "./config.ts";
import { workspace } from "./content.ts";
import type { Snapshot } from "../domain/config.ts";
import { parseDocument } from "../domain/config-yaml.ts";
import type { LeadRunSpec } from "../schema/config.ts";
import type { Ctx } from "./context.ts";

const INSTALLATION = "ops/installation.yaml";
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const templatePath = (name: string) => `policies/leads/${name}.md`;

export interface TemplateFields { title: string; description: string; prompt: string; model?: string | null | undefined; effort?: string | null | undefined; run?: LeadRunSpec | null | undefined }

/** Admins only, never an untrusted claim; the reason names the role that may. */
async function adminSnap(ctx: Ctx, actor: Actor, why: string) {
  const snap = await activeFor(ctx, actor);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, why);
  return snap;
}

/**
 * One applied draft, based on `snap`, the configuration the change was worked out from: a file it touches that changed
 * since answers 409 `draft_conflict` (one `expect`ed absent, `path_exists`) instead of being overwritten. The
 * configuration's refusal comes back as a 422 carrying its messages, not the file's path.
 */
async function apply(ctx: Ctx, actor: Actor, snap: Snapshot, changes: Changes, title: string, code: string, expect: Expect = {}): Promise<string> {
  try {
    const d = await createDraft(ctx, actor, changes, title, expect, { base: snap, unchanged: Object.keys(changes) });
    return (await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash)).rev;
  } catch (e) {
    if (e instanceof Problem && e.code === "config_invalid") {
      const mine = (e.extra.invalid ?? []).filter((i) => i.path in changes).map((i) => i.message);
      throw invalid(code, mine.length ? mine.join("; ") : "the configuration would not be valid");
    }
    throw e;
  }
}

/** A template file from its fields: front matter, then the standing prompt. `was`: the file it replaces, whose front matter's comments and order stay (and its `run`, when `f` gives none). */
function templateText(f: TemplateFields, was?: string): string {
  const fm = was ? /^---\n([\s\S]*?)\n---\n?/.exec(was)?.[1] : undefined;
  const doc = parseDocument(fm ?? "");
  if (!doc.contents) doc.contents = doc.createNode({}) as never;
  doc.set("title", f.title.trim());
  doc.set("description", f.description.trim());
  for (const k of ["model", "effort"] as const) {
    const v = f[k]?.trim();
    if (v) doc.set(k, v);
    else doc.delete(k);
  }
  if (f.run) doc.set("run", doc.createNode(f.run, { flow: true }));
  else if (f.run === null) doc.delete("run");
  return `---\n${doc.toString({ flowCollectionPadding: false }).trimEnd()}\n---\n${f.prompt.trim()}\n`;
}

function need(f: Partial<TemplateFields>): void {
  const missing = (["title", "description", "prompt"] as const).filter((k) => !f[k]?.trim());
  if (missing.length) throw invalid("missing_field", `a lead template needs ${missing.join(", ")}`, { missing });
}

/** A new lead template (admins): `policies/leads/<name>.md`. */
export async function createLeadTemplate(ctx: Ctx, actor: Actor, name: string, f: TemplateFields) {
  const snap = await adminSnap(ctx, actor, "admins manage lead templates");
  if (!NAME.test(name)) throw invalid("bad_template", "a lead template's name is lower-case letters, digits and dashes");
  need(f);
  const exists = () => conflict("template_exists", `lead template ${name} already exists`, { try: `mue lead-template-edit ${name}` });
  const path = templatePath(name);
  // The built-in `default` is replaced by a file of that name.
  if ((snap.leadTemplates.has(name) && !snap.leadTemplates.get(name)!.builtin) || snap.files[path] !== undefined) throw exists();
  // Create-only: one made meanwhile under this name is never replaced.
  const rev = await apply(ctx, actor, snap, { [path]: templateText(f) }, `New lead template ${name}`, "bad_template", { [path]: "absent" })
    .catch((e) => { throw e instanceof Problem && e.code === "path_exists" ? exists() : e; });
  return { name, rev };
}

/**
 * Change a lead template (admins): only the fields given; `null` clears `model`, `effort` or `run`. Its name stays. Editing the
 * built-in `default` writes the installation's override, `policies/leads/default.md`, from the built-in plus the change.
 */
export async function editLeadTemplate(ctx: Ctx, actor: Actor, name: string, patch: Partial<TemplateFields>) {
  const snap = await adminSnap(ctx, actor, "admins manage lead templates");
  const cur = snap.leadTemplates.get(name);
  const was = snap.files[templatePath(name)];
  if (!cur || (was === undefined && !cur.builtin)) throw notFound("lead template");
  const next: TemplateFields = {
    title: patch.title ?? cur.title, description: patch.description ?? cur.description, prompt: patch.prompt ?? cur.body,
    model: patch.model === undefined ? cur.model ?? null : patch.model, effort: patch.effort === undefined ? cur.effort ?? null : patch.effort,
    run: patch.run,
  };
  need(next);
  const text = templateText(next, was);
  if (was === undefined) {
    // The built-in as it is: nothing to override.
    if (text === templateText({ title: cur.title, description: cur.description, prompt: cur.body, model: cur.model ?? null, effort: cur.effort ?? null })) return { name, rev: snap.rev };
    // Create-only: an override made meanwhile is never replaced.
    const path = templatePath(name);
    const rev = await apply(ctx, actor, snap, { [path]: text }, `Customise lead template ${name}`, "bad_template", { [path]: "absent" })
      .catch((e) => { throw e instanceof Problem && e.code === "path_exists" ? conflict("draft_conflict", `lead template ${name} was customised meanwhile`, { try: `mue lead-template-edit ${name}` }) : e; });
    return { name, rev };
  }
  if (text === was) return { name, rev: snap.rev };
  const rev = await apply(ctx, actor, snap, { [templatePath(name)]: text }, `Edit lead template ${name}`, "bad_template");
  return { name, rev };
}

/**
 * The projects that use each lead template, among those `actor` may read (admins read all): a project's
 * `lead_template:`, or `default` for one with a lead and none (the projection stores it so).
 */
export async function templateUsage(ctx: Ctx, actor: Actor, snap: Snapshot): Promise<Map<string, string[]>> {
  const rows = await ctx.sql<{ slug: string; lead_template: string }[]>`
    select slug, lead_template from projects where repo = 'workspace' and not paused and lead_template is not null order by slug`;
  const out = new Map<string, string[]>();
  for (const r of rows) if (planReadable(snap, actor, r.slug)) out.set(r.lead_template, [...(out.get(r.lead_template) ?? []), r.slug]);
  return out;
}

/**
 * Remove a lead template (admins). One that projects still use is refused with those projects (409
 * `template_in_use`) unless `force`; afterwards they show their template as missing.
 */
export async function removeLeadTemplate(ctx: Ctx, actor: Actor, name: string, force = false) {
  const snap = await adminSnap(ctx, actor, "admins manage lead templates");
  if (snap.files[templatePath(name)] === undefined) {
    if (snap.leadTemplates.get(name)?.builtin) throw conflict("template_builtin", `lead template ${name} is the built-in one and cannot be removed; edit it to customise it`, { try: `mue lead-template-edit ${name}` });
    throw notFound("lead template");
  }
  // In the workspace's writer queue, where every project write is checked, committed and projected: the projects read
  // here are the ones using the template when the removal applies, and a project write after it finds the template gone.
  return (await workspace(ctx)).exclusive(async () => {
    const projects = (await templateUsage(ctx, actor, snap)).get(name) ?? [];
    if (projects.length && !force) {
      throw conflict("template_in_use", `lead template ${name} is used by ${projects.length} project${projects.length === 1 ? "" : "s"}: ${projects.join(", ")}`, {
        projects, hint: name === "default" ? "Removing it hands those projects to the built-in default lead." : "Removing it leaves those projects with a missing template.", try: `mue lead-template-remove ${name} --yes`,
      });
    }
    const rev = await apply(ctx, actor, snap, { [templatePath(name)]: null }, `Remove lead template ${name}`, "bad_template");
    return { name, rev, projects };
  });
}

/**
 * Set or clear the installation's leads channel (admins): `leads:` in `ops/installation.yaml`, the file's other keys
 * and comments as written. Activation moves the lead threads that follow it, as for any change of `leads:`.
 */
export async function setLeadsChannel(ctx: Ctx, actor: Actor, channel: string | null) {
  const snap = await adminSnap(ctx, actor, "admins set the leads channel");
  const ref = channel?.trim().replace(/^#/, "") || null;
  const was = snap.files[INSTALLATION] ?? "";
  const doc = parseDocument(was);
  if (!doc.contents) doc.contents = doc.createNode({}) as never;
  // Already so: no draft, and no revision that only reformats the file.
  if (ref ? doc.get("leads") === ref : !doc.has("leads")) return { leads: ref, rev: snap.rev };
  if (ref) doc.set("leads", ref);
  else doc.delete("leads");
  const rev = await apply(ctx, actor, snap, { [INSTALLATION]: doc.toString({ flowCollectionPadding: false }) }, ref ? `Leads channel: ${ref}` : "No leads channel", "bad_leads_channel");
  return { leads: ref, rev };
}
