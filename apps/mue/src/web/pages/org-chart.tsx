import { A } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import { boxes, createPanZoom, routeEdges, ZoomControls, type Routed } from "../canvas.tsx";
import { memberNode, orgChart, type OrgEdge, type OrgNode } from "../org-layout.ts";
import { Avatar } from "./common.tsx";

interface Member { handle: string; name: string; kind: string; role: string; teams: string[]; manager: string | null; steward: string | null; disabled: boolean }
interface Team { name: string; title: string; manager?: string | null }

const RELATION: Record<OrgEdge["kind"], string> = { reports: "reports to", team: "is led by", also: "is in team", steward: "is stewarded by" };

/** People as a diagram (ADR 0004, 0005): who reports to whom, the teams a manager leads, and agents' stewards.
 *  The same canvas as Flow; the wheel scrolls the page, Ctrl + wheel zooms, Ctrl + drag pans. */
export function OrgChart(props: { members: Member[]; teams: Team[] }) {
  const chart = createMemo(() => orgChart(props.members, props.teams));
  const byHandle = createMemo(() => new Map(props.members.map((m) => [m.handle, m] as const)));
  const byTeam = createMemo(() => new Map(props.teams.map((t) => [t.name, t] as const)));
  const teamSize = (name: string) => props.members.filter((m) => m.teams.includes(name)).length;
  const [focus, setFocus] = createSignal<string | null>(null);
  const direction = (e: OrgEdge, id: string | null) => ({ in: !!id && e.to === id, out: !!id && e.from === id });
  // A secondary team line shows only for the team or member in focus: every agent in a led team would draw one.
  const shown = (e: OrgEdge) => e.kind !== "also" || focus() === e.from || focus() === e.to;

  const nodes = new Map<string, HTMLElement>();
  const [drawn, setDrawn] = createSignal<Routed<OrgEdge>[]>([]);
  const [size, setSize] = createSignal({ w: 0, h: 0 });
  const measure = () => {
    const canvas = pz.canvas();
    if (!canvas || !canvas.offsetWidth) return;
    setSize({ w: canvas.offsetWidth, h: canvas.offsetHeight });
    setDrawn(routeEdges(chart().edges, boxes(canvas, nodes)));
  };
  const pz = createPanZoom({ onResize: measure, scrollPage: true });
  let placed = false;
  createEffect(on(chart, () => {
    const f = requestAnimationFrame(() => {
      measure();
      if (!placed && pz.canvas()?.offsetWidth) { placed = true; pz.fit(0.5); }
    });
    onCleanup(() => cancelAnimationFrame(f));
  }));

  const hover = (id: string) => ({
    onMouseEnter: () => setFocus(id), onMouseLeave: () => setFocus(null),
    onFocus: (e: FocusEvent) => { setFocus(id); pz.reveal(e.currentTarget as HTMLElement); }, onBlur: () => setFocus(null),
  });
  const MemberCard = (props: { m: Member }) => (
    <A href={`/queue?member=${props.m.handle}`} ref={(el) => nodes.set(memberNode(props.m.handle), el)} class="flow-card org-card" draggable={false}
      classList={{ hot: focus() === memberNode(props.m.handle), disabled: props.m.disabled }} {...hover(memberNode(props.m.handle))}>
      <span class="org-card-name"><Avatar m={props.m} small /><span class="strong">{props.m.name || props.m.handle}</span></span>
      <span class="flow-card-title">@{props.m.handle} · {props.m.role}{props.m.disabled ? " · suspended" : ""}</span>
    </A>
  );
  const TeamCard = (props: { t: Team }) => {
    const count = () => teamSize(props.t.name);
    return (
      <A href="/config?path=people/teams.yaml" ref={(el) => nodes.set(`t:${props.t.name}`, el)} class="flow-card org-card org-team" draggable={false}
        classList={{ hot: focus() === `t:${props.t.name}` }} {...hover(`t:${props.t.name}`)}>
        <span class="org-card-name"><span class="role-tag">Team</span><span class="strong">{props.t.title}</span></span>
        <span class="flow-card-title">#{props.t.name} · {count()} {count() === 1 ? "member" : "members"}</span>
      </A>
    );
  };
  const Node = (p: { n: OrgNode }): JSX.Element => {
    const card = () => p.n.id.startsWith("m:")
      ? <Show when={byHandle().get(p.n.id.slice(2))}>{(m) => <MemberCard m={m()} />}</Show>
      : <Show when={byTeam().get(p.n.id.slice(2))}>{(t) => <TeamCard t={t()} />}</Show>;
    return (
      <div class="org-node">{card()}
        <Show when={p.n.kids.length}><div class="org-kids"><For each={p.n.kids}>{(k) => <Node n={k} />}</For></div></Show>
      </div>
    );
  };
  const name = (id: string) => (id.startsWith("m:") ? `@${id.slice(2)}` : `team ${byTeam().get(id.slice(2))?.title ?? id.slice(2)}`);

  return (
    <div class="org-chart">
      <div class="flow-legend muted small">
        <span aria-hidden="true"><svg width="28" height="8"><path d="M0,4 H28" class="flow-edge org-k-reports" /></svg>Reports to</span>
        <span aria-hidden="true"><svg width="28" height="8"><path d="M0,4 H28" class="flow-edge org-k-also" /></svg>Also in a led team (on hover)</span>
        <span aria-hidden="true"><svg width="28" height="8"><path d="M0,4 H28" class="flow-edge org-k-steward" /></svg>An agent's steward</span>
        <span class="flow-hint fine">Ctrl + scroll to zoom · Ctrl + drag to pan</span>
        <span class="flow-hint coarse">Pinch to zoom · drag to pan</span>
      </div>
      <div ref={pz.viewportRef} class="flow-viewport org-viewport" tabIndex={0} role="region" aria-label="Org chart. Arrow keys move it, plus and minus zoom, 0 fits it to the screen." style={pz.gridStyle()}>
        <div class="flow-canvas" ref={pz.canvasRef} classList={{ focusing: !!focus() }} style={pz.canvasStyle()}>
          <div class="org-roots"><For each={chart().roots}>{(n) => <Node n={n} />}</For></div>
          <svg class="flow-edges" width={size().w} height={size().h} aria-hidden="true">
            <defs><marker id="org-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke" /></marker></defs>
            <For each={drawn()}>{(e) => <Show when={shown(e.edge)}><path d={e.d} class={`flow-edge org-k-${e.edge.kind}`} classList={direction(e.edge, focus())} marker-end="url(#org-arrow)" /></Show>}</For>
          </svg>
        </div>
        <ZoomControls pz={pz} />
      </div>
      <ul class="sr-only" aria-label="Relations between members">
        <For each={chart().edges}>{(e) => <li>{name(e.to)} {RELATION[e.kind]} {e.kind === "also" ? name(e.from).replace(/^team /, "") : name(e.from)}</li>}</For>
      </ul>
    </div>
  );
}
