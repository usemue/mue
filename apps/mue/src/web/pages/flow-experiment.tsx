// The flow canvas's A/B tests (ADR 0008): starting one from a route, the experiment's own panel (weights, status,
// salt, arms, results) and ending it. Every save is one configuration draft over every file it touches: merged at
// once when you may, otherwise proposed to an admin. An arm that does not reach out yet cannot be saved (the
// configuration would not compile), so the canvas shows it as a dashed route still to connect.
import { A } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { api, ApiError, problemText } from "../api.ts";
import { armsEdit, armWeights, channelSlug, editExperiment, endings, newRouterFile, nextArmId, relativeChannel, retarget, rewireArms, unwireOut, wireOut, type ExitRef, type ExperimentStatus } from "../channel-yaml.ts";
import { counterId, type ExitEdge, type Point } from "../flow-layout.ts";
import { Icon } from "../icons.tsx";
import { saveDraft } from "../save-draft.ts";
import type { ChannelRow } from "../store.ts";
import type { Design } from "./flow-inspector.tsx";

export interface XpArm { id: string; channel: string | null; weight: number; n: number | null }
/** An experiment as the flow view gives it: `channel`, `to` are null for a channel you cannot see; counts are null
 *  unless you may read its report. */
export interface FlowXp { id: string; path: string; salt: string; status: ExperimentStatus; winner: string | null; to: string | null; arms: XpArm[]; out_n: number | null }

/** An arm's name on the canvas: A, B… for one-letter ids, the id otherwise. */
export const armName = (id: string) => (id.length === 1 ? id.toUpperCase() : id);
/** Each weight's share of the total, in whole percent. */
export const shares = (arms: readonly { weight: number }[]) => {
  const total = arms.reduce((s, a) => s + (a.weight > 0 ? a.weight : 0), 0);
  return arms.map((a) => (total > 0 && a.weight > 0 ? Math.round((a.weight / total) * 100) : 0));
};
const exitLabel = (name: string) => name.replace(/_/g, " ");
const parentPath = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
/** Keeps password managers from offering to fill names here. */
const NO_AUTOFILL = { autocomplete: "off", "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "", "data-form-type": "other" } as const;

/** What the forms read from the canvas. */
export interface XpContext {
  rows: Map<string, ChannelRow>;
  design: Map<string, Design>;
  /** Whether a draft touching these channels is merged at once (else it is proposed). */
  mayMerge: (channels: string[]) => boolean;
}

const refKey = (r: ExitRef) => `${r.channel}:${r.exit}:${r.to ?? ""}`;

/** The exits that can end an arm at out: one with no route yet, or its route to out.to (which then goes through the
 *  label). An exit routing elsewhere is not offered: wiring it would fork every thread leaving by it (`wireOut`). */
export const outEndings = (refs: ExitRef[], to: string | null | undefined) => refs.filter((r) => !r.to || (!!to && r.to === to));

/**
 * Reads each configuration file once, every one at the first read's revision; edits to the same file in one save
 * apply in turn. The draft is based on that revision (`base`), so an edit merged since to a file it touches is a
 * 409 draft_conflict at merge, never silently overwritten.
 */
function fileSet() {
  const files: Record<string, string | null> = {};
  let base: string | undefined;
  const read = async (file: string) => {
    if (typeof files[file] === "string") return files[file]!;
    const r = await api<{ text: string; rev: string }>("config.file", {}, undefined, { path: file, ...(base ? { rev: base } : {}) });
    base ??= r.rev;
    return r.text;
  };
  return { files, read, base: () => base };
}
const inheritedRoute = (path: string, exit: string, to: string) =>
  new Error(`#${path}'s exit ${exitLabel(exit)} to #${to} is set by a base file, not by #${path} itself: change it in Configuration.`);

// ---- Starting a test from a route ----

/** A popover at `at` (beside the click), moved back inside the canvas when it would run off it, also as it grows. */
function placed(at: () => Point) {
  const [el, setEl] = createSignal<HTMLElement>();
  const [size, setSize] = createSignal({ w: 0, h: 0, W: Infinity, H: Infinity });
  createEffect(() => {
    const e = el();
    if (!e) return;
    const measure = () => { const p = e.offsetParent as HTMLElement | null; setSize({ w: e.offsetWidth, h: e.offsetHeight, W: p?.clientWidth ?? innerWidth, H: p?.clientHeight ?? innerHeight }); };
    const ro = new ResizeObserver(measure);
    ro.observe(e);
    if (e.offsetParent) ro.observe(e.offsetParent);
    measure();
    onCleanup(() => ro.disconnect());
  });
  const style = () => {
    const { w, h, W, H } = size(), a = at();
    const x = Math.max(8, Math.min(a.x + 12, W - w - 8)), y = Math.max(8, Math.min(a.y + 12, H - h - 8));
    return { transform: `translate(${x}px, ${y}px)` };
  };
  return { ref: setEl, style };
}

/** What clicking a route's label offers: start an A/B test on it. */
export function RoutePopover(props: { from: ChannelRow; to: ChannelRow; exits: string[]; at: Point; why: string | null; onTest: () => void; onClose: () => void }) {
  let button: HTMLButtonElement | undefined;
  onMount(() => button?.focus());
  const at = placed(() => props.at);
  return (
    <div ref={at.ref} class="flink" role="dialog" aria-label={`Route #${props.from.path} to #${props.to.path}`} style={at.style()}
      on:pointerdown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); props.onClose(); } }}>
      <p class="flink-head"><strong>#{props.from.path}</strong> <Icon name="arrow" /> <strong>#{props.to.path}</strong></p>
      <p class="fi-note">{props.exits.map(exitLabel).join(", ")}</p>
      <Show when={props.why}><p class="fi-note warn">{props.why}</p></Show>
      <div class="flink-actions">
        <button type="button" class="btn ghost small" onClick={props.onClose}>Close</button>
        <button ref={button} type="button" class="btn primary small" disabled={!!props.why} onClick={props.onTest}><Icon name="split" />A/B test this route</button>
      </div>
    </div>
  );
}

