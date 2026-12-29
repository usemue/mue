// The pan-and-zoom canvas behind the Flow map and the org chart: HTML cards laid out by CSS, with
// arrows measured from the cards and drawn in an SVG layer, in canvas coordinates.
import { createSignal, onCleanup, onMount, type JSX } from "solid-js";

export type Box = { l: number; r: number; t: number; b: number };
type Side = "left" | "right" | "top" | "bottom";
export interface Routed<E> { edge: E; d: string; x: number; y: number }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const MIN_ZOOM = 0.2, MAX_ZOOM = 2;

/** Which sides an edge leaves and enters by: down to a later row, across a row, or back up (around the right). */
function sides(a: Box, b: Box): [Side, Side] {
  if (b.t >= a.b - 1) return ["bottom", "top"];
  if (a.t >= b.b - 1) return ["right", "right"];
  if (b.l >= a.r - 1) return ["right", "left"];
  if (a.l >= b.r - 1) return ["left", "right"];
  return ["right", "right"];
}

/** Where each card sits in the canvas, unscaled. */
export function boxes(canvas: HTMLElement, nodes: Map<string, HTMLElement>): (id: string) => Box | undefined {
  const origin = canvas.getBoundingClientRect();
  const k = origin.width / canvas.offsetWidth;
  return (id) => {
    const el = nodes.get(id);
    if (!el?.isConnected) return;
    const r = el.getBoundingClientRect();
    return { l: (r.left - origin.left) / k, r: (r.right - origin.left) / k, t: (r.top - origin.top) / k, b: (r.bottom - origin.top) / k };
  };
}

/** A curve for each edge between two placed cards; the curve's midpoint carries the label. Self-loops are skipped. */
export function routeEdges<E extends { from: string; to: string }>(edges: readonly E[], box: (id: string) => Box | undefined): Routed<E>[] {
  const routes = edges.flatMap((edge) => {
    const a = edge.from !== edge.to ? box(edge.from) : undefined, b = box(edge.to);
    return a && b ? [{ edge, a, b, sides: sides(a, b) }] : [];
  });
  // Each card side shares its length between the edges using it, ordered by where the other end is.
  const ports = new Map<string, { key: number; set: (f: number) => void }[]>();
  const port = (id: string, side: Side, key: number, set: (f: number) => void) => {
    const k = `${id}:${side}`;
    ports.set(k, [...(ports.get(k) ?? []), { key, set }]);
  };
  const centre = (p: Box) => ({ x: (p.l + p.r) / 2, y: (p.t + p.b) / 2 });
  const along = (s: Side, other: Box) => (s === "left" || s === "right" ? centre(other).y : centre(other).x);
  const ends = routes.map((r) => {
    const end = { f1: 0.5, f2: 0.5 };
    port(r.edge.from, r.sides[0], along(r.sides[0], r.b), (f) => { end.f1 = f; });
    port(r.edge.to, r.sides[1], along(r.sides[1], r.a), (f) => { end.f2 = f; });
    return end;
  });
  for (const list of ports.values()) {
    list.sort((x, y) => x.key - y.key);
    list.forEach((p, i) => p.set(list.length === 1 ? 0.5 : 0.2 + (0.6 * i) / (list.length - 1)));
  }
  const at = (p: Box, s: Side, f: number) => (s === "left" ? { x: p.l, y: p.t + (p.b - p.t) * f } : s === "right" ? { x: p.r, y: p.t + (p.b - p.t) * f } : { x: p.l + (p.r - p.l) * f, y: s === "top" ? p.t : p.b });
  return routes.map((r, i) => {
    const s = at(r.a, r.sides[0], ends[i]!.f1), e = at(r.b, r.sides[1], ends[i]!.f2);
    let c1, c2;
    const [f, t] = r.sides;
    if (f === "bottom") { const k = Math.max(24, (e.y - s.y) / 2); c1 = { x: s.x, y: s.y + k }; c2 = { x: e.x, y: e.y - k }; }
    else if (f === "right" && t === "left") { const k = Math.max(24, (e.x - s.x) / 2); c1 = { x: s.x + k, y: s.y }; c2 = { x: e.x - k, y: e.y }; }
    else if (f === "left") { const k = Math.max(24, (s.x - e.x) / 2); c1 = { x: s.x - k, y: s.y }; c2 = { x: e.x + k, y: e.y }; }
    else { const out = Math.max(s.x, e.x) + 26 + Math.min(24, Math.abs(s.y - e.y) / 20); c1 = { x: out, y: s.y }; c2 = { x: out, y: e.y }; }
    return { edge: r.edge, d: `M${s.x},${s.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${e.x},${e.y}`, x: (s.x + 3 * c1.x + 3 * c2.x + e.x) / 8, y: (s.y + 3 * c1.y + 3 * c2.y + e.y) / 8 };
  });
}

