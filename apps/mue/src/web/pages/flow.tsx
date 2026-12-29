import { useNavigate, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { api, ApiError, changes, problemText } from "../api.ts";
import { channels, me, type ChannelRow } from "../store.ts";
import { Icon } from "../icons.tsx";
import { counterId, frames, isCounter, layoutFlow, leavesUnder, newStepPositions, NODE_H, NODE_W, PAD, routeFlow, stepKinds, withCounters, type Box, type ExitEdge, type Point } from "../flow-layout.ts";
import { createPanZoom, ZoomControls } from "../canvas.tsx";
import { channelSlug, newChannelFile, type ExitKind, type NewStepKind, type RunEdit } from "../channel-yaml.ts";
import { newId } from "../../domain/ids.ts";
import { EXIT_KIND, Inspector, KIND_ICON, KIND_LABEL, type Design, type Members, type Pending } from "./flow-inspector.tsx";
import { FlowHelp } from "./flow-help.tsx";
import { Empty } from "./common.tsx";
import { AbForm, armName, RoutePopover, setUpExperiment, shares, unwired, XpInspector, type AbPlan, type FlowXp, type XpContext } from "./flow-experiment.tsx";

type FlowEdge = ExitEdge;
/** `xp`: the experiment a route belongs to (its router's id): router → arm, arm → out counter, counter → out.to, and the
 *  routes into the router. `arm`: the arm a router → arm route carries; its label shows its share and n instead of threads. */
interface Drawn { from: string; to: string; label: string; kind: string; threads: number; pending?: boolean; xp?: string; arm?: string; retired?: boolean; exits?: string[] }
/** The diamond's and the counter's boxes inside their card-sized slot. */
const DIAMOND = 48, COUNTER = { w: 112, h: 36 };

const exitLabel = (name: string) => name.replace(/_/g, " ");
const edgeLabel = (e: FlowEdge) => [...e.exits.map((x) => exitLabel(x.name)), ...(e.on_error ? ["on error"] : [])].join(", ") || "other";
const edgeKind = (e: FlowEdge) => (e.on_error && !e.exits.length ? "error" : e.exits.some((x) => x.kind === "settle") ? "settle" : e.exits[0]?.kind ?? "other");
const GRID = 8;
const snap = (v: number) => Math.round(v / GRID) * GRID;
/** Room the design panel takes on the right of the canvas, in screen pixels. */
const INSPECTOR = 452;
/** Keeps password managers (1Password, LastPass, Bitwarden) and the browser from offering to fill names here. */
const NO_AUTOFILL = { autocomplete: "off", "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "", "data-form-type": "other" } as const;
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The model a step runs, short enough for a card: "claude-opus-5-5 · high". */
const subLabel = (d: Design | undefined) => (d?.kind === "agent" && d.run ? [d.run.model, d.run.effort].filter(Boolean).join(" · ") : d ? KIND_LABEL[d.kind] : "");

/**
 * The flow canvas: every channel as a step on an infinite canvas, nested in its parent's frame, with the exits
 * that hand work on as arrows. Steps and frames can be dragged anywhere (kept in this browser); Tidy re-runs
 * the automatic layout. Clicking a step opens its design: model, prompt, workers, exits, dispatch. A, H or C
 * draws a new step; Help explains the canvas.
 * The wheel pans, Ctrl + wheel or a pinch zooms, dragging the background pans.
 */
export function FlowPage() {
  const nav = useNavigate();
  const [search, setSearch] = useSearchParams();
  const [flow, { refetch }] = createResource(() => api<{ days: number; edges: FlowEdge[]; channels: Design[]; experiments: FlowXp[] }>("channels.flow"));
  createEffect(on(changes, (c) => c.n && (c.config || c.channels.length) && refetch(), { defer: true }));
  const [members] = createResource(() => api<Members>("members").catch(() => undefined));
  const rows = createMemo(() => channels() ?? []);
  const byId = createMemo(() => new Map(rows().map((c) => [c.id, c] as const)));
  const byPath = createMemo(() => new Map(rows().map((c) => [c.path, c] as const)));
  const design = createMemo(() => new Map((flow()?.channels ?? []).map((d) => [d.id, d] as const)));
  const edges = () => flow()?.edges ?? [];
  const parents = createMemo(() => new Set(rows().map((c) => c.parent_id).filter((x): x is string => !!x && byId().has(x))));
  // Experiments (ADR 0008): routers draw as diamonds, and each one's exits to out meet at a virtual counter step.
  const xps = createMemo(() => new Map((flow()?.experiments ?? []).map((x) => [x.id, x] as const)));
  const kindCounts = createMemo(() => stepKinds(flow()?.channels ?? [], xps()));
  const routers = createMemo(() => new Set(xps().keys()));
  const graph = createMemo(() => withCounters(rows(), edges(), [...xps().values()]));
  const counters = createMemo(() => graph().channels.filter((c) => isCounter(c.id)));
  const routerOf = (counter: string) => counter.slice(4);
  /** A step's name in text: its path, or the experiment's out counter. */
  const placeName = (id: string) => (isCounter(id) ? `the out of #${byId().get(routerOf(id))?.path}` : `#${byId().get(id)?.path}`);

  // ---- positions: the automatic layout, overridden by wherever steps were dragged (per installation, per browser) ----
  const storeKey = () => `mue.flow.positions:${me()?.installation ?? ""}`;
  const load = (): Record<string, Point> => { try { return JSON.parse(localStorage.getItem(storeKey()) ?? "{}"); } catch { return {}; } };
  const [moved, setMoved] = createSignal<Record<string, Point>>({});
  createEffect(on(() => me()?.installation, () => setMoved(load())));
  const persist = (m: Record<string, Point>) => { setMoved(m); try { localStorage.setItem(storeKey(), JSON.stringify(m)); } catch { /* private mode: this session only */ } };
  const auto = createMemo(() => layoutFlow(graph().channels, graph().edges));
  const pos = (id: string): Point | undefined => moved()[id] ?? auto().get(id);
  const frameBoxes = createMemo(() => frames(graph().channels, pos));
  const leaves = createMemo(() => rows().filter((c) => !parents().has(c.id)));
  /** What an arrow attaches to: a step's card, or a parent channel's title strip. */
  const anchor = (id: string): Box | undefined => {
    const f = frameBoxes().get(id);
    if (f) return { l: f.l, t: f.t, r: f.r, b: f.t + PAD.top - 14 };
    const p = pos(id);
    if (p && isCounter(id)) return { l: p.x + (NODE_W - COUNTER.w) / 2, t: p.y + (NODE_H - COUNTER.h) / 2, r: p.x + (NODE_W + COUNTER.w) / 2, b: p.y + (NODE_H + COUNTER.h) / 2 };
    if (p && routers().has(id)) return { l: p.x + (NODE_W - DIAMOND) / 2, t: p.y + (NODE_H - DIAMOND) / 2, r: p.x + (NODE_W + DIAMOND) / 2, b: p.y + (NODE_H + DIAMOND) / 2 };
    return p && { l: p.x, t: p.y, r: p.x + NODE_W, b: p.y + NODE_H };
  };
  /** Every step's and counter's box: what routes keep clear of. */
  const steps = () => [...leaves(), ...counters()].map((c) => anchor(c.id)).filter((b): b is Box => !!b);
  const bounds = createMemo((): Box | null => {
    const all = [...frameBoxes().values(), ...steps()];
    return all.length ? { l: Math.min(...all.map((b) => b.l)), t: Math.min(...all.map((b) => b.t)), r: Math.max(...all.map((b) => b.r)), b: Math.max(...all.map((b) => b.b)) + 40 } : null;
  });

  // ---- selection (?c=<path>), hover, pending edits ----
  const selected = () => (search["c"] ? byPath().get(String(search["c"]))?.id ?? null : null);
  const select = (id: string | null) => {
    setSearch({ c: id ? byId().get(id)?.path : undefined }, { replace: true });
    // Keep the step in sight beside the panel.
    const a = id ? anchor(id) : undefined, vp = pz.canvas()?.parentElement;
    if (!a || !vp) return;
    const v = pz.view(), right = a.r * v.k + v.x, left = a.l * v.k + v.x, room = vp.clientWidth - (vp.clientWidth > 767 ? INSPECTOR + 24 : 24);
    if (right > room) pz.pan(Math.max(room - right, 24 - left), 0);
  };
  const [hover, setHover] = createSignal<string | null>(null);
  // Help shares the right side with a step's design: opening one closes the other.
  const [helping, setHelping] = createSignal(false);
  createEffect(on(selected, (s) => s && setHelping(false)));
  createEffect(on(helping, (h) => h && select(null), { defer: true }));
  const focus = () => hover() ?? selected();
  const [pending, setPending] = createSignal<Record<string, Pending>>({});
  const pendingFor = (id: string) => pending()[id] ?? {};
  const setPendingFor = (id: string, p: Pending) => setPending((all) => { const next = { ...all }; if (Object.keys(p).length) next[id] = p; else delete next[id]; return next; });
  const dirty = (id: string) => !!pending()[id];

  /** A route as drawn: an arm's carries its share of the weights and its n; routes through a test name it. */
  const drawEdge = (e: FlowEdge): Drawn => {
    const plain = { from: e.from, to: e.to, label: edgeLabel(e), kind: edgeKind(e), threads: e.threads, exits: e.exits.map((x) => x.name) };
    const x = xps().get(e.from);
    const arm = x && e.exits.find((y) => y.name.startsWith("arm "))?.name.slice(4);
    if (x && arm) {
      const i = x.arms.findIndex((a) => a.id === arm), n = x.arms[i]?.n;
      const retired = (x.status === "paused" && i > 0) || (x.status === "concluded" && arm !== x.winner);
      return { ...plain, label: `${armName(arm)} ${shares(x.arms)[i] ?? 0}%${n === null || n === undefined ? "" : ` · n ${n}`}`, xp: x.id, arm, retired };
    }
    if (isCounter(e.from)) return { ...plain, label: "out", xp: routerOf(e.from) };
    if (isCounter(e.to)) return { ...plain, xp: routerOf(e.to) };
    if (routers().has(e.to)) return { ...plain, xp: e.to };
    return plain;
  };
  /** The test being set up, drawn before it is saved: dashed routes to each new arm, red for one not yet at out. */
  const [abPlan, setAbPlan] = createSignal<AbPlan | null>(null);
  const planned = (): Drawn[] => {
    const p = abPlan();
    if (!p) return [];
    const pct = shares(p.arms);
    return p.arms.flatMap((a, i): Drawn[] => {
      if (i === 0 || !a.entry || !byId().has(a.entry)) return [];
      const route: Drawn = { from: p.from, to: a.entry, label: `+ ${armName(a.id)} ${pct[i]}%`, kind: "settle", threads: 0, pending: true };
      return unwired(a, i) && p.out?.to ? [route, { from: a.entry, to: p.out.to, label: `${armName(a.id)}: connect to out`, kind: "error", threads: 0, pending: true }] : [route];
    });
  };
  const drawn = createMemo((): Drawn[] => [
    ...graph().edges.map(drawEdge),
    ...Object.entries(pending()).flatMap(([from, p]) => (p.links ?? []).map((l) => ({ from, to: l.to, label: `+ ${exitLabel(l.exit)}`, kind: l.kind, threads: 0, pending: true }))),
    ...planned(),
  ]);
  const routes = createMemo(() => routeFlow(drawn(), anchor, steps()));
  const dir = (e: Drawn) => { const f = focus(); return { in: !!f && e.to === f && e.from !== f, out: !!f && e.from === f, dim: !!f && e.to !== f && e.from !== f }; };

  // ---- the view ----
  const fitAll = () => { const b = bounds(); if (b) pz.fitBox(b, 0.3); };
  const pz = createPanZoom({ onResize: () => {}, dragPans: true, fit: fitAll });
  let placed = false;
  createEffect(on(bounds, (b) => {
    if (placed || !b || !flow()) return;
    placed = true;
    requestAnimationFrame(() => {
      const id = selected();
      const a = id ? anchor(id) : undefined;
      if (a) pz.fitBox({ l: a.l - 320, t: a.t - 240, r: a.r + 320 + INSPECTOR, b: a.b + 240 }, 0.5);
      else fitAll();
    });
  }));
  /** Pointer position in canvas coordinates. */
  const toCanvas = (e: { clientX: number; clientY: number }): Point => {
    const r = pz.canvas()!.getBoundingClientRect(), k = pz.view().k;
    return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k };
  };

  // ---- dragging steps and frames; a press without a drag selects ----
  let drag: { ids: string[]; from: Map<string, Point>; start: Point; moved: boolean; onClick: () => void } | null = null;
  const press = (e: PointerEvent, ids: string[], onClick: () => void) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".fnode-port")) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { ids, from: new Map(ids.map((id) => [id, pos(id)!] as const).filter(([, p]) => p)), start: toCanvas(e), moved: false, onClick };
  };
  const dragMove = (e: PointerEvent) => {
    if (!drag) return;
    const p = toCanvas(e), dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    if (!drag.moved && (Math.abs(dx) + Math.abs(dy)) * pz.view().k < 4) return;
    drag.moved = true;
    const next = { ...moved() };
    for (const [id, q] of drag.from) next[id] = { x: snap(q.x + dx), y: snap(q.y + dy) };
    setMoved(next);
  };
  const release = () => {
    if (!drag) return;
    if (drag.moved) persist(moved()); else drag.onClick();
    drag = null;
  };

  // ---- drawing a new route: from a step's handle to another step ----
  const [wire, setWire] = createSignal<{ from: string; at: Point; to?: string | undefined } | null>(null);
  const stepAt = (e: PointerEvent) => (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-step]")?.dataset["step"];
  const [linking, setLinking] = createSignal<{ from: string; to: string; at: Point } | null>(null);
  const startWire = (e: PointerEvent, from: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setWire({ from, at: toCanvas(e) });
  };
  // The step under the pointer shows it will take the route (the handle holds the pointer, so no hover there).
  const wireMove = (e: PointerEvent) => { const w = wire(); if (w) setWire({ ...w, at: toCanvas(e), to: stepAt(e) }); };
  const wireEnd = (e: PointerEvent) => {
    const w = wire();
    if (!w) return;
    setWire(null);
    const to = stepAt(e);
    if (to && design().get(w.from)?.kind !== "conversation") setLinking({ from: w.from, to, at: toCanvas(e) });
  };
  const wirePath = () => {
    const w = wire(), a = w && anchor(w.from);
    if (!w || !a) return "";
    const s = { x: a.r, y: (a.t + a.b) / 2 }, k = Math.max(40, Math.abs(w.at.x - s.x) / 2);
    return `M${s.x},${s.y} C${s.x + k},${s.y} ${w.at.x - k},${w.at.y} ${w.at.x},${w.at.y}`;
  };
  const addLink = (from: string, to: string, exit: string, kind: ExitKind) => {
    const p = pendingFor(from);
    setPendingFor(from, { ...p, links: [...(p.links ?? []).filter((l) => !(l.exit === exit && l.to === to)), { exit, kind, to }] });
    setLinking(null);
    select(from);
  };

  // ---- a route's label: open the test it belongs to, or offer to A/B test it ----
  const [route, setRoute] = createSignal<{ from: string; to: string; exits: string[]; at: Point; ab: boolean } | null>(null);
  const openRoute = (e: Drawn, at: Point) => {
    if (e.pending) return;
    if (e.xp) { setRoute(null); select(e.xp); return; }
    setLinking(null);
    setRoute({ from: e.from, to: e.to, exits: (e.exits ?? []).filter((x) => edges().some((y) => y.from === e.from && y.to === e.to && y.exits.some((z) => z.name === x && !z.closes))), at, ab: false });
  };
  /** A route label's name: its tooltip and, for a saved route, what assistive tech announces for its button. */
  const routeName = (e: Drawn) => `${placeName(e.from)} → ${placeName(e.to)}: ${e.label}${e.pending ? " (not saved)" : e.arm ? ` (lineages assigned in ${flow()!.days} days)` : `, ${e.threads} in ${flow()!.days} days`}${e.pending ? "" : e.xp ? ". Click to open the test." : ". Click to A/B test it."}`;
  /** Why this route cannot be A/B tested here, or null. */
  const whyNot = (r: { from: string; to: string; exits: string[] }) => {
    if (!r.exits.length) return "Only a route an exit takes can be tested (not an on-error fallback or a one-off route).";
    if (design().get(r.to)?.kind === "conversation") return "A conversation takes no work, so it cannot be an arm.";
    if (!design().get(r.from) || !design().get(r.to)) return "Both steps must be on your canvas.";
    return null;
  };
  const xpCtx = (): XpContext => ({
    rows: byId(), design: design(),
    mayMerge: (ids) => installationAdmin() || ids.every((id) => !!byId().get(id)?.admin),
  });
  const saveAb = async (plan: AbPlan) => {
    // Every step keeps its spot; the router goes between the source and the tested step, its counter beside out.to.
    const keep = Object.fromEntries(graph().channels.flatMap((c) => { const q = pos(c.id); return q ? [[c.id, { ...q }] as const] : []; }));
    const r = await setUpExperiment(plan, xpCtx(), () => newId("ch"));
    if (r.status === "saved") {
      const a = keep[plan.from], b = keep[plan.to], o = plan.out?.to ? keep[plan.out.to] : undefined, c = plan.out ? keep[plan.out.channel] : undefined;
      const mid = (p?: Point, q?: Point) => (p && q ? { x: snap((p.x + q.x) / 2), y: snap((p.y + q.y) / 2 + NODE_H + 24) } : undefined);
      const at = mid(a, b), out = mid(c, o);
      persist({ ...keep, ...moved(), ...(at ? { [r.id]: at } : {}), ...(out ? { [counterId(r.id)]: out } : {}) });
      setAbPlan(null);
      void refetch();
    }
    return r;
  };

  // A click on the empty canvas closes the panel; Escape too.
  const backgroundClick = (e: MouseEvent) => { if ((e.target as HTMLElement).closest(".fnode, .fframe-head, .fi, .flow-controls, .flink, .fedge-label.act, .fcounter")) return; select(null); setLinking(null); setRoute(null); };
  onMount(() => {
    const key = (e: KeyboardEvent) => {
      const typing = !!(e.target as HTMLElement).closest("input, textarea, select, [contenteditable]");
      const kind = PLACE_KEYS[e.key.toLowerCase()];
      if (e.key === "Escape" && placing()) { e.preventDefault(); setPlacing(null); }
      else if (e.key === "Escape" && !typing) { setLinking(null); setRoute(null); select(null); setHelping(false); }
      else if (kind && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && channels() && flow()) { e.preventDefault(); startPlacing(kind); }
    };
    addEventListener("keydown", key);
    onCleanup(() => removeEventListener("keydown", key));
  });

  // ---- adding a step: a new channel file, saved at once (or proposed), placed where it is easy to see ----
  /** New step's form: open, with the parent it starts in and, from the A/B form, what to do with the new step. */
  const [adding, setAdding] = createSignal<false | { parent: string | null; then?: (id: string | null) => void }>(false);
  // Like a drawing board: A, H or C picks up an agent, people or code step at the pointer, a click puts it down
  // (inside the frame under it, so it becomes that channel's sub-channel), its name is typed on the card, Enter adds it.
  const [placing, setPlacing] = createSignal<{ kind: PlaceKind; x: number; y: number } | null>(null);
  // A store, so a card keeps its name field (and the focus) while its draft changes.
  const [drafts, setDrafts] = createStore<Draft[]>([]);
  const patchDraft = (key: number, p: Partial<Draft>) => setDrafts((d) => d.key === key, p);
  const dropDraft = (key: number) => setDrafts((all) => all.filter((d) => d.key !== key));
  // A saved draft stays on the canvas until its channel arrives, so the step does not blink out meanwhile.
  createEffect(() => { const ids = byId(); if (drafts.some((d) => d.id && ids.has(d.id))) setDrafts((all) => all.filter((d) => !(d.id && ids.has(d.id)))); });
  let pointer: { x: number; y: number } | null = null;
  let draftKey = 0;
  /** The card's top left when its middle is under this client point, in canvas coordinates. */
  const atClient = (c: { x: number; y: number }): Point => {
    const r = pz.canvas()!.parentElement!.getBoundingClientRect(), v = pz.view();
    return { x: snap((c.x - r.left - v.x) / v.k - NODE_W / 2), y: snap((c.y - r.top - v.y) / v.k - NODE_H / 2) };
  };
  const ghost = () => { const p = placing(); return p && { kind: p.kind, at: atClient(p) }; };
  const startPlacing = (kind: PlaceKind) => {
    const r = pz.canvas()!.parentElement!.getBoundingClientRect();
    const inside = pointer && pointer.x >= r.left && pointer.x <= r.right && pointer.y >= r.top && pointer.y <= r.bottom;
    setLinking(null);
    setAdding(false);
    setPlacing({ kind, ...(inside ? pointer! : { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }) });
  };
  const putDown = (e: PointerEvent) => {
    const p = placing();
    if (!p || e.button !== 0 || e.ctrlKey || e.metaKey) return; // Ctrl + drag still pans
    e.stopPropagation();
    e.preventDefault(); // keep the focus for the name field
    const at = atClient({ x: e.clientX, y: e.clientY });
    setPlacing(null);
    select(null);
    setDrafts(drafts.length, { key: ++draftKey, kind: p.kind, at, parent: parentAt(at), title: "", busy: false, err: "" });
  };
  /** The channel a card at `p` becomes a sub-channel of: the step it is dropped on, else the innermost frame around it. */
  const parentAt = (p: Point) => {
    const x = p.x + NODE_W / 2, y = p.y + NODE_H / 2;
    const inside = (b: Box | undefined) => !!b && x >= b.l && x <= b.r && y >= b.t && y <= b.b;
    return leaves().find((c) => inside(anchor(c.id)))?.id ?? frameList().filter((c) => inside(frameBoxes().get(c.id))).pop()?.id ?? null;
  };
  /** Where a code step's failures go: the nearest channel above it that is not code itself. */
  const errorChannel = (parent: string | null) => {
    for (let p = parent; p; p = byId().get(p)?.parent_id ?? null) if (design().get(p)?.kind !== "code") return byId().get(p)?.path ?? null;
    return null;
  };
  const target = () => { const g = ghost(); return g ? parentAt(g.at) : null; };
  // One save at a time: each merge moves the configuration, so a second one started meanwhile would be refused.
  let saving: Promise<unknown> = Promise.resolve();
  const commitDraft = async (d: Draft) => {
    const title = d.title.trim();
    if (!title) return dropDraft(d.key);
    if (d.busy || d.id) return;
    patchDraft(d.key, { busy: true, err: "" });
    try {
      const step: NewStep = { parent: d.parent, title, description: "", kind: d.kind, at: { ...d.at } };
      const next = saving.then(() => addStep(step));
      saving = next.catch(() => {});
      const r = await next;
      if (r.status === "saved") patchDraft(d.key, { id: r.id });
      else { dropDraft(d.key); showNotice(`Proposed #${r.path}: an admin approves it from Needs me, then it appears here.`); }
    } catch (x) {
      patchDraft(d.key, { busy: false, err: problemText(x) });
    }
  };
  const [notice, setNotice] = createSignal("");
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const showNotice = (text: string) => { setNotice(text); clearTimeout(noticeTimer); noticeTimer = setTimeout(() => setNotice(""), 6000); };
  onCleanup(() => clearTimeout(noticeTimer));
  const [created, setCreated] = createSignal<string | null>(null);
  // Once the new channel is in the configuration, open its design so its model and prompt come next.
  createEffect(() => { const id = created(); if (id && byId().has(id) && design().has(id)) { setCreated(null); select(id); } });
  const installationAdmin = () => me()?.role === "admin" || me()?.role === "owner";
  /** An agent step's first model: its parent's, else the first one a connected agent runs. */
  const firstRun = (parent: string | null): RunEdit => {
    const own = parent ? design().get(parent)?.run : null;
    if (own) return own;
    const adverts = (members()?.members ?? []).filter((m) => m.kind === "agent" && !m.disabled).map((m) => m.wrapper?.advert).filter((a) => !!a);
    const r = adverts.flatMap((a) => a.runs ?? [])[0];
    const workspace = adverts.flatMap((a) => a.workspaces ?? [])[0] ?? "monorepo";
    return r ? { adapter: "t3code", workspace, provider: r.provider, model: r.model, ...(r.efforts?.[0] ? { effort: r.efforts[0] } : {}) } : { adapter: "t3code", workspace, provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
  };
  /** The middle of what is on screen beside the panel: where a step goes when its parent has no room nearby. */
  const middle = (): Point => {
    const vp = pz.canvas()?.parentElement, v = pz.view();
    const room = vp ? vp.clientWidth - (vp.clientWidth > 767 ? INSPECTOR + 24 : 24) : 0;
    return vp ? { x: (room / 2 - v.x) / v.k - NODE_W / 2, y: (vp.clientHeight / 2 - v.y) / v.k - NODE_H / 2 } : { x: 0, y: 0 };
  };
  const addStep = async (s: NewStep): Promise<Added> => {
    const parent = s.parent ? byId().get(s.parent) : undefined;
    const id = newId("ch");
    const onError = s.kind === "code" ? errorChannel(parent?.id ?? null) : null;
    if (s.kind === "code" && !onError) throw new Error("A code step sends its failures to a channel above it: put it inside one.");
    const text = newChannelFile({ id, title: s.title, description: s.description, kind: s.kind, ...(s.kind === "agent" ? { run: firstRun(parent?.id ?? null) } : {}), ...(onError ? { onError: `/${onError}` } : {}) });
    // Keep every step where it is now (the automatic layout would shift them for the newcomer) and put the new one
    // in a free spot: under its siblings, or in the middle of what is on screen. Taken before the first request:
    // the live update can bring the new channel in, laid out again, before the merge answers.
    const placed = newStepPositions(rows(), pos, parent?.id ?? null, id, middle(), snap);
    if (s.at) { placed.positions[id] = s.at; placed.crowded = false; }
    // Create-only: a path that exists (made since this list loaded, or one this reader cannot see) is refused,
    // never replaced; the next free name is tried instead.
    const taken: string[] = [];
    let path = "", draft: { id: string; version: number; diff_hash: string } | undefined;
    for (let n = 0; !draft; n++) {
      path = newStepPath(rows(), parent, s.title, taken);
      const file = `channels/${path}/channel.yaml`;
      const files: Record<string, string> = { [file]: text, ...(s.kind === "code" ? { [`channels/${path}/${SCRIPT_FILE}`]: starterScript(s.title) } : {}) };
      try {
        draft = await api("config.drafts.create", {}, { files, expect: Object.fromEntries(Object.keys(files).map((f) => [f, "absent"])), title: `Flow: new step #${path}` });
      } catch (e) {
        if (!(e instanceof ApiError && e.problem["code"] === "path_exists") || n >= 4) throw e;
        taken.push(path.split("/").pop()!);
      }
    }
    const d = draft;
    const propose = async (why: "member" | "refused"): Promise<Added> => { await api("config.drafts.propose", { id: d.id }); return { status: "proposed", path, why }; };
    if (!installationAdmin() && !parent?.admin) return propose("member");
    try {
      await api("config.drafts.merge", { id: d.id }, { expected_version: d.version, diff_hash: d.diff_hash });
    } catch (e) {
      // Not allowed after all (an installation-admin key, say): the same draft goes to an admin, never left open.
      if (e instanceof ApiError && e.status === 403) return propose("refused");
      // Anything else (the name taken meanwhile, say): discard the draft so adding again starts clean.
      await api("config.drafts.close", { id: d.id }).catch(() => {});
      throw e;
    }
    // Steps dragged or drawn while this was saving keep their spots.
    persist({ ...placed.positions, ...moved(), [id]: placed.positions[id]! });
    // A step drawn on the board stays out of the way of the next one; one from New step opens its design.
    if (!s.at) setCreated(id);
    void refetch();
    return { status: "saved", path, id, crowded: placed.crowded };
  };

  /**
   * Move a channel, with its sub-channels, under another parent (null: the top level): the server works out one draft
   * from the whole configuration (ADR 0007). Merged when you may change every file it touches, else proposed.
   */
  const moveStep = async (id: string, parent: string | null): Promise<{ status: "saved" | "proposed"; path: string }> => {
    const row = byId().get(id)!, to = parent ? byId().get(parent) : undefined;
    const create = () => api<{ id: string; version: number; diff_hash: string; path: string }>("channels.move", { id }, { parent: parent ?? "" });
    let d = await create();
    const propose = async () => { await api("config.drafts.propose", { id: d.id }); return { status: "proposed" as const, path: d.path }; };
    if (!installationAdmin() && !(row.admin && to?.admin)) return propose();
    // Where its steps go, worked out before the merge: the live update can bring the moved channels in meanwhile.
    // Every other step keeps its spot (the automatic layout would shift them); the moved ones keep their arrangement
    // and go under what the new parent holds, in place of a step that becomes a frame, or under everything.
    const sub = new Set([id, ...rows().filter((c) => c.path.startsWith(`${row.path}/`)).map((c) => c.id)]);
    const rest = rows().filter((c) => !sub.has(c.id));
    const keep = Object.fromEntries(rest.flatMap((c) => { const q = pos(c.id); return q ? [[c.id, q] as const] : []; }));
    const steps = leavesUnder(rows(), id).flatMap((x) => { const q = pos(x); return q ? [[x, q] as const] : []; });
    const l = Math.min(...steps.map(([, q]) => q.x)), t = Math.min(...steps.map(([, q]) => q.y));
    const boxes = frames(rest, pos), inset = parents().has(id) ? { x: PAD.side, y: PAD.top } : { x: 0, y: 0 };
    const all = [...boxes.values(), ...rest.filter((c) => !boxes.has(c.id) && keep[c.id]).map((c) => ({ l: keep[c.id]!.x, b: keep[c.id]!.y + NODE_H }))];
    const into = parent ? boxes.get(parent) : undefined;
    const at = into ? { x: into.l + PAD.side + inset.x, y: into.b - PAD.bottom + 32 + inset.y }
      : parent ? keep[parent] ?? middle()
      : all.length ? { x: Math.min(...all.map((b) => b.l)) + inset.x, y: Math.max(...all.map((b) => b.b)) + 64 + inset.y } : middle();
    for (let n = 0; ; n++) {
      try {
        await api("config.drafts.merge", { id: d.id }, { expected_version: d.version, diff_hash: d.diff_hash });
        break;
      } catch (e) {
        if (e instanceof ApiError && e.status === 403) return propose();
        await api("config.drafts.close", { id: d.id }).catch(() => {});
        // Something the move was worked out from changed meanwhile: it is not retried behind the mover's back.
        if (e instanceof ApiError && e.problem["code"] === "draft_conflict") throw new Error("The configuration changed while this move was being saved, so it was not made. Choose Move again to work it out from the current configuration.");
        // The name was taken since the draft was made: the server picks the next free one.
        if (!(e instanceof ApiError && e.problem["code"] === "path_exists") || n >= 3) throw e;
        d = await create();
      }
    }
    persist({ ...keep, ...moved(), ...Object.fromEntries(steps.map(([x, q]) => [x, { x: snap(q.x - l + at.x), y: snap(q.y - t + at.y) }])) });
    // The selection is kept by path: follow the channel to its new one, and bring it into view once it arrives.
    setSearch({ c: d.path }, { replace: true });
    setFollow({ id, path: d.path });
    void refetch();
    return { status: "saved", path: d.path };
  };

  const [follow, setFollow] = createSignal<{ id: string; path: string } | null>(null);
  createEffect(() => {
    const f = follow(), a = f && byId().get(f.id)?.path === f.path ? anchor(f.id) : undefined, vp = pz.canvas()?.parentElement;
    if (!f || !a || !vp) return;
    setFollow(null);
    const v = pz.view(), room = vp.clientWidth - (vp.clientWidth > 767 ? INSPECTOR + 24 : 24);
    const l = a.l * v.k + v.x, r = a.r * v.k + v.x, t = a.t * v.k + v.y, b = a.b * v.k + v.y;
    if (l < 24 || r > room || t < 24 || b > vp.clientHeight - 24) pz.pan(room / 2 - (l + r) / 2, vp.clientHeight / 2 - (t + b) / 2);
  });

  const [undo, setUndo] = createSignal<Record<string, Point> | null>(null);
  const tidy = () => { setUndo(moved()); persist({}); requestAnimationFrame(fitAll); };

  /** An experiment router: a diamond, with its name above and its status below. */
  const Router = (props: { c: ChannelRow; x: FlowXp }) => {
    const id = props.c.id, at = () => pos(id) ?? { x: 0, y: 0 };
    return (
      <div class="fnode frouter" data-step={id} role="button" tabIndex={0}
        aria-label={`#${props.c.path}, A/B test, ${props.x.status}: ${props.x.arms.map((a, i) => `arm ${armName(a.id)} ${shares(props.x.arms)[i]}%`).join(", ")}`} aria-pressed={selected() === id}
        classList={{ selected: selected() === id, hot: focus() === id, [`s-${props.x.status}`]: true }}
        style={{ transform: `translate(${at().x}px, ${at().y}px)` }}
        on:pointerdown={(e) => press(e, [id], () => select(selected() === id ? null : id))} on:pointermove={dragMove} on:pointerup={release} on:pointercancel={release}
        onDblClick={() => nav(`/experiment/${props.c.path}`)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(id); } }}
        onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)} onFocus={(e) => pz.reveal(e.currentTarget)}>
        <span class="frouter-name">{props.c.title}</span>
        <span class="frouter-diamond" aria-hidden="true"><Icon name="split" /></span>
        <span class="frouter-status">{props.x.status === "concluded" && props.x.winner ? `won by ${armName(props.x.winner)}` : props.x.status}</span>
      </div>
    );
  };
  /** An experiment's out: a virtual step counting the lineages that reached it, on the way to out.to. */
  const Counter = (props: { id: string }) => {
    const router = () => routerOf(props.id), x = () => xps().get(router());
    const at = () => pos(props.id) ?? { x: 0, y: 0 };
    return (
      <div class="fcounter" data-counter={router()} role="button" tabIndex={0}
        aria-label={`Out of #${byId().get(router())?.path}${x()?.out_n === null ? "" : `: ${x()?.out_n} in ${flow()?.days} days`}, then #${byId().get(x()?.to ?? "")?.path ?? "…"}`}
        classList={{ selected: selected() === router(), hot: focus() === router() }}
        style={{ transform: `translate(${at().x + (NODE_W - COUNTER.w) / 2}px, ${at().y + (NODE_H - COUNTER.h) / 2}px)`, width: `${COUNTER.w}px`, height: `${COUNTER.h}px` }}
        on:pointerdown={(e) => press(e, [props.id], () => select(router()))} on:pointermove={dragMove} on:pointerup={release} on:pointercancel={release}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(router()); } }}
        onMouseEnter={() => setHover(router())} onMouseLeave={() => setHover(null)} onFocus={(e) => pz.reveal(e.currentTarget)}>
        <span>out</span><Show when={x()?.out_n !== null && x()?.out_n !== undefined}><span class="fnode-count">{x()!.out_n}</span></Show>
      </div>
    );
  };

  const Step = (props: { c: ChannelRow }) => {
    const id = props.c.id;
    const d = () => design().get(id);
    const open = () => Object.values(props.c.counts).reduce((s, n) => s + n, 0);
    const waiting = () => props.c.counts["waiting"] ?? 0;
    const working = () => props.c.counts["claimed"] ?? 0;
    const at = () => pos(id) ?? { x: 0, y: 0 };
    return (
      <div class={`fnode k-${d()?.kind ?? "conversation"}`} data-step={id} role="button" tabIndex={0}
        aria-label={`#${props.c.path}, ${KIND_LABEL[d()?.kind ?? "conversation"]}${open() ? `, ${open()} open` : ""}`} aria-pressed={selected() === id}
        classList={{ selected: selected() === id, hot: focus() === id, drop: wire()?.to === id || target() === id, working: working() > 0, paused: !!props.c.paused, dirty: dirty(id), restricted: !!props.c.restricted }}
        style={{ transform: `translate(${at().x}px, ${at().y}px)` }}
        on:pointerdown={(e) => press(e, [id], () => select(selected() === id ? null : id))} on:pointermove={dragMove} on:pointerup={release} on:pointercancel={release}
        onDblClick={() => nav(`/c/${props.c.path}`)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(id); } }}
        onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)} onFocus={(e) => pz.reveal(e.currentTarget)}>
        <span class="fnode-tile"><Icon name={KIND_ICON[d()?.kind ?? "conversation"]} /></span>
        <span class="fnode-text">
          <span class="fnode-title">{props.c.title}</span>
          <span class="fnode-sub">{subLabel(d())}</span>
        </span>
        <span class="fnode-badges">
          <Show when={props.c.restricted}><span class="fnode-badge lock" title="Restricted: admins only"><Icon name="lock" /></span></Show>
          <Show when={props.c.paused}><span class="fnode-badge" title="Paused"><Icon name="pause" /></span></Show>
          <Show when={d()?.runs_on === "owner"}><span class="fnode-badge" title="Runs on each lineage owner's own agents"><Icon name="person" /></span></Show>
          <Show when={d()?.reroute}>{(r) => <span class="fnode-badge wait" title={`Rerouted by @${r().by}: ${r().reason}`}><Icon name="arrow" /></span>}</Show>
          <Show when={d()?.schedules}><span class="fnode-badge" title={`${d()!.schedules} scheduled workflow${d()!.schedules > 1 ? "s" : ""}`}><Icon name="clock" /></span></Show>
          <Show when={waiting()}><span class="fnode-badge wait" title={`${waiting()} waiting on a person`}>{waiting()}</span></Show>
          <Show when={open() - waiting()}><span class="fnode-count" title={`${open()} open threads`}>{open() - waiting()}</span></Show>
        </span>
        <Show when={dirty(id)}><span class="fnode-dirty" title="Unsaved changes" /></Show>
        <Show when={d() && d()!.kind !== "conversation"}><span class="fnode-port" title="Drag to another step to hand work on" on:pointerdown={(e) => startWire(e, id)} on:pointermove={wireMove} on:pointerup={wireEnd} on:pointercancel={() => setWire(null)} /></Show>
      </div>
    );
  };

  const Frame = (props: { c: ChannelRow; box: Box }) => {
    const open = () => Object.values(props.c.counts).reduce((s, n) => s + n, 0);
    return (
      <div class="fframe-head" data-step={props.c.id} role="button" tabIndex={0} aria-label={`#${props.c.path} and its sub-channels`} aria-pressed={selected() === props.c.id}
        classList={{ selected: selected() === props.c.id, hot: focus() === props.c.id, drop: wire()?.to === props.c.id || target() === props.c.id, dirty: dirty(props.c.id) }}
        style={{ transform: `translate(${props.box.l}px, ${props.box.t}px)`, width: `${props.box.r - props.box.l}px` }}
        on:pointerdown={(e) => press(e, leavesUnder(graph().channels, props.c.id), () => select(selected() === props.c.id ? null : props.c.id))} on:pointermove={dragMove} on:pointerup={release} on:pointercancel={release}
        onDblClick={() => nav(`/c/${props.c.path}`)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(props.c.id); } }}
        onMouseEnter={() => setHover(props.c.id)} onMouseLeave={() => setHover(null)}>
        <span class="fframe-title">{props.c.title}</span>
        <Show when={design().get(props.c.id)?.kind !== "conversation"}><span class="fframe-kind">{subLabel(design().get(props.c.id))}</span></Show>
        <Show when={open()}><span class="fnode-count">{open()}</span></Show>
      </div>
    );
  };
  const depth = (id: string) => { let n = 0; for (let p = byId().get(id)?.parent_id; p && byId().has(p); p = byId().get(p)?.parent_id) n++; return n; };
  const frameList = createMemo(() => rows().filter((c) => frameBoxes().has(c.id)).sort((a, b) => depth(a.id) - depth(b.id)));

  return (
    <div class="page flow-page">
      <h1 class="sr-only">Flow</h1>
      <Show when={flow.error}><Empty text={problemText(flow.error)} /></Show>
      <div class="fstage">
      <div ref={pz.viewportRef} class="flow-viewport fcanvas" tabIndex={0} role="region" aria-label="Flow canvas. Arrow keys move it, plus and minus zoom, 0 fits it to the screen." style={pz.gridStyle()} onClick={backgroundClick}
        on:pointermove={(e) => { pointer = { x: e.clientX, y: e.clientY }; const p = placing(); if (p) setPlacing({ ...p, ...pointer }); }}>
        <div class="flow-canvas" ref={pz.canvasRef} classList={{ focusing: !!focus(), far: pz.view().k < 0.55, wiring: !!wire() }} style={pz.canvasStyle()}>
          <Show when={channels() && flow()} fallback={<span class="muted fcanvas-loading">Loading…</span>}>
            <svg class="fedges" width="1" height="1" role="group" aria-label="Routes">
              <defs aria-hidden="true">
                <marker id="farrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="context-stroke" /></marker>
              </defs>
              <For each={frameList()}>{(c) => { const b = () => frameBoxes().get(c.id)!; return <rect aria-hidden="true" class="fframe" classList={{ selected: selected() === c.id, nested: depth(c.id) > 0, drop: target() === c.id }} x={b().l} y={b().t} width={b().r - b().l} height={b().b - b().t} rx="16" />; }}</For>
              <For each={routes()}>{(r) => (
                <g aria-hidden="true" class={`fedge k-${r.edge.kind}`} classList={{ ...dir(r.edge), idle: !r.edge.threads && !r.edge.pending, pending: !!r.edge.pending, back: r.back, retired: !!r.edge.retired, arm: !!r.edge.arm }}>
                  <path id={`fe-${r.edge.from}-${r.edge.to}`} d={r.d} style={{ "stroke-width": `${1.5 + Math.min(3, Math.log2(1 + r.edge.threads) / 1.5)}px` }} marker-end="url(#farrow)" />
                  <Show when={r.edge.threads && !reducedMotion()}>
                    <For each={Array.from({ length: Math.min(3, Math.ceil(Math.log2(1 + r.edge.threads))) })}>{(_, i) => (
                      <circle class="fdot" r="3"><animateMotion dur={`${3.2}s`} begin={`${i() * 1.1}s`} repeatCount="indefinite" path={r.d} /></circle>
                    )}</For>
                  </Show>
                </g>
              )}</For>
              <Show when={wire()}><path aria-hidden="true" class="fwire" d={wirePath()} marker-end="url(#farrow)" /></Show>
              <For each={routes()}>{(r) => (
                <text class="fedge-label" classList={{ ...dir(r.edge), pending: !!r.edge.pending, act: !r.edge.pending, loose: !!r.edge.pending && r.edge.kind === "error" }} x={r.x} y={r.y + 4} text-anchor="middle"
                  role={r.edge.pending ? undefined : "button"} tabindex={r.edge.pending ? undefined : 0}
                  aria-hidden={r.edge.pending ? "true" : undefined} aria-label={r.edge.pending ? undefined : routeName(r.edge)}
                  on:pointerdown={(e) => { if (!r.edge.pending) e.stopPropagation(); }}
                  onClick={(e) => { e.stopPropagation(); openRoute(r.edge, { x: r.x * pz.view().k + pz.view().x, y: r.y * pz.view().k + pz.view().y }); }}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openRoute(r.edge, { x: r.x * pz.view().k + pz.view().x, y: r.y * pz.view().k + pz.view().y }); } }}>
                  <title>{routeName(r.edge)}</title>
                  {r.edge.label}<Show when={r.edge.threads && !r.edge.arm}>{` · ${r.edge.threads}`}</Show>
                </text>
              )}</For>
            </svg>
            <For each={frameList()}>{(c) => <Frame c={c} box={frameBoxes().get(c.id)!} />}</For>
            <For each={leaves()}>{(c) => <Show when={xps().get(c.id)} fallback={<Step c={c} />}>{(x) => <Router c={c} x={x()} />}</Show>}</For>
            <For each={counters()}>{(c) => <Counter id={c.id} />}</For>
            <For each={drafts}>{(d) => (
              <DraftStep draft={d} path={newStepPath(rows(), byId().get(d.parent ?? ""), d.title || PLACE_LABEL[d.kind])}
                onInput={(title) => patchDraft(d.key, { title, err: "" })} onCommit={() => { if (drafts.some((y) => y.key === d.key)) void commitDraft(d); }} onCancel={() => dropDraft(d.key)} />
            )}</For>
            <Show when={ghost()}>{(g) => (
              <div class={`fnode k-${g().kind} fghost`} aria-hidden="true" style={{ transform: `translate(${g().at.x}px, ${g().at.y}px)` }}>
                <span class="fnode-tile"><Icon name={KIND_ICON[g().kind]} /></span>
                <span class="fnode-text"><span class="fnode-title">New {PLACE_LABEL[g().kind]} step</span><span class="fnode-sub">{target() ? `In #${byId().get(target()!)?.path}` : g().kind === "code" ? "Put it inside a channel" : "At the top level"}</span></span>
              </div>
            )}</Show>
          </Show>
        </div>
        <Show when={placing()}>
          <div class="fplace" on:pointerdown={putDown}><p class="fplace-hint" role="status">Click where the {PLACE_LABEL[placing()!.kind]} step goes. On a step or inside a frame makes it a sub-channel. Esc cancels.</p></div>
        </Show>
        <Show when={notice()}><p class="fplace-hint fnotice" role="status">{notice()}</p></Show>

        <ZoomControls pz={pz}>
          <span class="flow-controls-sep" aria-hidden="true" />
          <button class="btn ghost" aria-expanded={helping()} aria-controls="flow-help" onClick={() => setHelping(!helping())}>Help</button>
          <Show when={undo()} fallback={<button class="btn ghost" title="Lay the canvas out again automatically" onClick={tidy}>Tidy</button>}>
            <button class="btn ghost" onClick={() => { persist(undo()!); setUndo(null); }}>Undo tidy</button>
          </Show>
        </ZoomControls>

      </div>
      {/* Outside the viewport: its wheel and drag handling must not reach these. */}
      <Show when={linking()}>{(l) => (
        <LinkPopover from={byId().get(l().from)!} to={byId().get(l().to)!} at={{ x: l().at.x * pz.view().k + pz.view().x, y: l().at.y * pz.view().k + pz.view().y }}
          design={design().get(l().from)} onAdd={(exit, kind) => addLink(l().from, l().to, exit, kind)} onCancel={() => setLinking(null)} />
      )}</Show>
      <Show when={route()}>{(r) => (
        <Show when={r().ab} fallback={
          <RoutePopover from={byId().get(r().from)!} to={byId().get(r().to)!} exits={r().exits} at={r().at} why={whyNot(r())} onTest={() => setRoute({ ...r(), ab: true })} onClose={() => setRoute(null)} />
        }>
          <AbForm ctx={xpCtx()} from={byId().get(r().from)!} to={byId().get(r().to)!} exits={r().exits} at={r().at} routers={routers()}
            onNewStep={(parent, then) => setAdding({ parent, then })} onPlan={setAbPlan} onSave={saveAb} onClose={() => { setAbPlan(null); setRoute(null); }} />
        </Show>
      )}</Show>
      {/* After the A/B form, which can open it for an arm: the form it opened paints in front. */}
      {/* An agent's run and a code step's script are installation-admin keys: a channel admin's such step is proposed. */}
      <Show when={adding()} keyed>{(a) => (
        <NewStepForm rows={rows()} parent={a.parent} mayMerge={(id, kind) => installationAdmin() || (kind !== "agent" && kind !== "code" && !!(id && byId().get(id)?.admin))}
          onAdd={async (s) => { const r = await addStep(s); a.then?.(r.status === "saved" ? r.id ?? null : null); return r; }} onClose={() => setAdding(false)} />
      )}</Show>
      <Show when={helping()}>
        <FlowHelp channels={rows().length} kinds={kindCounts()} tests={xps().size} days={flow()?.days} onClose={() => setHelping(false)}
          onAddStep={() => { setHelping(false); setLinking(null); setPlacing(null); setAdding({ parent: null }); }} />
      </Show>
      <Show when={selected() && xps().get(selected()!) && byId().get(selected()!) ? selected() : null} keyed>{(id) => (
        <XpInspector row={byId().get(id)!} xp={xps().get(id)!} ctx={xpCtx()} edges={graph().edges} routers={routers()}
          onSaved={() => void refetch()} onClose={() => select(null)} select={(x) => select(x)} />
      )}</Show>
      <Show when={selected() && !xps().has(selected()!) && byId().get(selected()!) && design().get(selected()!) ? selected() : null} keyed>{(id) => (
        <Inspector row={byId().get(id)!} design={design().get(id)!} rows={byId()} members={members()}
          pending={pendingFor(id)} setPending={(p) => setPendingFor(id, p)}
          mayMove={(to) => installationAdmin() || (!!byId().get(id)?.admin && !!to && !!byId().get(to)?.admin)} onMove={(to) => moveStep(id, to)}
          onSaved={() => { setPendingFor(id, {}); void refetch(); }} onClose={() => select(null)} select={(x) => select(x)} />
      )}</Show>
      </div>
      <ul class="sr-only" aria-label="Routes between channels">
        <For each={drawn().filter((e) => !e.pending)}>{(e) => <li>{placeName(e.from)} to {placeName(e.to)}: {e.arm ? `arm ${armName(e.arm)}, weight ${xps().get(e.from)?.arms.find((a) => a.id === e.arm)?.weight}, ${e.label.split(" ")[1]} of new lineages${xps().get(e.from)?.arms.find((a) => a.id === e.arm)?.n == null ? "" : `, ${xps().get(e.from)!.arms.find((a) => a.id === e.arm)!.n} assigned in ${flow()?.days} days`}` : `${e.label}, ${e.threads} threads in ${flow()?.days} days`}</li>}</For>
      </ul>
    </div>
  );
}