/** How an arm other than A ends at out: an exit it has, a new exit on its entry, or not connected yet. */
export type Ending = { kind: "exit"; ref: ExitRef } | { kind: "new"; name: string } | { kind: "none" };
export interface PlanArm { id: string; entry: string | null; weight: number; end: Ending }
/** The test being set up, as the canvas draws it before it is saved. */
export interface AbPlan { from: string; to: string; exit: string; name: string; out: ExitRef | null; arms: PlanArm[] }
/** An arm whose way to out is missing. */
export const unwired = (a: PlanArm, i: number) => i > 0 && !!a.entry && a.end.kind === "none";

/** A new channel id; the browser's own (the server checks it). */
const routerFileOf = (path: string) => `channels/${path}/channel.yaml`;

/**
 * Save a new test: the router as a sibling of the tested step, the source exit pointed at it, arm A's out exit and every
 * other arm's ending pointed at its out label. Create-only: a router name already taken goes to the next free one.
 */
export async function setUpExperiment(plan: AbPlan, ctx: XpContext, newId: () => string): Promise<{ status: "saved" | "proposed"; path: string; id: string }> {
  const row = (id: string) => ctx.rows.get(id)!;
  const from = row(plan.from), to = row(plan.to), out = plan.out!;
  const toPath = row(out.to!).path;
  const ids = (id: string) => ctx.rows.get(id)?.path;
  const parent = parentPath(to.path);
  const siblings = [...ctx.rows.values()].filter((c) => parentPath(c.path) === parent).map((c) => c.path.split("/").pop()!);
  const taken: string[] = [];
  const id = newId();
  for (let n = 0; ; n++) {
    const slug = channelSlug(plan.name, [...siblings, ...taken]);
    const path = parent ? `${parent}/${slug}` : slug;
    const { files, read, base } = fileSet();
    const src = retarget(await read(ctx.design.get(from.id)!.file), from.path, (p) => p === to.path, relativeChannel(from.path, path), { exit: plan.exit, ids });
    if (!src.n) throw inheritedRoute(from.path, plan.exit, to.path);
    files[ctx.design.get(from.id)!.file] = src.text;
    const aFile = ctx.design.get(out.channel)!.file, aPath = row(out.channel).path;
    const a = retarget(await read(aFile), aPath, (p) => p === toPath, `${relativeChannel(aPath, path)}/out`, { exit: out.exit, ids });
    if (!a.n) throw inheritedRoute(aPath, out.exit, toPath);
    files[aFile] = a.text;
    for (const arm of plan.arms.slice(1)) {
      const end = arm.end;
      if (end.kind === "none") throw new Error(`Arm ${armName(arm.id)} does not reach out yet: choose the exit that ends it.`);
      const at = end.kind === "exit" ? end.ref.channel : arm.entry!;
      const file = ctx.design.get(at)!.file;
      files[file] = wireOut(await read(file), row(at).path, end.kind === "exit" ? end.ref.exit : end.name, toPath, path, ids);
    }
    const file = routerFileOf(path);
    files[file] = newRouterFile({
      id, title: plan.name.trim(), description: `A/B test of #${from.path} → #${to.path}`,
      arms: plan.arms.map((x) => ({ id: x.id, channel: relativeChannel(path, row(x.entry!).path), weight: x.weight })), to: relativeChannel(path, toPath),
    });
    const touched = [from.id, out.channel, ...plan.arms.slice(1).map((x) => (x.end.kind === "exit" ? x.end.ref.channel : x.entry!))];
    try {
      const { status } = await saveDraft(files, { title: `Flow: A/B test #${path}`, merge: ctx.mayMerge(touched), base: base(), expect: { [file]: "absent" } });
      return { status, path, id };
    } catch (e) {
      if (!(e instanceof ApiError && e.problem["code"] === "path_exists") || n >= 4) throw e;
      taken.push(slug);
    }
  }
}

