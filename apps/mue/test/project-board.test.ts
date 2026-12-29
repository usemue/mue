import { expect, test } from "bun:test";
import { isDirty, projectChanges } from "../src/web/edit-drafts.ts";
import { boardColumns, goalSummary, leadChoices, leavesProjectView, newProjectGate, projectFields, projectHref, projectSlug, projectView, severalParents, type BoardThread } from "../src/web/project-board.ts";

const t = (id: string, state: string): BoardThread => ({ id, title: id, state, channel_path: "eng", updated_at: "2026-11-16T00:00:00Z", claim: null });

test("the board puts tagged threads in working, open and done; failed leads the open column; order is kept", () => {
  const cols = boardColumns([t("a", "ready"), t("b", "claimed"), t("c", "settled"), t("d", "failed"), t("e", "waiting"), t("f", "cancelled"), t("g", "ready"), t("h", "blocked"), t("i", "something-new")]);
  expect(cols.map((c) => [c.key, c.title, c.threads.map((x) => x.id)])).toEqual([
    ["working", "Working", ["b"]],
    ["open", "Open", ["d", "a", "e", "g", "h", "i"]],
    ["done", "Done", ["c", "f"]],
  ]);
  expect(boardColumns([]).every((c) => c.threads.length === 0)).toBe(true);
});

test("the lead picker lists the members lead-options accepts, not suspended, agents first", () => {
  const m = (handle: string, kind: string, suspended = false) => ({ handle, name: handle, kind, suspended });
  expect(leadChoices([m("zed", "human"), m("claude", "agent"), m("ada", "human"), m("old", "agent", true), m("bot", "agent")]).map((x) => x.handle))
    .toEqual(["bot", "claude", "ada", "zed"]);
});

test("the Edit project form reads project.yaml's keys as text, and sends only what changed", () => {
  const f = projectFields("# note\ntitle: Alpha\nowner: '@mia'\nlead: rep1\ngoal: |\n  Ship.\nfeed_every: 10m\nchannel: dev\nparent: 3\n");
  expect(f).toEqual({ title: "Alpha", goal: "Ship.\n", lead: "rep1", lead_template: "", lead_channel: "", parent: "", lead_prompt: "", lead_model: "", lead_effort: "", lead_run: "", lead_workspace: "", feed_every: "10m" });
  expect(projectFields("- not a map\n").title).toBe("");
  expect(projectFields(": broken: [").title).toBe("");
  const d = { kind: "edit-project" as const, slug: "alpha", rev: 3, base: f, fields: { ...f, title: "Beta", lead: "", feed_every: "10m ", lead_channel: "squad" } };
  expect(projectChanges(d)).toEqual({ title: "Beta", lead: null, lead_channel: "squad" });
  expect(isDirty(d)).toBe(true);
  expect(isDirty({ ...d, fields: { ...f, goal: "Ship." } })).toBe(false);
  // Only a handle loses its leading @: free text that starts with one round-trips verbatim.
  const at = projectFields(`title: '@ada title'
owner: '@mia'
lead: '@rep1'
goal: |
  @ada ships it.
lead_prompt: |
  @ada reviews.
lead_model: '@m'
lead_effort: '@e'
lead_template: '@t'
lead_channel: '@c'
parent: '@p'
feed_every: '@f'
`);
  expect(at).toEqual({ title: "@ada title", goal: "@ada ships it.\n", lead: "rep1", lead_template: "@t", lead_channel: "@c", parent: "@p", lead_prompt: "@ada reviews.\n", lead_model: "@m", lead_effort: "@e", lead_run: "", lead_workspace: "", feed_every: "@f" });
  expect(projectChanges({ kind: "edit-project", slug: "alpha", rev: 3, base: at, fields: { ...at, goal: "@ada ships it today.", lead_prompt: "@bea reviews." } }))
    .toEqual({ goal: "@ada ships it today.", lead_prompt: "@bea reviews." });
  // The lead's run is one map in the file, a run key and a workspace in the form.
  const run = projectFields("title: A\nlead_run: { adapter: t3code, provider: antigravity, model: gemini-4-neon, workspace: web }\n");
  expect([run.lead_run, run.lead_workspace]).toEqual(["antigravity:gemini-4-neon:default", "web"]);
  const sends = (fields: Partial<typeof run>, base = run) => projectChanges({ kind: "edit-project", slug: "a", rev: 1, base, fields: { ...base, ...fields } });
  expect(sends({})).toEqual({});
  expect(sends({ lead_run: "codex:gpt-6.1-sol:high" })).toEqual({ lead_run: { adapter: "t3code", provider: "codex", model: "gpt-6.1-sol", effort: "high", workspace: "web" } });
  expect(sends({ lead_workspace: "" })).toEqual({ lead_run: { adapter: "t3code", provider: "antigravity", model: "gemini-4-neon", effort: "default" } });
  expect(sends({ lead_run: " " })).toEqual({ lead_run: null });
  expect(sends({ lead_run: "opus" })).toEqual({ lead_run: "opus" });
  expect(sends({ lead_workspace: "web" }, at)).toEqual({});
});