/** After a route is drawn: which exit takes it, an existing one or a new one. */
function LinkPopover(props: { from: ChannelRow; to: ChannelRow; at: Point; design: Design | undefined; onAdd: (exit: string, kind: ExitKind) => void; onCancel: () => void }) {
  const base = props.to.path.split("/").pop()!.replace(/[^a-z0-9]+/gi, "_").toLowerCase();
  const exits = () => props.design?.exits ?? [];
  const [choice, setChoice] = createSignal(exits().find((x) => x.kind === "settle")?.name ?? "+new");
  const [name, setName] = createSignal(`to_${base}`);
  const [kind, setKind] = createSignal<ExitKind>("settle");
  const valid = () => choice() !== "+new" || /^[a-z][a-z0-9_]*$/.test(name());
  let input: HTMLInputElement | undefined;
  onMount(() => (choice() === "+new" ? input : undefined)?.select());
  return (
    <form class="flink" style={{ transform: `translate(${props.at.x + 12}px, ${props.at.y + 12}px)` }} on:pointerdown={(e) => e.stopPropagation()}
      onSubmit={(e) => { e.preventDefault(); if (valid()) props.onAdd(choice() === "+new" ? name() : choice(), choice() === "+new" ? kind() : exits().find((x) => x.name === choice())!.kind); }}>
      <p class="flink-head"><strong>#{props.from.path}</strong> <Icon name="arrow" /> <strong>#{props.to.path}</strong></p>
      <label>Which exit starts the thread
        <select value={choice()} onChange={(e) => setChoice(e.currentTarget.value)}>
          <For each={exits()}>{(x) => <option value={x.name}>{exitLabel(x.name)} ({EXIT_KIND[x.kind].toLowerCase()})</option>}</For>
          <option value="+new">A new exit…</option>
        </select>
      </label>
      <Show when={choice() === "+new"}>
        <div class="fi-grid">
          <label>Name<input ref={input} {...NO_AUTOFILL} value={name()} onInput={(e) => setName(e.currentTarget.value)} aria-invalid={!valid()} /></label>
          <label>Kind<select value={kind()} onChange={(e) => setKind(e.currentTarget.value as ExitKind)}><option value="settle">Hands on</option><option value="wait">Waits</option><option value="fail">Fails</option></select></label>
        </div>
      </Show>
      <div class="flink-actions">
        <button type="button" class="btn ghost small" onClick={props.onCancel}>Cancel</button>
        <button type="submit" class="btn primary small" disabled={!valid()}>Add route</button>
      </div>
    </form>
  );
}

