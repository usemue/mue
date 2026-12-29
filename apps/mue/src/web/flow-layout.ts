// The flow canvas's layout: channels nest in their parent's frame. Inside a frame, the steps that hand work
// to each other run left to right in columns (longest-path ranks, ordered to keep arrows from crossing);
// steps with no route at that level are packed in a grid underneath, and frames with no route stack downward.
// An edge between two channels counts for the pair of siblings that contain them (implement → review
// inside dev; routines → dev at the top). Positions are canvas coordinates of each step's top-left corner;
// frames are derived from the steps inside them, so a step moved by hand carries its frame along.

export interface FlowChannel { id: string; path: string; parent_id: string | null }
export interface FlowLink { from: string; to: string }
export interface Point { x: number; y: number }
export interface Box { l: number; t: number; r: number; b: number }

export const NODE_W = 228, NODE_H = 64;
/** Frame padding: the title strip on top, the rest around. */
export const PAD = { top: 64, side: 28, bottom: 48 };
const COL_GAP = 112, ROW_GAP = 36, BLOCK_GAP = 56, GRID_COLS = 3;

/** The channel tree: parent → children in path order (null holds the top level). */
export function childrenOf(channels: readonly FlowChannel[]): Map<string | null, string[]> {
  const ids = new Set(channels.map((c) => c.id));
  const kids = new Map<string | null, string[]>();
  for (const c of [...channels].sort((a, b) => a.path.localeCompare(b.path))) {
    const p = c.parent_id && ids.has(c.parent_id) ? c.parent_id : null;
    kids.set(p, [...(kids.get(p) ?? []), c.id]);
  }
  return kids;
}

/** Lift every edge to the siblings under the two ends' closest common parent; ancestor ↔ descendant edges order nothing. */
function liftLinks(channels: readonly FlowChannel[], links: readonly FlowLink[]) {
  const byId = new Map(channels.map((c) => [c.id, c] as const));
  const parentOf = (id: string) => { const p = byId.get(id)?.parent_id; return p && byId.has(p) ? p : null; };
  const chain = (id: string): string[] => { const out = [id]; for (let p = parentOf(id); p; p = parentOf(p)) out.unshift(p); return out; };
  const pairs = new Map<string | null, [string, string][]>();
  // Channels work arrives at from outside their parent: where a pipeline starts when it loops.
  const entered = new Set<string>();
  for (const l of links) {
    if (!byId.has(l.from) || !byId.has(l.to)) continue;
    const a = chain(l.from), b = chain(l.to);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    if (i === a.length || i === b.length) continue;
    for (let j = i + 1; j < b.length; j++) entered.add(b[j]!);
    const key = i === 0 ? null : a[i - 1]!;
    pairs.set(key, [...(pairs.get(key) ?? []), [a[i]!, b[i]!]]);
  }
  return { pairs, entered };
}