test("a project's short name and its goal summary", () => {
  expect(projectSlug("  Improve Security: Q4! ")).toBe("improve-security-q4");
  expect(projectSlug("Été")).toBe("t");
  expect(goalSummary("\n  Harden the login flow.  \nDone when audited.\n")).toBe("Harden the login flow.");
  expect(goalSummary(null)).toBe("");
});

test("a project shows the lead view unless the URL asks for the plan, or it has a plan and no lead thread", () => {
  const withLead = { hasPlan: true, leadThread: true }, planOnly = { hasPlan: true, leadThread: false }, noPlan = { hasPlan: false, leadThread: false };
  expect([undefined, "lead", "plan", "junk"].map((tab) => projectView(tab, withLead))).toEqual(["lead", "lead", "plan", "lead"]);
  expect([undefined, "lead", "plan", "junk"].map((tab) => projectView(tab, planOnly))).toEqual(["plan", "lead", "plan", "plan"]);
  expect([undefined, "lead", "plan"].map((tab) => projectView(tab, noPlan))).toEqual(["lead", "lead", "lead"]);
});

test("a draft on the project page is left by a change of page, project or resolved view, not by other query changes", () => {
  const url = (s: string) => new URL(s, "http://mue.test");
  const leaves = (to: string, from: string, project = { hasPlan: true, leadThread: true }) => leavesProjectView(url(to), url(from), (tab) => projectView(tab, project));
  expect(leaves("/projects?p=alpha&tab=plan", "/projects?p=alpha")).toBe(true);
  expect(leaves("/projects?p=alpha", "/projects?p=alpha&tab=plan")).toBe(true);
  expect(leaves("/projects?p=alpha&tab=lead", "/projects?p=alpha")).toBe(false);
  // With a plan and no lead thread, a missing tab is the plan view: dropping or adding ?tab=plan stays put.
  expect(leaves("/projects?p=alpha", "/projects?p=alpha&tab=plan", { hasPlan: true, leadThread: false })).toBe(false);
  expect(leaves("/projects?p=alpha&tab=lead", "/projects?p=alpha", { hasPlan: true, leadThread: false })).toBe(true);
  expect(leaves("/projects?p=beta&tab=plan", "/projects?p=alpha&tab=plan")).toBe(true);
  expect(leaves("/projects", "/projects?p=alpha")).toBe(true);
  expect(leaves("/docs?p=alpha&tab=plan", "/projects?p=alpha&tab=plan")).toBe(true);
  expect(leaves("/projects?p=alpha&tab=plan&x=1", "/projects?p=alpha&tab=plan")).toBe(false);
});

test("an open plan editor (?edit=plan) holds the plan view, even with an empty plan and no channel", () => {
  const empty = { hasPlan: false, leadThread: false }, withLead = { hasPlan: true, leadThread: true };
  expect(projectView(undefined, empty, { editing: true })).toBe("plan");
  expect(projectView("lead", withLead, { editing: true })).toBe("plan");
  // Without the editor the v1 rule is unchanged.
  expect(projectView(undefined, withLead, { editing: false })).toBe("lead");
  expect(projectView(undefined, empty)).toBe("lead");
});