/** `at`: drawn on the board at this spot (canvas coordinates). */
interface NewStep { parent: string | null; title: string; description: string; kind: NewStepKind; at?: Point }
/**
 * What adding a step did: saved, or proposed because the author is a member (`member`) or the merge was refused (`refused`).
 * `crowded`: saved, but no clear spot was left next to its parent, so it overlaps a step nearby.
 */
interface Added { status: "saved" | "proposed"; path: string; id?: string; why?: "member" | "refused"; crowded?: boolean }

type PlaceKind = "agent" | "people" | "code";
const PLACE_KEYS: Record<string, PlaceKind> = { a: "agent", h: "people", c: "code" };
const PLACE_LABEL: Record<PlaceKind, string> = { agent: "agent", people: "people", code: "code" };
/** A step drawn on the board and being named; `parent`: the channel it was dropped in; `id` once saved, until its channel arrives. */
interface Draft { key: number; kind: PlaceKind; at: Point; parent: string | null; title: string; busy: boolean; err: string; id?: string | undefined }

const SCRIPT_FILE = "run.ts";
/** A new code step's script: it reads the brief and takes `done`, ready to be filled in. */
const starterScript = (title: string) => `// ${title.replace(/\s+/g, " ")}: the thread's brief arrives on stdin. Do the work, then take an exit.
// Ending without an exit, or with an error, sends the thread to this step's on_error channel.
const brief = await Bun.stdin.text();
console.log(\`brief: \${brief.length} characters\`);
const p = Bun.spawnSync(["mue", "exit", "done", "--thread", process.env["MUE_THREAD"]!, "--summary", "Done."], { stdout: "inherit", stderr: "inherit" });
process.exit(p.exitCode ?? 1);
`;