/** Auto layout: where each step without sub-channels sits. */
export function layoutFlow(channels: readonly FlowChannel[], links: readonly FlowLink[]): Map<string, Point> {
  const kids = childrenOf(channels);
  const { pairs, entered } = liftLinks(channels, links);
  const out = new Map<string, Point>();
  // Each block is laid out at the origin, then moved into place; a frame's size includes its padding.
  type Block = { w: number; h: number; place: (x: number, y: number) => void };
  const block = (id: string): Block => {
    if (!kids.get(id)?.length) return { w: NODE_W, h: NODE_H, place: (x, y) => out.set(id, { x, y }) };
    const inner = arrange(id);
    return { w: inner.w + 2 * PAD.side, h: inner.h + PAD.top + PAD.bottom, place: (x, y) => inner.place(x + PAD.side, y + PAD.top) };
  };
  const arrange = (parent: string | null): Block => {
    const ids = kids.get(parent) ?? [];
    const level = (pairs.get(parent) ?? []).filter(([a, b]) => a !== b);
    const linked = new Set(level.flat());
    const blocks = new Map(ids.map((id) => [id, block(id)] as const));
    const parts: Block[] = [];

    // 1. The steps that hand work on: one column per rank, each column centred on the tallest.
    const flowing = ids.filter((id) => linked.has(id));
    if (flowing.length) {
      const rank = ranks(flowing, level, entered);
      const columns: string[][] = [];
      for (const id of flowing) (columns[rank.get(id)!] ??= []).push(id);
      const cols = columns.filter((c) => c);
      // Barycentre ordering: each column follows the average position of what feeds it, then of what it feeds.
      const pos = new Map<string, number>();
      const index = (col: string[]) => col.forEach((id, i) => pos.set(id, i));
      cols.forEach(index);
      const sweep = (col: string[], near: (id: string) => string[]) => {
        const score = (id: string) => { const n = near(id).filter((x) => pos.has(x) && x !== id); return n.length ? n.reduce((s, x) => s + pos.get(x)!, 0) / n.length : pos.get(id)!; };
        const scored = col.map((id) => [id, score(id)] as const);
        col.splice(0, col.length, ...scored.sort((a, b) => a[1] - b[1]).map(([id]) => id));
        index(col);
      };
      const preds = (id: string) => level.filter(([, b]) => b === id).map(([a]) => a);
      const succs = (id: string) => level.filter(([a]) => a === id).map(([, b]) => b);
      for (let pass = 0; pass < 2; pass++) {
        for (const col of cols.slice(1)) sweep(col, preds);
        for (const col of cols.slice(0, -1).reverse()) sweep(col, succs);
      }
      const colW = cols.map((c) => Math.max(...c.map((id) => blocks.get(id)!.w)));
      const colH = cols.map((c) => c.reduce((s, id) => s + blocks.get(id)!.h, 0) + ROW_GAP * (c.length - 1));
      const h = Math.max(...colH);
      const w = colW.reduce((s, x) => s + x, 0) + COL_GAP * (cols.length - 1);
      parts.push({ w, h, place: (x0, y0) => {
        let x = x0;
        cols.forEach((col, i) => {
          let y = y0 + (h - colH[i]!) / 2;
          for (const id of col) { const b = blocks.get(id)!; b.place(x, y); y += b.h + ROW_GAP; }
          x += colW[i]! + COL_GAP;
        });
      } });
    }

    // 2. Steps with no route at this level: a grid, path order.
    const loose = ids.filter((id) => !linked.has(id) && !kids.get(id)?.length);
    if (loose.length) {
      const n = Math.min(GRID_COLS, loose.length), rows = Math.ceil(loose.length / n);
      parts.push({ w: n * NODE_W + (n - 1) * 24, h: rows * NODE_H + (rows - 1) * 24, place: (x0, y0) => {
        loose.forEach((id, i) => blocks.get(id)!.place(x0 + (i % n) * (NODE_W + 24), y0 + Math.floor(i / n) * (NODE_H + 24)));
      } });
    }

    // 3. Frames with no route at this level stack downward, path order.
    for (const id of ids) if (!linked.has(id) && kids.get(id)?.length) parts.push(blocks.get(id)!);

    const w = Math.max(0, ...parts.map((p) => p.w));
    const h = parts.reduce((s, p) => s + p.h, 0) + BLOCK_GAP * Math.max(0, parts.length - 1);
    return { w, h, place: (x, y) => { for (const p of parts) { p.place(x, y); y += p.h + BLOCK_GAP; } } };
  };
  arrange(null).place(0, 0);
  return out;
}

