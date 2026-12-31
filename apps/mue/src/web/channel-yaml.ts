// Edits to a channel.yaml from the channel page (workflows, webhook mode) and the flow canvas. Comments and other keys
// are kept; the result goes through a configuration draft like any other edit.
import { Document, isSeq } from "yaml";
import { joinPath } from "../domain/config.ts";
import { edit, relativeChannel, unpadLists } from "../domain/yaml-edit.ts";

export { edit, relativeChannel, unpadLists };

export interface WorkflowSpec {
  id: string;
  title: string;
  body: string;
  cron: string | string[];
  tz: string;
  catch_up?: string | null;
  enabled: boolean;
  /** A swarm its run may start (an installation-admin key): shown, never edited here. */
  swarm?: { owner: string; limit: number; max_running?: number } | null;
}

export type HookAuth = "standard-webhooks" | "secret-url-only" | "none";

const SCHEDULES = ["ops", "schedules"];

function indexOf(doc: Document, id: string): number {
  const seq = doc.getIn(SCHEDULES, true);
  if (!isSeq(seq)) return -1;
  return (doc.getIn(SCHEDULES) as { toJSON(): { id?: string }[] }).toJSON().findIndex((s) => s.id === id);
}

function plain(w: WorkflowSpec): Record<string, unknown> {
  return {
    id: w.id, title: w.title, ...(w.body.trim() ? { body: w.body } : {}), cron: w.cron, tz: w.tz,
    ...(w.catch_up ? { catch_up: w.catch_up } : {}), ...(w.enabled ? {} : { enabled: false }),
  };
}

/** Add a workflow, or replace the one with the same id (its `swarm:` block kept: the editor does not show it). */
export function upsertWorkflow(source: string, w: WorkflowSpec): string {
  return edit(source, (doc) => {
    const i = indexOf(doc, w.id);
    const swarm = i >= 0 ? (doc.getIn(SCHEDULES) as { toJSON(): { swarm?: unknown }[] }).toJSON()[i]?.swarm : undefined;
    if (i >= 0) doc.setIn([...SCHEDULES, i], doc.createNode({ ...plain(w), ...(swarm ? { swarm } : {}) }));
    else if (isSeq(doc.getIn(SCHEDULES, true))) doc.addIn(SCHEDULES, doc.createNode(plain(w)));
    else doc.setIn(SCHEDULES, doc.createNode([plain(w)]));
  });
}

export function removeWorkflow(source: string, id: string): string {
  return edit(source, (doc) => {
    const i = indexOf(doc, id);
    if (i < 0) return;
    doc.deleteIn([...SCHEDULES, i]);
    const seq = doc.getIn(SCHEDULES, true);
    if (isSeq(seq) && !seq.items.length) doc.deleteIn(SCHEDULES);
  });
}

export function setWorkflowEnabled(source: string, id: string, enabled: boolean): string {
  return edit(source, (doc) => {
    const i = indexOf(doc, id);
    if (i < 0) return;
    if (enabled) doc.deleteIn([...SCHEDULES, i, "enabled"]);
    else doc.setIn([...SCHEDULES, i, "enabled"], false);
  });
}

/** Pause or resume dispatch: `ops.paused`, and nothing else in the file. */
export function setPaused(source: string, paused: boolean): string {
  return edit(source, (doc) => doc.setIn(["ops", "paused"], paused));
}

/** null turns webhooks off for the channel. */
export function setHookAuth(source: string, auth: HookAuth | null): string {
  return edit(source, (doc) => {
    if (auth) doc.setIn(["ops", "hooks"], doc.createNode({ auth }));
    else doc.deleteIn(["ops", "hooks"]);
  });
}

