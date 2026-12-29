// The org chart's layout (ADR 0004, 0005): a tree, top-down, plus the relations a tree cannot hold.
// Each member hangs under its `manager:`; failing that, under the first of its teams that has a
// manager (other than itself). A team with a manager is a node under that manager, so the members
// it brings sit below it. Everything else is an extra edge: another managed team a member is in, and
// an agent's steward when the steward is not already the one above it.

export interface OrgMember { handle: string; manager: string | null; teams: string[]; steward?: string | null }
export interface OrgTeam { name: string; manager?: string | null }
/** `m:<handle>` or `t:<team>`, with its children in order: reports, then teams. */
export interface OrgNode { id: string; kids: OrgNode[] }
export interface OrgEdge { from: string; to: string; kind: "reports" | "team" | "also" | "steward" }

export const memberNode = (handle: string) => `m:${handle}`;
export const teamNode = (name: string) => `t:${name}`;

export function orgChart(members: readonly OrgMember[], teams: readonly OrgTeam[]): { roots: OrgNode[]; edges: OrgEdge[] } {
  const known = new Set(members.map((m) => m.handle));
  const led = teams.filter((t) => t.manager && known.has(t.manager));
  const ledBy = new Map(led.map((t) => [t.name, t.manager!] as const));
  // Who each node sits under.
  const parent = new Map<string, string>();
  for (const t of led) parent.set(teamNode(t.name), memberNode(t.manager!));
  for (const m of members) {
    const via = m.teams.find((t) => ledBy.has(t) && ledBy.get(t) !== m.handle);
    if (m.manager && known.has(m.manager) && m.manager !== m.handle) parent.set(memberNode(m.handle), memberNode(m.manager));
    else if (via) parent.set(memberNode(m.handle), teamNode(via));
  }
  // A cycle cannot pass the compiler, but a stale page should still draw: cut it where it is found.
  const cut = (id: string) => {
    const seen = new Set<string>();
    for (let p: string | undefined = id; p; p = parent.get(p)) {
      if (seen.has(p)) { parent.delete(p); return; }
      seen.add(p);
    }
  };
  const ids = [...members.map((m) => memberNode(m.handle)), ...led.map((t) => teamNode(t.name))];
  for (const id of ids) cut(id);
  const kids = new Map<string, string[]>();
  for (const id of ids) {
    const p = parent.get(id);
    if (p) kids.set(p, [...(kids.get(p) ?? []), id]);
  }
  const build = (id: string): OrgNode => ({ id, kids: (kids.get(id) ?? []).map(build) });
  const roots = ids.filter((id) => !parent.has(id)).map(build);

  const edges: OrgEdge[] = [];
  for (const [child, p] of parent) edges.push({ from: p, to: child, kind: child.startsWith("t:") ? "team" : "reports" });
  for (const m of members) {
    const id = memberNode(m.handle);
    const above = parent.get(id);
    // Other managed teams it is in: their managers are above it too.
    for (const t of m.teams) if (ledBy.has(t) && ledBy.get(t) !== m.handle && teamNode(t) !== above) edges.push({ from: teamNode(t), to: id, kind: "also" });
    const over = above?.startsWith("t:") ? memberNode(ledBy.get(above.slice(2))!) : above;
    if (m.steward && known.has(m.steward) && m.steward !== m.handle && memberNode(m.steward) !== over) edges.push({ from: memberNode(m.steward), to: id, kind: "steward" });
  }
  return { roots, edges };
}