/** Each frame's box around the steps inside it (nested frames included), from wherever the steps now sit. */
export function frames(channels: readonly FlowChannel[], at: (id: string) => Point | undefined): Map<string, Box> {
  const kids = childrenOf(channels);
  const out = new Map<string, Box>();
  const visit = (id: string): Box | undefined => {
    const list = kids.get(id);
    if (!list?.length) {
      const p = at(id);
      return p && { l: p.x, t: p.y, r: p.x + NODE_W, b: p.y + NODE_H };
    }
    const inner = list.map(visit).filter((b): b is Box => !!b);
    if (!inner.length) return undefined;
    const box = { l: Math.min(...inner.map((b) => b.l)) - PAD.side, t: Math.min(...inner.map((b) => b.t)) - PAD.top, r: Math.max(...inner.map((b) => b.r)) + PAD.side, b: Math.max(...inner.map((b) => b.b)) + PAD.bottom };
    out.set(id, box);
    return box;
  };
  for (const id of kids.get(null) ?? []) visit(id);
  return out;
}

/** Every step under a frame (the steps a frame drag moves). */
export function leavesUnder(channels: readonly FlowChannel[], id: string): string[] {
  const kids = childrenOf(channels);
  const out: string[] = [];
  const visit = (x: string) => { const list = kids.get(x); if (list?.length) list.forEach(visit); else out.push(x); };
  visit(id);
  return out;
}

/** Longest-path ranks; edges that close a cycle are ignored. The search starts where work starts: channels
 *  nothing here hands to, then channels work enters from outside, then the rest, each in path order. */
function ranks(ids: readonly string[], pairs: readonly [string, string][], entered: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, string[]>();
  const incoming = new Set<string>();
  for (const [a, b] of pairs) if (a !== b) { out.set(a, [...(out.get(a) ?? []), b]); incoming.add(b); }
  const start = (id: string) => (!incoming.has(id) ? 0 : entered.has(id) ? 1 : 2);
  const state = new Map<string, "open" | "done">();
  const order: string[] = [];
  const forward: [string, string][] = [];
  const visit = (id: string) => {
    state.set(id, "open");
    for (const next of out.get(id) ?? []) {
      if (state.get(next) === "open") continue; // back edge: a loop such as review → implement
      forward.push([id, next]);
      if (!state.has(next)) visit(next);
    }
    state.set(id, "done");
    order.unshift(id);
  };
  for (const id of [...ids].sort((x, y) => start(x) - start(y))) if (!state.has(id)) visit(id);
  const rank = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const id of order) for (const [a, b] of forward) if (a === id) rank.set(b, Math.max(rank.get(b)!, rank.get(a)! + 1));
  return rank;
}

// ---- Edges ----

type Side = "left" | "right" | "top" | "bottom";
export interface Route<E> { edge: E; d: string; x: number; y: number; back: boolean }

/** Which sides an edge leaves and enters by: forward to a later column, down or up to a step clearly below or
 *  above, or back to an earlier column of the same band (under both steps, so loops read as loops). */
function sides(a: Box, b: Box): [Side, Side] {
  if (b.l >= a.r - 1) return ["right", "left"];
  // Well below or above (another frame further down): straight down or up, not a loop.
  if (b.t >= a.b + 40 || (b.t >= a.b - 1 && b.r > a.l)) return ["bottom", "top"];
  if (a.t >= b.b + 40 || (a.t >= b.b - 1 && b.r > a.l)) return ["top", "bottom"];
  if (b.r <= a.l + 1) return ["bottom", "bottom"];
  return ["right", "right"];
}

const LANE_GAP = 9, BEND = 26;

/** A curve for each edge between two placed boxes; the label sits where the curve is easiest to read.
 *  A forward edge that would cut through another step (`obstacles`) runs in a lane over the steps it spans;
 *  an edge back to an earlier column runs in a lane under them. Lanes that overlap are stacked apart.
 *  A self-loop is a small arc off the step's top-right corner. */