/** A new workflow id from its title, unique in the channel. */
export function workflowId(title: string, taken: string[]): string {
  const base = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "workflow";
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

// ---- The flow canvas's channel edits ----

/** `options`: what the model takes beside the effort. */
export interface RunEdit { adapter: string; workspace: string; provider: string; model: string; effort?: string; options?: Readonly<Record<string, string | number | boolean>>; worktree?: boolean; runtime_mode?: string; /** Shown, never edited here. */ environment?: string }
export type ExitKind = "settle" | "wait" | "fail";

/** One channel's pending edits from the flow canvas; only the keys present are written. */
export interface ChannelEdit {
  title?: string;
  description?: string;
  run?: RunEdit;
  /** process.prompt, relative to the channel file (set when the channel gets its own prompt file). */
  prompt?: string;
  workers?: string[];
  dispatch?: "auto" | "manual" | "off";
  paused?: boolean;
  /** null removes the limit. */
  max_concurrent?: number | null;
  /** null removes the wrapper cap. */
  hard_concurrency?: number | null;
  /** Exit descriptions, new exits, and channels an exit now starts a thread in (relative refs). */
  exits?: Record<string, { description?: string; kind?: ExitKind; add?: string[] }>;
}

/** Apply a flow-canvas edit to a channel.yaml. Comments and untouched keys stay; a value inherited from a
 *  base or the parent becomes this channel's own once written. */
export function editChannel(source: string, e: ChannelEdit): string {
  return unpadLists(edit(source, (doc) => {
    const text = (path: string[], v: string | undefined) => { if (v === undefined) return; if (v.trim()) doc.setIn(path, v.trim()); else doc.deleteIn(path); };
    text(["title"], e.title);
    text(["description"], e.description);
    if (e.run) {
      const r = e.run;
      doc.setIn(["process", "run"], doc.createNode({
        adapter: r.adapter, workspace: r.workspace, provider: r.provider, model: r.model,
        ...(r.effort ? { effort: r.effort } : {}), ...(Object.keys(r.options ?? {}).length ? { options: r.options } : {}), ...(r.worktree ? { worktree: true } : {}), ...(r.runtime_mode ? { runtime_mode: r.runtime_mode } : {}), ...(r.environment ? { environment: r.environment } : {}),
      }, { flow: true }));
    }
    if (e.prompt !== undefined) doc.setIn(["process", "prompt"], e.prompt);
    if (e.workers) doc.setIn(["access", "grants", "work"], doc.createNode(e.workers, { flow: true }));
    if (e.dispatch) doc.setIn(["ops", "dispatch"], e.dispatch);
    if (e.paused !== undefined) doc.setIn(["ops", "paused"], e.paused);
    if (e.max_concurrent !== undefined) {
      if (e.max_concurrent === null) doc.deleteIn(["ops", "max_concurrent"]);
      else doc.setIn(["ops", "max_concurrent"], e.max_concurrent);
    }
    if (e.hard_concurrency !== undefined) {
      if (e.hard_concurrency === null) doc.deleteIn(["ops", "hard_concurrency"]);
      else doc.setIn(["ops", "hard_concurrency"], e.hard_concurrency);
    }
    for (const [name, x] of Object.entries(e.exits ?? {})) {
      const at = ["process", "exits", name];
      if (!doc.hasIn(at)) doc.setIn(at, doc.createNode({ kind: x.kind ?? "settle" }));
      else if (x.kind) doc.setIn([...at, "kind"], x.kind);
      text([...at, "description"], x.description);
      for (const channel of x.add ?? []) {
        const list = doc.getIn([...at, "create"]) as { toJSON(): { channel?: string }[] } | undefined;
        if (list?.toJSON().some((s) => s.channel === channel)) continue;
        if (isSeq(doc.getIn([...at, "create"], true))) doc.addIn([...at, "create"], doc.createNode({ channel }, { flow: true }));
        else doc.setIn([...at, "create"], doc.createNode([doc.createNode({ channel }, { flow: true })]));
      }
    }
  }, { lineWidth: 0 })); // one-line flow maps, as hand-written files have them
}

// ---- New steps from the flow canvas ----

/** What a new step is: an agent runs it, people work it, or it is only a place to talk. */
export type NewStepKind = "agent" | "people" | "code" | "conversation";

/** A new channel's directory name from its title, unique among its siblings. */
export function channelSlug(title: string, taken: readonly string[]): string {
  const base = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "step";
  let slug = base;
  for (let n = 2; taken.includes(slug); n++) slug = `${base}-${n}`;
  return slug;
}

/**
 * A new channel file. Agent, people and code steps start with one `done` exit so work can be handed on from them.
 * A code step runs `run.ts` beside it and sends its failures to `onError`.
 */
export function newChannelFile(s: { id: string; title: string; description?: string; kind: NewStepKind; run?: RunEdit; onError?: string }): string {
  const doc = new Document({ schema: 1, id: s.id, title: s.title.trim(), ...(s.description?.trim() ? { description: s.description.trim() } : {}) });
  if (s.kind !== "conversation") {
    if (s.kind === "agent") {
      if (!s.run) throw new Error("An agent step needs a model.");
      const r = s.run;
      doc.setIn(["process", "run"], doc.createNode({
        adapter: r.adapter, workspace: r.workspace, provider: r.provider, model: r.model,
        ...(r.effort ? { effort: r.effort } : {}), ...(r.worktree ? { worktree: true } : {}), ...(r.runtime_mode ? { runtime_mode: r.runtime_mode } : {}),
      }, { flow: true }));
    }
    if (s.kind === "code") {
      if (!s.onError) throw new Error("A code step needs a channel for its failures.");
      doc.setIn(["process", "script"], "run.ts");
      doc.setIn(["process", "on_error"], doc.createNode({ channel: s.onError }, { flow: true }));
    }
    doc.setIn(["process", "exits", "done"], doc.createNode({ kind: "settle", description: "The step is finished; hand the work on." }));
  }
  return doc.toString({ lineWidth: 0 });
}

// ---- Experiments from the flow canvas (ADR 0008) ----

/** One arm as written in a router: `channel` is a reference from the router ("../implement"). */
export interface ArmSpec { id: string; channel: string; weight: number }
export type ExperimentStatus = "running" | "paused" | "concluded";

/** Where a channel reference written in the channel at `from` lands, as a path; `ids` resolves `ch_…` ids. A
 *  `fields.*` value or a reference that escapes the tree lands nowhere (null). */
export function refPath(from: string, ref: string, ids?: (id: string) => string | undefined): string | null {
  if (ref.startsWith("fields.")) return null;
  if (ref.startsWith("ch_")) return ids?.(ref) ?? null;
  try {
    return ref.startsWith("/") ? joinPath("", ref) : ref.startsWith(".") ? joinPath(from, ref) : ref;
  } catch {
    return null;
  }
}

/** A new experiment router: it only routes, so it has no exits, run or prompt of its own. */
export function newRouterFile(s: { id: string; title: string; description?: string; salt?: string; arms: ArmSpec[]; to: string }): string {
  const doc = new Document({ schema: 1, id: s.id, title: s.title.trim(), ...(s.description?.trim() ? { description: s.description.trim() } : {}) });
  doc.setIn(["process", "experiment"], doc.createNode({
    salt: s.salt ?? "v1",
    arms: s.arms.map((a) => doc.createNode({ id: a.id, channel: a.channel, weight: a.weight }, { flow: true })),
    out: doc.createNode({ to: s.to }, { flow: true }),
    status: "running",
  }));
  return doc.toString({ lineWidth: 0 });
}

/**
 * Point the successors written in this channel's own file that land on a path `match` accepts at `ref` instead:
 * every exit's, or only `exit`'s. `n` is how many changed; 0 when the route is not in this file (a base sets it,
 * or it names its target in a way this cannot follow).
 */
export function retarget(source: string, at: string, match: (path: string) => boolean, ref: string, o: { exit?: string; ids?: (id: string) => string | undefined } = {}): { text: string; n: number } {
  let n = 0;
  const text = unpadLists(edit(source, (doc) => {
    const exits = (doc.getIn(["process", "exits"]) as { toJSON(): Record<string, { create?: { channel?: unknown }[] } | null> } | undefined)?.toJSON() ?? {};
    for (const [name, e] of Object.entries(exits)) {
      if (o.exit && name !== o.exit) continue;
      (e?.create ?? []).forEach((s, i) => {
        const p = typeof s?.channel === "string" ? refPath(at, s.channel, o.ids) : null;
        if (p === null || !match(p) || s.channel === ref) return;
        doc.setIn(["process", "exits", name, "create", i, "channel"], ref);
        n++;
      });
    }
  }, { lineWidth: 0 }));
  return { text: n ? text : source, n };
}

/**
 * End an arm at the experiment's out label with this channel's exit `exit`: its successor into `to` (out.to) now names
 * the label instead; an exit with no successor gets one into the label (and is created, as `settle`, if new). An exit
 * that only routes elsewhere is refused: a successor added beside its route would fork every thread leaving by it.
 */
export function wireOut(source: string, at: string, exit: string, to: string, router: string, ids?: (id: string) => string | undefined): string {
  const label = `${relativeChannel(at, router)}/out`;
  const r = retarget(source, at, (p) => p === to, label, { exit, ...(ids ? { ids } : {}) });
  if (r.n) return r.text;
  return unpadLists(edit(source, (doc) => {
    const path = ["process", "exits", exit];
    if (!doc.hasIn(path)) doc.setIn(path, doc.createNode({ kind: "settle" }));
    const list = (doc.getIn([...path, "create"]) as { toJSON(): { channel?: string }[] } | undefined)?.toJSON() ?? [];
    if (list.some((s) => typeof s.channel === "string" && refPath(at, s.channel, ids) === `${router}/out`)) return;
    if (list.length) throw new Error(`#${at}'s exit ${exit.replace(/_/g, " ")} already routes elsewhere: end the arm with an exit that has no route yet, or a new exit.`);
    doc.setIn([...path, "create"], doc.createNode([doc.createNode({ channel: label }, { flow: true })]));
  }, { lineWidth: 0 }));
}

/** Send every route through this router's out label straight to `to` (out.to) again. */
export function unwireOut(source: string, at: string, router: string, to: string): string {
  return retarget(source, at, (p) => p === `${router}/out`, relativeChannel(at, to)).text;
}

/** Edit a router's experiment: weights by arm, status (a winner only while concluded), salt, arms added and removed. */
export interface ExperimentEdit { weights?: Record<string, number>; status?: ExperimentStatus; winner?: string | null; salt?: string; add?: ArmSpec[]; remove?: string[] }

export function editExperiment(source: string, e: ExperimentEdit): string {
  return unpadLists(edit(source, (doc) => {
    const X = ["process", "experiment"];
    if (!doc.hasIn(X)) throw new Error("This channel is not an experiment.");
    const ids = () => ((doc.getIn([...X, "arms"]) as { toJSON(): { id?: string }[] } | undefined)?.toJSON() ?? []).map((a) => a.id);
    for (const id of e.remove ?? []) { const i = ids().indexOf(id); if (i >= 0) doc.deleteIn([...X, "arms", i]); }
    for (const a of e.add ?? []) doc.addIn([...X, "arms"], doc.createNode({ id: a.id, channel: a.channel, weight: a.weight }, { flow: true }));
    for (const [id, w] of Object.entries(e.weights ?? {})) { const i = ids().indexOf(id); if (i >= 0) doc.setIn([...X, "arms", i, "weight"], w); }
    if (e.salt !== undefined) doc.setIn([...X, "salt"], e.salt);
    if (e.status) doc.setIn([...X, "status"], e.status);
    if (e.status && e.status !== "concluded") doc.deleteIn([...X, "winner"]);
    else if (e.winner) doc.setIn([...X, "winner"], e.winner);
  }, { lineWidth: 0 }));
}

/** The experiment panel's arm edits. Every arm's weight, saved or added, lives in `weights` alone, so what the panel
 *  shows, what the slider and inputs change and what the save writes cannot disagree. */
export interface ArmEdits { weights: Readonly<Record<string, number>>; removed: readonly string[]; added: readonly { id: string; channel: string }[] }

/** The arms after the edits, in order, each with its weight: the kept arms, then the added ones. */
export function armWeights(saved: readonly { id: string; weight: number }[], e: ArmEdits): { id: string; weight: number }[] {
  return [
    ...saved.filter((a) => !e.removed.includes(a.id)).map((a) => ({ id: a.id, weight: e.weights[a.id] ?? a.weight })),
    ...e.added.map((a) => ({ id: a.id, weight: e.weights[a.id] ?? 0 })),
  ];
}

/** The same edits as the router change `editExperiment` makes: a kept arm's weight once, an added arm with its own. */
export function armsEdit(saved: readonly { id: string }[], e: ArmEdits): Pick<ExperimentEdit, "weights" | "remove" | "add"> {
  const reweighed = saved.filter((a) => !e.removed.includes(a.id) && e.weights[a.id] !== undefined);
  return {
    ...(reweighed.length ? { weights: Object.fromEntries(reweighed.map((a) => [a.id, e.weights[a.id]!])) } : {}),
    remove: [...e.removed],
    add: e.added.map((a) => ({ id: a.id, channel: a.channel, weight: e.weights[a.id] ?? 0 })),
  };
}

/** The next free arm id: a, b, c… */
export function nextArmId(taken: readonly string[]): string {
  for (let i = 0; ; i++) {
    const id = i < 26 ? String.fromCharCode(97 + i) : `arm${i + 1}`;
    if (!taken.includes(id)) return id;
  }
}

/** One exit's routes: the channels it starts, and (`new_lineage`) those it only starts as a new lineage. */
export interface ExitRoutes { targets: readonly string[]; new_lineage?: readonly string[] }
/** The routes the canvas knows: each channel's file and the channels its exits start. */
export type RouteMap = ReadonlyMap<string, { file: string; exits: readonly ExitRoutes[] }>;

/** The channels an exit's lineage goes on to: its targets but those it only starts as a new lineage. */
export const sameLineage = (x: ExitRoutes) => x.targets.filter((t) => !x.new_lineage?.includes(t));

/** The channels a lineage entered at `entry` reaches over `routes`, stopping at `stop`: the compiler's arm channel
 *  set, so new_lineage and from_task routes are not followed. */
export function reach(routes: RouteMap, entry: string, stop: ReadonlySet<string>): string[] {
  const seen = new Set([entry]);
  const todo = [entry];
  while (todo.length) {
    for (const x of routes.get(todo.pop()!)?.exits ?? []) for (const t of sameLineage(x)) {
      if (seen.has(t) || stop.has(t)) continue;
      seen.add(t);
      todo.push(t);
    }
  }
  return [...seen];
}

/** One exit and where it leads (`to`: null for an exit with no route yet). */
export interface ExitRef { channel: string; exit: string; to: string | null }

/** The exits an arm entered at `entry` can end with, one per route the lineage goes on by (and one for an exit with
 *  no route). A route that only starts a new lineage cannot end the arm, as the compiler's arm channel set says. */
export function endings(routes: ReadonlyMap<string, { file: string; exits: readonly (ExitRoutes & { name: string })[] }>, entry: string, stop: ReadonlySet<string>): ExitRef[] {
  return reach(routes, entry, stop).flatMap((c) => (routes.get(c)?.exits ?? []).flatMap((x): ExitRef[] => (x.targets.length ? sameLineage(x).map((to) => ({ channel: c, exit: x.name, to })) : [{ channel: c, exit: x.name, to: null }])));
}

/**
 * The out-label edits of one arms save on the router at `router` (paths; `path` maps ids to paths): each added arm's
 * ending exit is wired to out, and each removed arm's exits into out (`outFrom`: the channels that have one) go
 * straight to `to` again, unless an arm left after the save, kept or added (`left`: their entries), also passes there.
 * Edits land in `files` through `read`; returns the channels touched.
 */
export async function rewireArms(o: {
  routes: RouteMap; stop: ReadonlySet<string>; path: (id: string) => string; ids?: (id: string) => string | undefined;
  router: string; to: string; outFrom: readonly string[];
  left: readonly string[]; removed: readonly string[]; added: readonly { channel: string; exit: string }[];
  files: Record<string, string | null>; read: (file: string) => Promise<string>;
}): Promise<string[]> {
  const touched: string[] = [];
  const file = (id: string) => o.routes.get(id)!.file;
  for (const a of o.added) {
    o.files[file(a.channel)] = wireOut(await o.read(file(a.channel)), o.path(a.channel), a.exit, o.to, o.router, o.ids);
    touched.push(a.channel);
  }
  const shared = new Set(o.left.flatMap((e) => reach(o.routes, e, o.stop)));
  const gone = new Set(o.removed.flatMap((e) => reach(o.routes, e, o.stop)));
  for (const c of o.outFrom.filter((c) => gone.has(c) && !shared.has(c))) {
    o.files[file(c)] = unwireOut(await o.read(file(c)), o.path(c), o.router, o.to);
    touched.push(c);
  }
  return touched;
}
