import { describe, expect, test } from "bun:test";
import { orgChart, type OrgMember, type OrgNode } from "../src/web/org-layout.ts";

const m = (handle: string, manager: string | null = null, teams: string[] = [], steward: string | null = null): OrgMember => ({ handle, manager, teams, steward });
const shape = (n: OrgNode): unknown => (n.kids.length ? { [n.id]: n.kids.map(shape) } : n.id);

describe("org layout", () => {
  test("members hang under their manager; a managed team hangs under its manager with the members it brings", () => {
    const { roots, edges } = orgChart(
      [m("ada", null, ["people"]), m("bob", "ada", ["people"]), m("claude", null, ["agents"], "ada"), m("codex", "bob", ["agents"], "ada")],
      [{ name: "agents", manager: "bob" }, { name: "people" }],
    );
    expect(roots.map(shape)).toEqual([{ "m:ada": [{ "m:bob": ["m:codex", { "t:agents": ["m:claude"] }] }] }]);
    // codex has its own manager, so its team is an extra line; claude's steward ada is not above it directly.
    expect(edges.filter((e) => e.kind === "also")).toEqual([{ from: "t:agents", to: "m:codex", kind: "also" }]);
    expect(edges.filter((e) => e.kind === "steward").map((e) => e.to)).toEqual(["m:claude", "m:codex"]);
  });

  test("a team manager is not under its own team; a steward who is also the manager draws no extra line", () => {
    const { roots, edges } = orgChart([m("ada", null, ["agents"]), m("zed", null, ["agents"], "ada")], [{ name: "agents", manager: "ada" }]);
    expect(roots.map(shape)).toEqual([{ "m:ada": [{ "t:agents": ["m:zed"] }] }]);
    expect(edges.some((e) => e.kind === "steward" || e.kind === "also")).toBe(false);
  });

  test("unknown handles and a stale cycle still draw every member once", () => {
    const { roots } = orgChart([m("a", "b"), m("b", "a"), m("c", "ghost")], [{ name: "x", manager: "ghost" }]);
    const all: string[] = [];
    const walk = (n: OrgNode) => { all.push(n.id); n.kids.forEach(walk); };
    roots.forEach(walk);
    expect(all.sort()).toEqual(["m:a", "m:b", "m:c"]);
  });
});