export function routeFlow<E extends FlowLink>(edges: readonly E[], box: (id: string) => Box | undefined, obstacles: readonly Box[] = []): Route<E>[] {
  const routes = edges.flatMap((edge) => {
    const a = box(edge.from), b = box(edge.to);
    return a && b ? [{ edge, a, b, sides: edge.from === edge.to ? (["top", "right"] as [Side, Side]) : sides(a, b) }] : [];
  });
  // Each box side shares its length between the edges using it, ordered by where the other end is.
  const ports = new Map<string, { key: number; set: (f: number) => void }[]>();
  const port = (id: string, side: Side, key: number, set: (f: number) => void) => {
    const k = `${id}:${side}`;
    ports.set(k, [...(ports.get(k) ?? []), { key, set }]);
  };
  const centre = (p: Box) => ({ x: (p.l + p.r) / 2, y: (p.t + p.b) / 2 });
  const along = (s: Side, other: Box) => (s === "left" || s === "right" ? centre(other).y : centre(other).x);
  const ends = routes.map((r) => {
    const end = { f1: 0.5, f2: 0.5 };
    if (r.edge.from === r.edge.to) return { f1: 0.78, f2: 0.3 };
    port(r.edge.from, r.sides[0], along(r.sides[0], r.b), (f) => { end.f1 = f; });
    port(r.edge.to, r.sides[1], along(r.sides[1], r.a), (f) => { end.f2 = f; });
    return end;
  });
  for (const list of ports.values()) {
    list.sort((x, y) => x.key - y.key);
    list.forEach((p, i) => p.set(list.length === 1 ? 0.5 : 0.22 + (0.56 * i) / (list.length - 1)));
  }
  const at = (p: Box, s: Side, f: number) => (s === "left" ? { x: p.l, y: p.t + (p.b - p.t) * f } : s === "right" ? { x: p.r, y: p.t + (p.b - p.t) * f } : { x: p.l + (p.r - p.l) * f, y: s === "top" ? p.t : p.b });
  /** Steps between two x positions that share the band the two ends sit in (not ones in a frame far above or below). */
  const between = (x1: number, x2: number, a: Box, b: Box) => {
    const top = Math.min(a.t, b.t) - 8, bottom = Math.max(a.b, b.b) + 8;
    return obstacles.filter((o) => !(o.l === a.l && o.t === a.t) && !(o.l === b.l && o.t === b.t) && o.l < Math.max(x1, x2) - 4 && o.r > Math.min(x1, x2) + 4 && o.t < bottom && o.b > top);
  };
  type Lane = { i: number; side: "over" | "under"; base: number; x1: number; x2: number; level: number };
  const lanes: Lane[] = [];
  const geo = routes.map((r, i) => {
    const s = at(r.a, r.sides[0], ends[i]!.f1), e = at(r.b, r.sides[1], ends[i]!.f2);
    const [f, t] = r.sides;
    if (r.edge.from !== r.edge.to && f === "right" && t === "left") {
      const lo = Math.min(s.y, e.y) - 10, hi = Math.max(s.y, e.y) + 10;
      const near = between(s.x, e.x, r.a, r.b);
      if (near.some((o) => o.t < hi && o.b > lo)) lanes.push({ i, side: "over", base: Math.min(s.y, e.y, ...near.map((o) => o.t)) - 18, x1: s.x, x2: e.x, level: 0 });
    } else if (f === "bottom" && t === "bottom") {
      const near = between(s.x, e.x, r.a, r.b);
      lanes.push({ i, side: "under", base: Math.max(s.y, e.y, ...near.map((o) => o.b)) + 22, x1: Math.min(s.x, e.x), x2: Math.max(s.x, e.x), level: 0 });
    }
    return { s, e };
  });
  // Shorter lanes hug the steps; a longer lane that overlaps one already placed moves one level out.
  const placed: Lane[] = [];
  for (const l of [...lanes].sort((a, b) => Math.abs(a.x2 - a.x1) - Math.abs(b.x2 - b.x1))) {
    const lo = Math.min(l.x1, l.x2) - BEND, hi = Math.max(l.x1, l.x2) + BEND;
    const used = new Set(placed.filter((p) => p.side === l.side && Math.abs(p.base - l.base) < 80 && Math.min(p.x1, p.x2) < hi && Math.max(p.x1, p.x2) > lo).map((p) => p.level));
    while (used.has(l.level)) l.level++;
    placed.push(l);
  }
  const laneOf = new Map(lanes.map((l) => [l.i, l] as const));
  return routes.map((r, i) => {
    const { s, e } = geo[i]!;
    const [f, t] = r.sides;
    const lane = laneOf.get(i);
    if (lane) {
      const y = lane.side === "over" ? lane.base - lane.level * LANE_GAP : lane.base + lane.level * LANE_GAP;
      if (lane.side === "over") {
        // Out of the right side, up (or down) into the lane, along it, and into the target's left side.
        const d = `M${s.x},${s.y} C${s.x + BEND},${s.y} ${s.x + BEND},${y} ${s.x + 2 * BEND},${y} L${e.x - 2 * BEND},${y} C${e.x - BEND},${y} ${e.x - BEND},${e.y} ${e.x},${e.y}`;
        return { edge: r.edge, d, x: (s.x + e.x) / 2, y: y - 2, back: false };
      }
      const dir = e.x < s.x ? -1 : 1;
      const d = `M${s.x},${s.y} C${s.x},${y} ${s.x},${y} ${s.x + dir * BEND},${y} L${e.x - dir * BEND},${y} C${e.x},${y} ${e.x},${y} ${e.x},${e.y}`;
      return { edge: r.edge, d, x: (s.x + e.x) / 2, y: y + 2, back: true };
    }
    let c1, c2;
    if (r.edge.from === r.edge.to) { c1 = { x: s.x, y: s.y - 40 }; c2 = { x: e.x + 44, y: e.y }; }
    else if (f === "right" && t === "left") { const k = Math.max(32, (e.x - s.x) / 2); c1 = { x: s.x + k, y: s.y }; c2 = { x: e.x - k, y: e.y }; }
    else if (f === "bottom") { const k = Math.max(24, (e.y - s.y) / 2); c1 = { x: s.x, y: s.y + k }; c2 = { x: e.x, y: e.y - k }; }
    else if (f === "top") { const k = Math.max(24, (s.y - e.y) / 2); c1 = { x: s.x, y: s.y - k }; c2 = { x: e.x, y: e.y + k }; }
    else { const out = Math.max(s.x, e.x) + 36; c1 = { x: out, y: s.y }; c2 = { x: out, y: e.y }; }
    // The curve's midpoint (t = 0.5) carries the label.
    const mx = (s.x + 3 * c1.x + 3 * c2.x + e.x) / 8, my = (s.y + 3 * c1.y + 3 * c2.y + e.y) / 8;
    return { edge: r.edge, d: `M${s.x},${s.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${e.x},${e.y}`, x: mx, y: r.edge.from === r.edge.to ? my - 8 : my, back: false };
  });
}