/** A drawn step's card with its name field: Enter (or leaving it with a name) adds it, Esc (or leaving it empty) drops it. */
function DraftStep(props: { draft: Draft; path: string; onInput: (title: string) => void; onCommit: () => void; onCancel: () => void }) {
  let input: HTMLInputElement | undefined;
  onMount(() => input?.focus());
  createEffect(on(() => props.draft.err, (err) => { if (err) input?.focus(); }, { defer: true }));
  const d = () => props.draft;
  return (
    <div class={`fnode k-${d().kind} fdraft`} classList={{ busy: d().busy || !!d().id }} style={{ transform: `translate(${d().at.x}px, ${d().at.y}px)` }}
      on:pointerdown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <span class="fnode-tile"><Icon name={KIND_ICON[d().kind]} /></span>
      <span class="fnode-text">
        <input ref={input} {...NO_AUTOFILL} class="fdraft-name" value={d().title} placeholder={`Name this ${PLACE_LABEL[d().kind]} step`} aria-label={`Name of the new ${PLACE_LABEL[d().kind]} step`}
          readOnly={d().busy || !!d().id} onInput={(e) => props.onInput(e.currentTarget.value)} onBlur={() => props.onCommit()}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); props.onCommit(); e.currentTarget.blur(); } else if (e.key === "Escape") { e.preventDefault(); props.onCancel(); } }} />
        <span class="fnode-sub" classList={{ error: !!d().err }} role={d().err ? "alert" : undefined} title={d().err || undefined}>{d().err || (d().busy || d().id ? "Adding…" : `#${props.path}`)}</span>
      </span>
    </div>
  );
}