/** The A/B form: a name, the arms with their entries and weights, and the route that counts as out. */
export function AbForm(props: {
  ctx: XpContext; from: ChannelRow; to: ChannelRow; exits: string[]; at: Point;
  routers: ReadonlySet<string>;
  onNewStep: (parent: string | null, done: (id: string | null) => void) => void;
  onPlan: (p: AbPlan | null) => void;
  onSave: (p: AbPlan) => Promise<{ status: "saved" | "proposed"; path: string }>;
  onClose: () => void;
}) {
  const base = props.to.path.split("/").pop()!;
  const [name, setName] = createSignal(`${base}-ab`);
  const [exit, setExit] = createSignal(props.exits[0]!);
  // Arm A is the step under test; B starts empty. `end: null` follows the default for its entry.
  const [arms, setArms] = createSignal<{ id: string; entry: string | null; weight: number; end: Ending | null }[]>([
    { id: "a", entry: props.to.id, weight: 50, end: null }, { id: "b", entry: null, weight: 50, end: null },
  ]);
  // Out leads past the test: not back into the tested step or the step routing into it.
  const aOuts = createMemo(() => endings(props.ctx.design, props.to.id, props.routers).filter((r) => r.to && !props.routers.has(r.to) && r.to !== props.to.id && r.to !== props.from.id));
  const [outKey, setOutKey] = createSignal<string | null>(null);
  const out = () => aOuts().find((r) => refKey(r) === outKey()) ?? aOuts().find((r) => r.channel === props.to.id && props.ctx.design.get(r.channel)?.exits.find((x) => x.name === r.exit)?.kind === "settle") ?? aOuts()[0] ?? null;
  const stop = () => new Set([...props.routers, ...(out()?.to ? [out()!.to!] : [])]);
  const options = (entry: string) => outEndings(endings(props.ctx.design, entry, stop()), out()?.to);
  /** Where an arm ends by default: an exit that already goes to out.to, else its entry's first hand-on exit with no route yet. */
  const defaultEnd = (entry: string): Ending => {
    const opts = options(entry);
    const hit = opts.find((r) => r.to && r.to === out()?.to) ?? opts.find((r) => r.channel === entry && props.ctx.design.get(entry)?.exits.find((x) => x.name === r.exit)?.kind === "settle");
    return hit ? { kind: "exit", ref: hit } : { kind: "none" };
  };
  const plan = createMemo((): AbPlan => ({
    from: props.from.id, to: props.to.id, exit: exit(), name: name(), out: out(),
    arms: arms().map((a) => ({ id: a.id, entry: a.entry, weight: a.weight, end: a.end ?? (a.entry ? defaultEnd(a.entry) : { kind: "none" }) })),
  }));
  // The canvas draws the plan as pending routes, the unconnected arms in red.
  createEffect(() => props.onPlan(plan()));
  onCleanup(() => props.onPlan(null));
  const patchArm = (i: number, p: Partial<{ entry: string | null; weight: number; end: Ending | null }>) => setArms((all) => all.map((a, j) => (j === i ? { ...a, ...p } : a)));
  const pct = createMemo(() => shares(arms()));
  const siblings = createMemo(() => [...props.ctx.rows.values()].filter((c) => parentPath(c.path) === parentPath(props.to.path)).map((c) => c.path.split("/").pop()!));
  const routerPath = () => { const slug = channelSlug(name(), siblings()); return parentPath(props.to.path) ? `${parentPath(props.to.path)}/${slug}` : slug; };
  const candidates = createMemo(() => [...props.ctx.rows.values()].filter((c) => !props.routers.has(c.id) && props.ctx.design.get(c.id) && props.ctx.design.get(c.id)!.kind !== "conversation").sort((a, b) => a.path.localeCompare(b.path)));
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [note, setNote] = createSignal("");
  const missing = () => {
    const p = plan();
    if (!p.name.trim()) return "Name the test.";
    if (!p.out) return `#${props.to.path} has no route on to another step to count as out: add one first.`;
    if (p.arms.some((a) => !a.entry)) return `Choose arm ${armName(p.arms.find((a) => !a.entry)!.id)}'s step.`;
    if (new Set(p.arms.map((a) => a.entry)).size < p.arms.length) return "Each arm starts at a different step.";
    if (p.arms.some((a) => !(a.weight > 0))) return "Every weight is more than 0.";
    const loose = p.arms.find(unwired);
    if (loose) return `Arm ${armName(loose.id)} does not reach out yet: choose the exit of #${props.ctx.rows.get(loose.entry!)?.path} that ends it (its route is dashed in red).`;
    const fresh = p.arms.find((a) => a.end.kind === "new" && !/^[a-z][a-z0-9_]*$/.test(a.end.name));
    if (fresh) return "A new exit's name is lower-case words joined by _.";
    return "";
  };
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    if (busy() || missing()) return;
    setBusy(true);
    setErr("");
    try {
      const r = await props.onSave(plan());
      if (r.status === "saved") props.onClose();
      else setNote(`Proposed #${r.path}: an admin approves it from Needs me, then the test starts.`);
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setBusy(false);
    }
  };
  let input: HTMLInputElement | undefined;
  onMount(() => input?.select());
  const at = placed(() => props.at);
  return (
    <form ref={at.ref} class="flink fab" aria-label={`A/B test #${props.from.path} to #${props.to.path}`} style={at.style()}
      on:pointerdown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); props.onClose(); } }} onSubmit={save}>
      <p class="flink-head"><Icon name="split" /><strong>A/B test</strong> #{props.from.path} <Icon name="arrow" /> #{props.to.path}</p>
      <Show when={!note()} fallback={<><p class="fi-note" role="status">{note()}</p><div class="flink-actions"><button type="button" class="btn primary small" onClick={props.onClose}>Close</button></div></>}>
        <label>Name<input ref={input} {...NO_AUTOFILL} value={name()} readOnly={busy()} onInput={(e) => setName(e.currentTarget.value)} /></label>
        <Show when={props.exits.length > 1}>
          <label>Route tested
            <select value={exit()} onChange={(e) => setExit(e.currentTarget.value)}>
              <For each={props.exits}>{(x) => <option value={x}>{exitLabel(x)}</option>}</For>
            </select>
          </label>
        </Show>
        <label>Out: the route that ends arm A
          <select value={out() ? refKey(out()!) : ""} onChange={(e) => setOutKey(e.currentTarget.value)}>
            <Show when={!aOuts().length}><option value="">No route on from #{props.to.path}</option></Show>
            <For each={aOuts()}>{(r) => <option value={refKey(r)}>#{props.ctx.rows.get(r.channel)?.path} · {exitLabel(r.exit)} → #{props.ctx.rows.get(r.to!)?.path}</option>}</For>
          </select>
        </label>
        <p class="fi-note">Each arm ends where it reaches out; the thread then goes on to <code>#{out()?.to ? props.ctx.rows.get(out()!.to!)?.path : "…"}</code>.</p>

        <fieldset class="fab-arms">
          <legend>Arms</legend>
          <For each={arms()}>{(a, i) => {
            const p = () => plan().arms[i()]!;
            return (
              <div class="fab-arm" classList={{ loose: unwired(p(), i()) }}>
                <div class="fab-arm-head">
                  <span class="fab-arm-id">{armName(a.id)}</span>
                  <Show when={i() > 0} fallback={<span class="fab-arm-step">#{props.to.path} <span class="muted">(today's route)</span></span>}>
                    <select aria-label={`Arm ${armName(a.id)}'s step`} onChange={(e) => {
                      const v = e.currentTarget.value;
                      if (v === "+new") { e.currentTarget.value = a.entry ?? ""; props.onNewStep(props.to.parent_id, (id) => id ? patchArm(i(), { entry: id, end: null }) : setErr("The new step was proposed: pick it here once an admin approves it.")); }
                      else patchArm(i(), { entry: v || null, end: null });
                    }}>
                      {/* `selected` per option: a step added from here arrives after the select was drawn. */}
                      <option value="" selected={!a.entry}>Choose a step…</option>
                      <Show when={a.entry && !props.ctx.rows.has(a.entry)}><option value={a.entry!} selected>Adding the new step…</option></Show>
                      <For each={candidates().filter((c) => c.id === a.entry || !arms().some((x) => x.entry === c.id))}>{(c) => <option value={c.id} selected={c.id === a.entry}>#{c.path}</option>}</For>
                      <option value="+new">New step…</option>
                    </select>
                  </Show>
                  <input type="number" min="1" class="fab-weight" aria-label={`Arm ${armName(a.id)}'s weight`} value={a.weight} onInput={(e) => patchArm(i(), { weight: Number(e.currentTarget.value) })} />
                  <span class="fab-share" aria-hidden="true">{pct()[i()]}%</span>
                  <Show when={i() > 1}><button type="button" class="btn ghost icon-btn" aria-label={`Remove arm ${armName(a.id)}`} onClick={() => setArms((all) => all.filter((_, j) => j !== i()))}><Icon name="close" /></button></Show>
                </div>
                <Show when={i() > 0 && a.entry && props.ctx.rows.has(a.entry)}>
                  <label class="fab-end">Ends at out by
                    <select value={p().end.kind === "exit" ? refKey((p().end as { ref: ExitRef }).ref) : p().end.kind === "new" ? "+new" : ""} onChange={(e) => {
                      const v = e.currentTarget.value;
                      const ref = options(a.entry!).find((r) => refKey(r) === v);
                      patchArm(i(), { end: v === "+new" ? { kind: "new", name: "to_out" } : ref ? { kind: "exit", ref } : { kind: "none" } });
                    }}>
                      <option value="">Not connected yet</option>
                      <For each={options(a.entry!)}>{(r) => <option value={refKey(r)}>#{props.ctx.rows.get(r.channel)?.path} · {exitLabel(r.exit)}{r.to ? ` (now → #${props.ctx.rows.get(r.to)?.path})` : ""}</option>}</For>
                      <option value="+new">A new exit on #{props.ctx.rows.get(a.entry!)?.path}…</option>
                    </select>
                  </label>
                  <Show when={p().end.kind === "new"}>
                    <label class="fab-end">New exit's name<input {...NO_AUTOFILL} value={(p().end as { name: string }).name} onInput={(e) => patchArm(i(), { end: { kind: "new", name: e.currentTarget.value } })} /></label>
                  </Show>
                </Show>
              </div>
            );
          }}</For>
          <Show when={arms().length === 2}>
            <label class="fab-slider">Split
              <input type="range" min="1" max="99" value={pct()[0]} aria-valuetext={`A ${pct()[0]}%, B ${pct()[1]}%`}
                onInput={(e) => { const v = Number(e.currentTarget.value); setArms((all) => all.map((x, j) => ({ ...x, weight: j === 0 ? v : 100 - v }))); }} />
            </label>
          </Show>
          <button type="button" class="btn ghost small" onClick={() => setArms((all) => [...all, { id: nextArmId(all.map((x) => x.id)), entry: null, weight: Math.max(1, Math.round(all.reduce((s, x) => s + x.weight, 0) / all.length)), end: null }])}><Icon name="plus" />Add arm</button>
        </fieldset>

        <p class="fi-note" classList={{ warn: !!missing() }}>{missing() || `Saving adds #${routerPath()}, points ${exitLabel(exit())} at it and ends each arm at its out${props.ctx.mayMerge([props.from.id]) ? "." : ", proposed to an admin."}`}</p>
        <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
        <div class="flink-actions">
          <button type="button" class="btn ghost small" onClick={props.onClose}>Cancel</button>
          <button type="submit" class="btn primary small" disabled={busy() || !!missing()}>{busy() ? "Saving…" : props.ctx.mayMerge([props.from.id]) ? "Start the test" : "Propose"}</button>
        </div>
      </Show>
    </form>
  );
}

// ---- The experiment's panel ----

/** Ending a test: the source exits go straight to the winner, every out exit goes back to out.to, the router goes. */
export async function endExperiment(xp: FlowXp, winner: string, edges: readonly ExitEdge[], ctx: XpContext): Promise<"saved" | "proposed"> {
  const row = (id: string) => ctx.rows.get(id);
  const router = row(xp.id)!, win = xp.arms.find((a) => a.id === winner)?.channel, to = xp.to && row(xp.to);
  if (!win || !row(win) || !to) throw new Error("Ending this test needs the winning arm's step and out's destination on your canvas.");
  const ids = (id: string) => ctx.rows.get(id)?.path;
  const { files, read, base } = fileSet();
  const touched: string[] = [xp.id];
  for (const e of edges.filter((x) => x.to === xp.id)) {
    const src = row(e.from), file = ctx.design.get(e.from)?.file;
    if (!src || !file) continue;
    const r = retarget(await read(file), src.path, (p) => p === router.path, relativeChannel(src.path, row(win)!.path), { ids });
    if (!r.n) throw inheritedRoute(src.path, e.exits[0]?.name ?? "", router.path);
    files[file] = r.text;
    touched.push(e.from);
  }
  for (const e of edges.filter((x) => x.to === counterId(xp.id))) {
    const ch = row(e.from), file = ctx.design.get(e.from)?.file;
    if (!ch || !file) continue;
    files[file] = unwireOut(await read(file), ch.path, router.path, to.path);
    touched.push(e.from);
  }
  files[ctx.design.get(xp.id)!.file] = null;
  return (await saveDraft(files, { title: `Flow: end A/B test #${router.path} (winner ${winner})`, merge: ctx.mayMerge(touched), base: base() })).status;
}

/** Clicking the diamond: the experiment's weights, status, salt and arms, its results, and End test. */
export function XpInspector(props: {
  row: ChannelRow; xp: FlowXp; ctx: XpContext; edges: readonly ExitEdge[]; routers: ReadonlySet<string>;
  onSaved: () => void; onClose: () => void; select: (id: string) => void;
}) {
  const x = () => props.xp;
  const path = (id: string | null) => (id ? props.ctx.rows.get(id)?.path ?? "(hidden)" : "(hidden)");
  // Every arm's weight edit, saved or added (one source of truth: see `ArmEdits`).
  const [weights, setWeights] = createSignal<Record<string, number>>({});
  const [status, setStatus] = createSignal<ExperimentStatus | null>(null);
  const [winner, setWinner] = createSignal<string | null>(null);
  const [salt, setSalt] = createSignal<string | null>(null);
  const [removed, setRemoved] = createSignal<string[]>([]);
  const [added, setAdded] = createSignal<{ id: string; entry: string; end: ExitRef | null }[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [msg, setMsg] = createSignal("");
  const [err, setErr] = createSignal("");
  const [ending, setEnding] = createSignal(false);

  const kept = () => x().arms.filter((a) => !removed().includes(a.id));
  const edits = () => ({ weights: weights(), removed: removed(), added: added().map((a) => ({ id: a.id, channel: a.entry })) });
  const all = (): XpArm[] => {
    const w = armWeights(x().arms, edits());
    return [...kept(), ...added().map((a) => ({ id: a.id, channel: a.entry, n: null }))].map((a, i) => ({ ...a, weight: w[i]!.weight }));
  };
  const dropWeight = (id: string) => { const { [id]: _, ...rest } = weights(); setWeights(rest); };
  const pct = createMemo(() => shares(all()));
  const st = () => status() ?? x().status;
  const win = () => winner() ?? x().winner ?? kept()[0]?.id ?? null;
  const dirty = () => Object.keys(weights()).length > 0 || status() !== null || winner() !== null || salt() !== null || removed().length > 0 || added().length > 0;
  const discard = () => { setWeights({}); setStatus(null); setWinner(null); setSalt(null); setRemoved([]); setAdded([]); setErr(""); };
  const outExits = () => props.edges.filter((e) => e.to === counterId(x().id));
  const sources = () => props.edges.filter((e) => e.to === x().id);
  const stop = () => new Set([...props.routers, ...(x().to ? [x().to!] : [])]);

  // Adding an arm: an existing step and the exit that ends it at out.
  const [newEntry, setNewEntry] = createSignal("");
  const [newEnd, setNewEnd] = createSignal("");
  const candidates = createMemo(() => [...props.ctx.rows.values()].filter((c) => !props.routers.has(c.id) && props.ctx.design.get(c.id)?.kind !== "conversation" && !all().some((a) => a.channel === c.id)).sort((a, b) => a.path.localeCompare(b.path)));
  const newOptions = () => (newEntry() ? outEndings(endings(props.ctx.design, newEntry(), stop()), x().to) : []);
  const addArm = () => {
    const end = newOptions().find((r) => refKey(r) === newEnd()) ?? null;
    if (!newEntry() || !end) return;
    const id = nextArmId([...x().arms.map((a) => a.id), ...added().map((a) => a.id)]);
    setWeights({ ...weights(), [id]: Math.max(1, Math.round(all().reduce((s, a) => s + a.weight, 0) / Math.max(1, all().length))) });
    setAdded([...added(), { id, entry: newEntry(), end }]);
    setNewEntry("");
    setNewEnd("");
  };

  const problem = () => {
    if (all().length < 2) return "An experiment needs at least two arms.";
    if (all().some((a) => !(a.weight > 0))) return "Every weight is more than 0.";
    if (st() === "concluded" && !win()) return "A concluded test names its winner.";
    return "";
  };
  const save = async () => {
    if (busy() || !dirty() || problem()) return;
    setBusy(true);
    setErr("");
    setMsg("");
    try {
      const ids = (id: string) => props.ctx.rows.get(id)?.path;
      const router = props.row.path, toPath = path(x().to);
      const { files, read, base } = fileSet();
      const file = props.ctx.design.get(x().id)!.file;
      files[file] = editExperiment(await read(file), {
        ...armsEdit(x().arms, { ...edits(), added: added().map((a) => ({ id: a.id, channel: relativeChannel(router, path(a.entry)) })) }),
        ...(status() ? { status: status()! } : {}),
        ...(st() === "concluded" ? { winner: win() } : {}),
        ...(salt() !== null ? { salt: salt()! } : {}),
      });
      // Added arms end at out; a removed arm's out exits go straight to out.to, unless an arm left also passes there.
      const touched = [x().id, ...await rewireArms({
        routes: props.ctx.design, stop: stop(), path, ids, router, to: toPath, outFrom: outExits().map((e) => e.from),
        left: [...kept().flatMap((a) => (a.channel ? [a.channel] : [])), ...added().map((a) => a.entry)],
        removed: removed().flatMap((id) => x().arms.find((a) => a.id === id)?.channel ?? []),
        added: added().map((a) => ({ channel: a.end!.channel, exit: a.end!.exit })),
        files, read,
      })];
      const r = await saveDraft(files, { title: `Flow: A/B test #${router}`, merge: props.ctx.mayMerge(touched), base: base() });
      discard();
      setMsg(r.status === "saved" ? "Saved." : "Proposed: an admin approves it from Needs me.");
      props.onSaved();
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  const end = async () => {
    const w = win();
    if (busy() || !w) return;
    setBusy(true);
    setErr("");
    try {
      const r = await endExperiment(x(), w, props.edges, props.ctx);
      setEnding(false);
      if (r === "saved") { props.onSaved(); props.onClose(); }
      else setMsg("Proposed ending the test: an admin approves it from Needs me.");
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside class="fi" aria-label={`Experiment #${props.row.path}`} onKeyDown={(e) => e.key === "Escape" && props.onClose()}>
      <header class="fi-head k-router">
        <span class="fnode-tile"><Icon name="split" /></span>
        <div class="fi-head-text">
          <span class="fi-path">#{props.row.path}</span>
          <span class="fi-title">{props.row.title}</span>
        </div>
        <button class="btn ghost icon-btn" aria-label="Close" onClick={props.onClose}><Icon name="close" /></button>
      </header>
      <div class="fi-body">
        <div class="fi-links">
          <span class="fi-kind k-router">A/B test</span>
          <A href={`/experiment/${props.row.path}`} class="fi-open">Results <Icon name="arrow" /></A>
          <A href={`/c/${props.row.path}`} class="fi-open">Open channel <Icon name="arrow" /></A>
        </div>
        <p class="fi-note">Routes from <For each={sources()}>{(e, i) => <>{i() ? ", " : ""}<button class="fi-target" onClick={() => props.select(e.from)}>#{path(e.from)}</button></>}</For>
          {sources().length ? "" : "nowhere yet"}. Out goes on to <Show when={x().to} fallback="(hidden)"><button class="fi-target" onClick={() => props.select(x().to!)}>#{path(x().to)}</button></Show>.</p>

        <section class="fi-section">
          <h3>Arms</h3>
          <ul class="fi-arms">
            <For each={all()}>{(a, i) => (
              <li class="fi-arm" classList={{ new: i() >= kept().length }}>
                <span class="fab-arm-id">{armName(a.id)}</span>
                <Show when={a.channel} fallback={<span class="muted">(hidden)</span>}><button class="fi-target" onClick={() => props.select(a.channel!)}>#{path(a.channel)}</button></Show>
                <input type="number" min="1" class="fab-weight" aria-label={`Arm ${armName(a.id)}'s weight`} value={a.weight}
                  onInput={(e) => setWeights({ ...weights(), [a.id]: Number(e.currentTarget.value) })} />
                <span class="fab-share">{pct()[i()]}%</span>
                <span class="fi-arm-n" title="Lineages assigned in the last 30 days">{a.n === null ? "" : `n ${a.n}`}</span>
                <Show when={all().length > 2}><button class="btn ghost icon-btn" aria-label={`Remove arm ${armName(a.id)}`} onClick={() => { dropWeight(a.id); if (i() < kept().length) setRemoved([...removed(), a.id]); else setAdded(added().filter((y) => y.id !== a.id)); }}><Icon name="close" /></button></Show>
              </li>
            )}</For>
          </ul>
          <Show when={all().length === 2}>
            <label class="fab-slider">Split
              <input type="range" min="1" max="99" value={pct()[0]} aria-valuetext={`${armName(all()[0]!.id)} ${pct()[0]}%, ${armName(all()[1]!.id)} ${pct()[1]}%`}
                onInput={(e) => { const v = Number(e.currentTarget.value), [p, q] = all(); setWeights({ ...weights(), [p!.id]: v, [q!.id]: 100 - v }); }} />
            </label>
          </Show>
          <Show when={removed().length}><p class="fi-note warn">Removing an arm sends its lineages' next entry to 409 arm_retired until it is put back; its exits to out go straight to #{path(x().to)} again.</p></Show>
          <div class="fi-add-arm">
            <select aria-label="A step for a new arm" value={newEntry()} onChange={(e) => { setNewEntry(e.currentTarget.value); setNewEnd(""); }}>
              <option value="">+ Add an arm…</option>
              <For each={candidates()}>{(c) => <option value={c.id}>#{c.path}</option>}</For>
            </select>
            <Show when={newEntry()}>
              <select aria-label="The exit that ends the new arm at out" value={newEnd()} onChange={(e) => setNewEnd(e.currentTarget.value)}>
                <option value="">Ends at out by…</option>
                <For each={newOptions()}>{(r) => <option value={refKey(r)}>#{path(r.channel)} · {exitLabel(r.exit)}</option>}</For>
              </select>
              <button class="btn small" disabled={!newEnd()} onClick={addArm}>Add</button>
            </Show>
          </div>
        </section>

        <section class="fi-section">
          <h3>Status</h3>
          <div class="fi-seg" role="radiogroup" aria-label="Status">
            <For each={[["running", "Running"], ["paused", "Paused"], ["concluded", "Concluded"]] as const}>{([v, l]) => (
              <button role="radio" aria-checked={st() === v} onClick={() => setStatus(v === x().status ? null : v)}>{l}</button>
            )}</For>
          </div>
          <Show when={st() === "concluded"}>
            <label>Winner
              <select value={win() ?? ""} onChange={(e) => setWinner(e.currentTarget.value)}>
                <For each={kept()}>{(a) => <option value={a.id}>{armName(a.id)} · #{path(a.channel)}</option>}</For>
              </select>
            </label>
          </Show>
          <p class="fi-note">{st() === "running" ? "New lineages are split by the weights." : st() === "paused" ? `New lineages all go to arm ${armName(kept()[0]?.id ?? "a")}.` : `New lineages all go to the winner, arm ${armName(win() ?? "")}; the router stays and its results stay readable.`}</p>
        </section>

        <section class="fi-section">
          <h3>Salt</h3>
          <input aria-label="Salt" {...NO_AUTOFILL} value={salt() ?? x().salt} onInput={(e) => setSalt(e.currentTarget.value === x().salt ? null : e.currentTarget.value)} />
          <p class="fi-note" classList={{ warn: salt() !== null }}>A new salt reshuffles which arm each new lineage gets. Lineages already assigned keep their arm.</p>
        </section>

        <section class="fi-section">
          <h3>Out</h3>
          <p class="fi-note">
            <For each={outExits()}>{(e, i) => <>{i() ? ", " : ""}<button class="fi-target" onClick={() => props.select(e.from)}>#{path(e.from)}</button> · {e.exits.map((y) => exitLabel(y.name)).join(", ")}</>}</For>
            {x().out_n === null ? "" : ` · ${x().out_n} reached out in the last 30 days`}
          </p>
        </section>

        <section class="fi-section">
          <h3>End test</h3>
          <Show when={ending()} fallback={<>
            <p class="fi-note">Pick the winner, rewire the route straight to it and remove the router.</p>
            <button class="btn small" disabled={busy() || dirty()} title={dirty() ? "Save or discard your changes first" : undefined} onClick={() => setEnding(true)}>End test…</button>
          </>}>
            <label>Winner
              <select value={win() ?? ""} onChange={(e) => setWinner(e.currentTarget.value)}>
                <For each={kept()}>{(a) => <option value={a.id}>{armName(a.id)} · #{path(a.channel)}</option>}</For>
              </select>
            </label>
            <p class="fi-note warn">
              {sources().map((e) => `#${path(e.from)}`).join(", ") || "Its routes"} will go straight to #{path(x().arms.find((a) => a.id === win())?.channel ?? null)}, every exit to out goes back to #{path(x().to)}, and #{props.row.path} is removed in one draft. Its results page goes with it: read it first. To keep the router and its results, set the status to Concluded instead.
            </p>
            <div class="flink-actions">
              <button class="btn ghost small" disabled={busy()} onClick={() => setEnding(false)}>Cancel</button>
              <button class="btn primary small" disabled={busy()} onClick={end}>{busy() ? "Ending…" : props.row.admin ? "End and rewire" : "Propose ending"}</button>
            </div>
          </Show>
        </section>
      </div>
      <footer class="fi-foot">
        <span class="fi-status" role="status">{err() ? <span class="error">{err()}</span> : problem() && dirty() ? <span class="error">{problem()}</span> : dirty() ? "Unsaved changes" : msg()}</span>
        <button class="btn ghost small" disabled={!dirty() || busy()} onClick={discard}>Discard</button>
        <button class="btn primary small" disabled={!dirty() || busy() || !!problem()} onClick={save}>{busy() ? "Saving…" : props.row.admin ? "Save" : "Propose"}</button>
      </footer>
    </aside>
  );
}