/** Where a new step goes, and whether it had to overlap something to stay next to its parent. */
export interface Placement { at: Point; crowded: boolean }

/**
 * Where a step just added under `parent` (null: the top level) goes on a canvas already laid out, without moving
 * anything. Under its parent's lowest step, else right of its steps, else further out (down, right, left, up),
 * taking the first spot where the new card covers nothing and its parent's frame, and every frame around that,
 * grow over no other card or frame (an overlap already there may stay, not grow). A parent that had no steps yet
 * first offers its card's place to its first one (its card becomes the frame around it). On the top level:
 * `fallback`, then down past anything it would cover. When no spot near the parent is clear (`crowded`): the
 * spot one card step out that covers the least, so the frame stays where it is. `round` is applied to every spot
 * tried (the canvas's grid), so what is checked is what is saved.
 */
export function placeNewStep(channels: readonly FlowChannel[], at: (id: string) => Point | undefined, parent: string | null, fallback: Point, round: (v: number) => number = (v) => v): Placement {
  const GAP = 32;
  const kids = childrenOf(channels);
  const byId = new Map(channels.map((c) => [c.id, c] as const));
  const chain = (id: string) => { const out: string[] = []; for (let x = byId.get(id)?.parent_id ?? null; x; x = byId.get(x)?.parent_id ?? null) out.push(x); return out; };
  const card = (p: Point): Box => ({ l: p.x, t: p.y, r: p.x + NODE_W, b: p.y + NODE_H });
  const pt = (p: Point): Point => ({ x: round(p.x), y: round(p.y) });
  // The frames the new step sits in grow around it; every other step and frame is in the way.
  const mine = parent ? [parent, ...chain(parent)] : [];
  const leaves = channels.filter((c) => !kids.get(c.id)?.length && c.id !== parent).flatMap((c) => { const q = at(c.id); return q ? [{ id: c.id, box: { l: q.x - GAP, t: q.y - GAP, r: q.x + NODE_W + GAP, b: q.y + NODE_H + GAP } }] : []; });
  const frameBoxes = frames(channels, at);
  const others = [...frameBoxes].filter(([id]) => !mine.includes(id)).map(([id, box]) => ({ id, box }));
  const hit = (b: Box, list: readonly { id: string; box: Box }[]) => list.find(({ box: o }) => overlap(b, o));
  const steps = parent ? leavesUnder(channels, parent).map(at).filter((p): p is Point => !!p) : [];
  if (!steps.length) {
    let p = pt(fallback);
    for (let n = 0; n < 200; n++) {
      const h = hit(card(p), [...leaves, ...others]);
      if (!h) break;
      p = pt({ x: p.x, y: h.box.b + (frameBoxes.has(h.id) ? GAP : 0) });
    }
    return { at: p, crowded: false };
  }
  const NEW = "\u0000new";
  const withNew = [...channels, { id: NEW, path: `${byId.get(parent!)?.path ?? ""}/\uffff`, parent_id: parent }];
  const inside = (id: string, f: string) => id === f || chain(id).includes(f);
  // How much more of other cards and frames the frames around the new step cover with it at `p`: every card and
  // frame neither inside them nor around them. An overlap already there (dragged so) may stay as it is.
  const grows = (p: Point) => {
    let more = 0;
    const grown = frames(withNew, (id) => (id === NEW ? p : at(id)));
    for (const f of mine) {
      const box = grown.get(f)!, was = frameBoxes.get(f);
      for (const c of channels) {
        if (inside(c.id, f) || inside(f, c.id)) continue;
        const q = at(c.id);
        const o = kids.get(c.id)?.length ? frameBoxes.get(c.id) : q && card(q);
        if (o) more += Math.max(0, covered(box, o) - (was ? covered(was, o) : 0));
      }
    }
    return more;
  };
  const clear = (p: Point) => !hit(card(p), [...leaves, ...others]) && grows(p) === 0;
  const lowest = [...steps].sort((a, b) => b.y - a.y || a.x - b.x)[0]!;
  const top = Math.min(...steps.map((q) => q.y)), left = Math.min(...steps.map((q) => q.x)), right = Math.max(...steps.map((q) => q.x));
  const DX = NODE_W + GAP * 2, DY = NODE_H + GAP;
  const own = kids.get(parent!)?.length ? [] : [steps[0]!];
  const tries: Point[] = [...own];
  for (let k = 1; k <= 12; k++) tries.push({ x: lowest.x, y: lowest.y + DY * k }, { x: right + DX * k, y: top }, { x: left - DX * k, y: top }, { x: left, y: top - DY * k });
  const spots = tries.map(pt);
  const free = spots.find(clear);
  if (free) return { at: free, crowded: false };
  // Walled in: of the spots one card step out, the one that covers least of the cards and frames around it.
  const cost = (p: Point) => [...leaves, ...others].reduce((n, { box }) => n + covered(card(p), box), grows(p));
  const near = spots.slice(0, own.length + 4);
  return { at: near.reduce((best, p) => (cost(p) < cost(best) ? p : best)), crowded: true };
}