/** The channel path a new step gets: its parent's path plus a name from its title, unique among its siblings (and `taken`). */
function newStepPath(rows: readonly ChannelRow[], parent: ChannelRow | undefined, title: string, taken: readonly string[] = []): string {
  const siblings = rows.filter((c) => (parent ? c.path.startsWith(`${parent.path}/`) && !c.path.slice(parent.path.length + 1).includes("/") : !c.path.includes("/"))).map((c) => c.path.split("/").pop()!);
  const slug = channelSlug(title, [...siblings, ...taken]);
  return parent ? `${parent.path}/${slug}` : slug;
}

const NEW_KINDS: [NewStepKind, string, string][] = [
  ["agent", "Agent", "An agent does it. Pick its model, write its prompt and make sure an agent may work there next."],
  ["people", "People", "People do it and say when it is done."],
  ["conversation", "Conversation", "A place to talk. No work is handed here."],
];

/** New step: a name, who does the work and where it goes; saving writes the channel file. */
function NewStepForm(props: { rows: ChannelRow[]; parent: string | null; mayMerge: (parent: string | null, kind: NewStepKind) => boolean; onAdd: (s: NewStep) => Promise<Added>; onClose: () => void }) {
  const [title, setTitle] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [kind, setKind] = createSignal<NewStepKind>("agent");
  const [parent, setParent] = createSignal<string | null>(props.parent);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [done, setDone] = createSignal<Added | null>(null);
  const byId = createMemo(() => new Map(props.rows.map((c) => [c.id, c] as const)));
  const path = () => newStepPath(props.rows, parent() ? byId().get(parent()!) : undefined, title());
  const sorted = createMemo(() => [...props.rows].sort((a, b) => a.path.localeCompare(b.path)));
  const valid = () => !!title().trim();
  let input: HTMLInputElement | undefined;
  onMount(() => input?.focus());
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!valid() || busy()) return;
    setBusy(true);
    setErr("");
    try {
      const r = await props.onAdd({ parent: parent(), title: title().trim(), description: description().trim(), kind: kind() });
      if (r.status === "saved" && !r.crowded) props.onClose(); else setDone(r);
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="flink fnew" aria-label="New step" autocomplete="off" on:pointerdown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); props.onClose(); } }} onSubmit={submit}>
      <p class="flink-head"><Icon name="plus" /><strong>New step</strong></p>
      <Show when={!done()} fallback={<>
        <Show when={done()!.status === "saved"} fallback={
          <p class="fi-note" role="status">{done()!.why === "refused" ? "You may not add this step directly, so it was proposed instead. " : ""}Proposed <code>#{done()!.path}</code>: an admin approves it from Needs me, then it appears here.</p>
        }>
          <p class="fi-note" role="status">Added <code>#{done()!.path}</code>. There was no clear spot left beside its parent, so it overlaps a step nearby: drag it somewhere clear, or use Tidy to lay the canvas out again.</p>
        </Show>
        <div class="flink-actions"><button type="button" class="btn primary small" onClick={props.onClose}>Close</button></div>
      </>}>
        <label>Name<input ref={input} {...NO_AUTOFILL} value={title()} placeholder="Review the draft" readOnly={busy()} onInput={(e) => setTitle(e.currentTarget.value)} /></label>
        <div class="fnew-kinds" role="radiogroup" aria-label="Who does the work">
          <For each={NEW_KINDS}>{([k, label, hint]) => (
            <button type="button" role="radio" class={`fnew-kind k-${k}`} aria-checked={kind() === k} title={hint} onClick={() => setKind(k)}>
              <span class={`fhud-swatch k-${k}`}><Icon name={KIND_ICON[k]} /></span>{label}
            </button>
          )}</For>
        </div>
        <p class="fi-note">{NEW_KINDS.find(([k]) => k === kind())![2]}</p>
        <label>What it is for <span class="muted small">(optional)</span><input {...NO_AUTOFILL} value={description()} placeholder="A line about this step" readOnly={busy()} onInput={(e) => setDescription(e.currentTarget.value)} /></label>
        <label>Inside
          <select value={parent() ?? ""} disabled={busy()} onChange={(e) => setParent(e.currentTarget.value || null)}>
            <option value="">The top level</option>
            <For each={sorted()}>{(c) => <option value={c.id}>#{c.path}</option>}</For>
          </select>
        </label>
        <p class="fi-note"><Show when={valid()} fallback="Name it to see its channel.">Becomes <code>#{path()}</code>{props.mayMerge(parent(), kind()) ? "." : ", proposed to an admin."}</Show></p>
        <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
        <div class="flink-actions">
          <button type="button" class="btn ghost small" onClick={props.onClose}>Cancel</button>
          <button type="submit" class="btn primary small" disabled={!valid() || busy()}>{busy() ? "Adding…" : props.mayMerge(parent(), kind()) ? "Add step" : "Propose"}</button>
        </div>
      </Show>
    </form>
  );
}