/**
 * The view of a canvas inside a viewport: Ctrl + wheel zooms at the pointer, Ctrl + drag (or one
 * finger) pans, pinch zooms, arrow keys, + − and 0 on the focused viewport. The plain wheel pans the
 * canvas, or with `scrollPage` is left to scroll the page around it. With `dragPans` a plain drag pans too
 * (what is draggable on the canvas stops its own pointerdown). Call during component setup and
 * give the two elements `ref={pz.viewportRef}` and `ref={pz.canvasRef}`.
 */
export function createPanZoom(opts: { onResize: () => void; scrollPage?: boolean; dragPans?: boolean; fit?: () => void }) {
  let viewport: HTMLDivElement | undefined;
  let canvas: HTMLDivElement | undefined;
  const [view, setView] = createSignal({ x: 24, y: 24, k: 1 });
  const zoomAt = (k: number, cx: number, cy: number) => {
    const v = view();
    const nk = clamp(k, MIN_ZOOM, MAX_ZOOM);
    setView({ k: nk, x: cx - ((cx - v.x) * nk) / v.k, y: cy - ((cy - v.y) * nk) / v.k });
  };
  const zoomCentre = (factor: number) => viewport && zoomAt(view().k * factor, viewport.clientWidth / 2, viewport.clientHeight / 2);
  const fit = (minimum = MIN_ZOOM, widthOnly = false) => {
    if (!viewport || !canvas) return;
    const [vw, vh, w, h] = [viewport.clientWidth, viewport.clientHeight, canvas.offsetWidth, canvas.offsetHeight];
    const k = clamp(widthOnly ? (vw - 32) / w : Math.min((vw - 32) / w, (vh - 32) / h), minimum, 1);
    setView({ k, x: Math.max(16, (vw - w * k) / 2), y: 16 });
  };
  /** Fit a box given in canvas coordinates, centred, no closer than 100%. */
  const fitBox = (b: Box, minimum = MIN_ZOOM) => {
    if (!viewport) return;
    const [vw, vh, w, h] = [viewport.clientWidth, viewport.clientHeight, b.r - b.l, b.b - b.t];
    const k = clamp(Math.min((vw - 48) / w, (vh - 48) / h), minimum, 1);
    setView({ k, x: (vw - w * k) / 2 - b.l * k, y: (vh - h * k) / 2 - b.t * k });
  };
  /** "Fit" (the button and 0): the page's own fit when it has one. */
  const fitAll = () => (opts.fit ?? fit)();
  const pan = (dx: number, dy: number) => setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  // Tabbing to a card off screen brings it into view.
  const reveal = (el: HTMLElement) => {
    if (!viewport) return;
    const v = viewport.getBoundingClientRect(), r = el.getBoundingClientRect();
    const dx = r.left < v.left + 16 ? v.left + 16 - r.left : r.right > v.right - 16 ? v.right - 16 - r.right : 0;
    const dy = r.top < v.top + 16 ? v.top + 16 - r.top : r.bottom > v.bottom - 16 ? v.bottom - 16 - r.bottom : 0;
    if (dx || dy) pan(dx, dy);
  };

  onMount(() => {
    const vp = viewport!, cv = canvas!;
    const observer = new ResizeObserver(() => opts.onResize());
    observer.observe(cv);
    const wheel = (e: WheelEvent) => {
      if (opts.scrollPage && !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? vp.clientHeight : 1;
      const r = vp.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(view().k * Math.exp(-e.deltaY * unit * 0.0025), e.clientX - r.left, e.clientY - r.top);
      else if (e.shiftKey && !e.deltaX) pan(-e.deltaY * unit, 0);
      else pan(-e.deltaX * unit, -e.deltaY * unit);
    };
    const pointers = new Map<number, { x: number; y: number }>();
    let moved = 0, suppressClick = false, pinch: { d: number; k: number } | null = null;
    const down = (e: PointerEvent) => {
      // A mouse pans with Ctrl (or ⌘) held, or with the middle button; touch and pen always pan.
      if (e.pointerType === "mouse" && !(e.button === 0 && (e.ctrlKey || e.metaKey || opts.dragPans)) && e.button !== 1) return;
      e.preventDefault(); // no text selection, no middle-button autoscroll
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = 0;
      suppressClick = false;
      if (pointers.size === 2) {
        const [p, q] = [...pointers.values()];
        pinch = { d: Math.hypot(p!.x - q!.x, p!.y - q!.y) || 1, k: view().k };
      }
    };
    const move = (e: PointerEvent) => {
      const last = pointers.get(e.pointerId);
      if (!last) return;
      const [dx, dy] = [e.clientX - last.x, e.clientY - last.y];
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch && pointers.size === 2) {
        const [p, q] = [...pointers.values()];
        const r = vp.getBoundingClientRect();
        zoomAt((pinch.k * Math.hypot(p!.x - q!.x, p!.y - q!.y)) / pinch.d, (p!.x + q!.x) / 2 - r.left, (p!.y + q!.y) / 2 - r.top);
        pan(dx / 2, dy / 2);
        suppressClick = true;
        return;
      }
      moved += Math.abs(dx) + Math.abs(dy);
      if (moved > 4) {
        if (!vp.hasPointerCapture(e.pointerId)) { vp.setPointerCapture(e.pointerId); vp.classList.add("dragging"); }
        suppressClick = true;
        pan(dx, dy);
      }
    };
    const up = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (!pointers.size) vp.classList.remove("dragging");
    };
    // A drag that started on a card must not open it; a still Ctrl + click opens it in a new tab as usual.
    const click = (e: MouseEvent) => { if (suppressClick) { e.preventDefault(); e.stopPropagation(); suppressClick = false; } };
    const key = (e: KeyboardEvent) => {
      if (e.target !== vp) return;
      const step = 80;
      const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      const m = moves[e.key];
      if (m) pan(m[0], m[1]);
      else if (e.key === "+" || e.key === "=") zoomCentre(1.2);
      else if (e.key === "-") zoomCentre(1 / 1.2);
      else if (e.key === "0") fitAll();
      else return;
      e.preventDefault();
    };
    const listeners: [string, (e: any) => void, AddEventListenerOptions?][] = [
      ["wheel", wheel, { passive: false }], ["pointerdown", down], ["pointermove", move], ["pointerup", up], ["pointercancel", up], ["click", click, { capture: true }], ["keydown", key],
    ];
    for (const [t, fn, o] of listeners) vp.addEventListener(t, fn, o);
    onCleanup(() => {
      observer.disconnect();
      for (const [t, fn, o] of listeners) vp.removeEventListener(t, fn, o);
    });
  });

  return {
    view, zoomCentre, fit, fitAll, fitBox, reveal, pan,
    viewportRef: (el: HTMLDivElement) => { viewport = el; },
    canvasRef: (el: HTMLDivElement) => { canvas = el; },
    canvas: () => canvas,
    /** The dot grid moves and scales with the canvas. */
    gridStyle: () => ({ "background-position": `${view().x}px ${view().y}px`, "background-size": `${24 * view().k}px ${24 * view().k}px` }),
    canvasStyle: () => ({ transform: `translate(${view().x}px, ${view().y}px) scale(${view().k})` }),
  };
}

export function ZoomControls(props: { pz: ReturnType<typeof createPanZoom>; children?: JSX.Element }) {
  return (
    <div class="flow-controls" role="group" aria-label="Zoom">
      <button class="btn ghost" aria-label="Zoom out" onClick={() => props.pz.zoomCentre(1 / 1.2)}>−</button>
      <span class="flow-zoom">{Math.round(props.pz.view().k * 100)}%</span>
      <button class="btn ghost" aria-label="Zoom in" onClick={() => props.pz.zoomCentre(1.2)}>+</button>
      <button class="btn ghost" onClick={() => props.pz.fitAll()}>Fit</button>
      {props.children}
    </div>
  );
}