/**
 * What New step saves: every step where it is now and the new one (`id`) at its spot. Computed from the canvas as
 * it was before the step was created, so a live update that lays the canvas out again with the newcomer in it
 * (which can arrive before the create's own response) moves nothing.
 */
export function newStepPositions(channels: readonly FlowChannel[], at: (id: string) => Point | undefined, parent: string | null, id: string, fallback: Point, round?: (v: number) => number): { positions: Record<string, Point>; crowded: boolean } {
  const before = channels.filter((c) => c.id !== id);
  const positions: Record<string, Point> = {};
  for (const c of before) { const q = at(c.id); if (q) positions[c.id] = { ...q }; }
  const place = placeNewStep(before, (x) => positions[x], parent, fallback, round);
  return { positions: { ...positions, [id]: place.at }, crowded: place.crowded };
}

const overlap = (a: Box, b: Box) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const covered = (a: Box, b: Box) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t));

// ---- Experiments (ADR 0008) ----

/** The virtual step that counts an experiment's out: not a channel, drawn where the arms' exits to out meet. */
export const counterId = (router: string) => `out:${router}`;
export const isCounter = (id: string) => id.startsWith("out:");

export interface FlowExit { name: string; kind: string; closes?: string }
export interface ExitEdge { from: string; to: string; exits: FlowExit[]; on_error: boolean; threads: number }