test("opening or closing the plan editor leaves the view; unrelated parameters do not", () => {
  const url = (s: string) => new URL(s, "http://mue.test");
  const project = { hasPlan: true, leadThread: true };
  const view = (tab: string | undefined, editing: boolean) => projectView(tab, project, { editing });
  const leaves = (to: string, from: string) => leavesProjectView(url(to), url(from), view);
  expect(leaves("/projects?p=alpha&tab=plan&edit=plan", "/projects?p=alpha&tab=plan")).toBe(true);
  expect(leaves("/projects?p=alpha&tab=plan", "/projects?p=alpha&tab=plan&edit=plan")).toBe(true);
  expect(leaves("/projects?p=alpha&tab=plan&edit=plan&x=1", "/projects?p=alpha&tab=plan&edit=plan")).toBe(false);
  // The editor holds the plan view even when the plan empties: dropping ?tab= under it does not leave.
  const emptied = (tab: string | undefined, editing: boolean) => projectView(tab, { hasPlan: false, leadThread: true }, { editing });
  expect(leavesProjectView(url("/projects?p=alpha&edit=plan"), url("/projects?p=alpha&tab=plan&edit=plan"), emptied)).toBe(false);
});

test("project links never carry an open editor to another project or view", () => {
  const editing = { p: "alpha", tab: "plan" };
  expect(projectHref(editing, { p: "beta" })).toBe("/projects?p=beta");
  expect(projectHref(editing, { tab: "lead" })).toBe("/projects?p=alpha&tab=lead");
  expect(projectHref(editing, { tab: "plan" })).toBe("/projects?p=alpha&tab=plan");
  expect(projectHref({ p: "alpha" }, { tab: "plan", edit: "plan" })).toBe("/projects?p=alpha&tab=plan&edit=plan");
  expect(projectHref(editing, { p: "alpha" })).toBe("/projects?p=alpha&tab=plan");
  expect(projectHref(editing, { p: "" })).toBe("/projects");
  expect(projectHref({}, { p: "new-one" })).toBe("/projects?p=new-one");
  // The Edit project form, opened at a field.
  expect(projectHref({ p: "alpha", tab: "lead" }, { edit: "project", field: "lead" })).toBe("/projects?p=alpha&tab=lead&edit=project&field=lead");
  expect(projectHref({ p: "alpha", tab: "lead" }, { edit: "plan", field: "lead" })).toBe("/projects?p=alpha&tab=lead&edit=plan");
});

test("newProjectGate: a goal alone starts a project; a lead channel is asked for only once a lead is chosen (QA-219-01)", () => {
  // Bob: may create projects, but holds no post grant in any lead channel: the form shows, with no lead pickers.
  const bob = { edit: true, leads: { allowed: false }, channels: [] };
  expect(newProjectGate(bob, { lead: "" })).toEqual({ blocked: false, leads: false, channelNeeded: false });
  // With a channel of their own, a chosen lead needs it picked; no lead needs nothing.
  const mgr = { edit: true, leads: { allowed: false }, channels: [{ path: "dev/leads" }] };
  expect(newProjectGate(mgr, { lead: "claude" })).toEqual({ blocked: false, leads: true, channelNeeded: true });
  expect(newProjectGate(mgr, { lead: "" })).toEqual({ blocked: false, leads: true, channelNeeded: false });
  // The installation's leads channel, where they may make a lead, is the default.
  expect(newProjectGate({ edit: true, leads: { allowed: true }, channels: [] }, { lead: "claude" })).toEqual({ blocked: false, leads: true, channelNeeded: false });
  // No edit: no form. Loading: nothing blocked yet.
  expect(newProjectGate({ edit: false, leads: null, channels: [] }, { lead: "" }).blocked).toBe(true);
  expect(newProjectGate(undefined, { lead: "" })).toEqual({ blocked: false, leads: true, channelNeeded: false });
});

test("the form's one parent: a slug or a list of one; several are shown apart (ADR 0025)", () => {
  expect(projectFields("title: A\nparent: meta\n").parent).toBe("meta");
  expect(projectFields("title: A\nparent: [meta]\n").parent).toBe("meta");
  expect(severalParents("title: A\nparent: [meta]\n")).toBeNull();
  expect(severalParents("title: A\nparent: [meta, support]\n")).toEqual(["meta", "support"]);
  expect(severalParents(": broken: [")).toBeNull();
});