/**
 * Draw every exit through an experiment's out label via that router's counter: an arm's `closes` exit goes to the
 * counter, and the counter goes on to out.to (`threads`: the segments that reached out). The counters are steps for
 * the layout, in the router's frame, so `layoutFlow` and `routeFlow` place and route them like any other.
 */
export function withCounters<E extends ExitEdge>(
  channels: readonly FlowChannel[], edges: readonly E[], experiments: readonly { id: string; to: string | null; out_n: number | null }[],
): { channels: FlowChannel[]; edges: ExitEdge[] } {
  const byId = new Map(channels.map((c) => [c.id, c] as const));
  const out: ExitEdge[] = [];
  const counters = new Map<string, FlowChannel>();
  const counter = (router: string, to: string) => {
    const r = byId.get(router);
    if (!r) return null;
    if (!counters.has(router)) {
      counters.set(router, { id: counterId(router), path: `${r.path}/out`, parent_id: r.parent_id });
      const x = experiments.find((e) => e.id === router);
      out.push({ from: counterId(router), to: x?.to ?? to, exits: [{ name: "out", kind: "settle" }], on_error: false, threads: x?.out_n ?? 0 });
    }
    return counterId(router);
  };
  for (const e of edges) {
    const closing = e.exits.filter((x) => x.closes && byId.has(x.closes));
    const rest = e.exits.filter((x) => !closing.includes(x));
    for (const router of new Set(closing.map((x) => x.closes!))) {
      const c = counter(router, e.to);
      if (c) out.push({ from: e.from, to: c, exits: closing.filter((x) => x.closes === router), on_error: false, threads: rest.length || e.on_error ? 0 : e.threads });
    }
    if (!closing.length) out.push(e);
    else if (rest.length || e.on_error) out.push({ ...e, exits: rest });
  }
  return { channels: [...channels, ...counters.values()], edges: out };
}

export type StepKind = "agent" | "people" | "code" | "conversation";
/** How many steps of each kind there are. A/B routers are channels too, but they are tests, not steps. */
export function stepKinds(designs: readonly { id: string; kind: StepKind }[], routers: { has(id: string): boolean }): Record<StepKind, number> {
  const n: Record<StepKind, number> = { agent: 0, people: 0, code: 0, conversation: 0 };
  for (const d of designs) if (!routers.has(d.id)) n[d.kind]++;
  return n;
}
