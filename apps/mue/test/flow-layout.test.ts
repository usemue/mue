import { describe, expect, test } from "bun:test";
import { counterId, frames, isCounter, layoutFlow, leavesUnder, newStepPositions, NODE_H, NODE_W, PAD, placeNewStep, routeFlow, stepKinds, withCounters, type Box } from "../src/web/flow-layout.ts";

const ch = (path: string) => ({ id: path, path, parent_id: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null });
const overlaps = (a: Box, b: Box) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const boxAt = (p: { x: number; y: number }): Box => ({ l: p.x, t: p.y, r: p.x + NODE_W, b: p.y + NODE_H });

describe("flow layout", () => {
  const channels = ["dev", "dev/implement", "dev/review", "dev/merge", "routines", "routines/babysit", "people", "people/decide", "general"].map(ch);
  const links = [
    { from: "dev/implement", to: "dev/review" },
    { from: "dev/review", to: "dev/merge" },
    { from: "dev/review", to: "dev/implement" }, // changes requested: a loop back
    { from: "dev/merge", to: "dev/implement" },
    { from: "routines/babysit", to: "dev/implement" },
    { from: "dev", to: "dev/implement" }, // a parent handing to its own child orders nothing
  ];
  const at = layoutFlow(channels, links);

  test("steps that hand work on run left to right; loops back don't push a step right", () => {
    const x = (id: string) => at.get(id)!.x;
    expect(x("dev/implement")).toBeLessThan(x("dev/review"));
    expect(x("dev/review")).toBeLessThan(x("dev/merge"));
    // A straight chain sits on one line.
    expect(at.get("dev/implement")!.y).toBe(at.get("dev/merge")!.y);
  });

  test("only steps get a position; frames wrap them with padding and never overlap", () => {
    expect([...at.keys()].sort()).toEqual(["dev/implement", "dev/merge", "dev/review", "general", "people/decide", "routines/babysit"]);
    const f = frames(channels, (id) => at.get(id));
    expect([...f.keys()].sort()).toEqual(["dev", "people", "routines"]);
    const dev = f.get("dev")!;
    expect(dev.t).toBe(at.get("dev/implement")!.y - PAD.top);
    const all = [...f.values(), boxAt(at.get("general")!)];
    for (const a of all) for (const b of all) if (a !== b) expect(overlaps(a, b)).toBe(false);
  });

  test("an edge between sub-channels orders their parents: routines feeds dev, so it sits left of it", () => {
    const f = frames(channels, (id) => at.get(id));
    expect(f.get("routines")!.r).toBeLessThan(f.get("dev")!.l);
  });

  test("a loop is broken where work enters it from outside, not at the first channel by name", () => {
    const loop = ["w", "w/babysit", "w/fix", "w/start", "w/implement", "propose"].map(ch);
    const p = layoutFlow(loop, [
      { from: "propose", to: "w/start" },
      { from: "w/start", to: "w/implement" },
      { from: "w/implement", to: "w/babysit" },
      { from: "w/babysit", to: "w/fix" },
      { from: "w/fix", to: "w/start" },
    ]);
    const order = ["w/start", "w/implement", "w/babysit", "w/fix"].map((id) => p.get(id)!.x);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("steps with no route at their level are packed in a grid, not one long column", () => {
    const hosts = ["host", "host/a", "host/b", "host/c", "host/d", "host/e", "host/f"].map(ch);
    const p = layoutFlow(hosts, []);
    const rows = new Set([...p.values()].map((q) => q.y));
    expect(rows.size).toBe(2);
  });

  test("a channel whose parent is not visible sits at the top", () => {
    const p = layoutFlow([ch("dev/review"), ch("dev/merge")], [{ from: "dev/review", to: "dev/merge" }, { from: "gone", to: "dev/merge" }]);
    expect(p.get("dev/review")!.x).toBeLessThan(p.get("dev/merge")!.x);
  });

  test("a frame drag moves every step under it", () => {
    expect(leavesUnder(channels, "dev").sort()).toEqual(["dev/implement", "dev/merge", "dev/review"]);
    expect(leavesUnder(channels, "general")).toEqual(["general"]);
  });
});

describe("flow edges", () => {
  const a = { l: 0, t: 0, r: 100, b: 50 }, b = { l: 200, t: 0, r: 300, b: 50 };
  const box = (id: string) => ({ a, b }[id]);

  test("forward edges leave right and enter left; edges back to an earlier column loop underneath", () => {
    const [fwd, back] = routeFlow([{ from: "a", to: "b" }, { from: "b", to: "a" }], box);
    expect(fwd!.d.startsWith("M100,")).toBe(true);
    expect(fwd!.back).toBe(false);
    expect(back!.back).toBe(true);
    expect(back!.y).toBeGreaterThan(50); // the label sits under both steps
  });

  test("a self-loop is drawn, edges to unknown channels are not", () => {
    const r = routeFlow([{ from: "a", to: "a" }, { from: "a", to: "gone" }], box);
    expect(r.length).toBe(1);
    expect(r[0]!.y).toBeLessThan(0);
  });
});

describe("flow lanes", () => {
  test("a forward edge that would cut through a step runs over it; overlapping lanes stack apart", () => {
    const a = { l: 0, t: 100, r: 100, b: 150 }, b = { l: 200, t: 100, r: 300, b: 150 }, c = { l: 400, t: 100, r: 500, b: 150 }, d = { l: 600, t: 100, r: 700, b: 150 };
    const box = (id: string) => ({ a, b, c, d }[id]);
    const [ac, ad, ab] = routeFlow([{ from: "a", to: "c" }, { from: "a", to: "d" }, { from: "a", to: "b" }], box, [a, b, c, d]);
    expect(ac!.d).toContain(" L");
    expect(ac!.y).toBeLessThan(100);
    expect(ad!.y).toBeLessThan(ac!.y); // the longer lane sits further out
    expect(ab!.d).not.toContain(" L"); // nothing in the way: a plain curve
  });
});

describe("placing a new step", () => {
  // Where it goes when a clear spot exists (every case but the walled-in one).
  const place = (...a: Parameters<typeof placeNewStep>) => { const r = placeNewStep(...a); expect(r.crowded).toBe(false); return r.at; };
  const before = ["dev", "dev/implement", "dev/review", "people", "general"].map(ch);
  const at = layoutFlow(before, [{ from: "dev/implement", to: "dev/review" }]);
  const pos = (id: string) => at.get(id);
  const clear = (channels: ReturnType<typeof ch>[], p: { x: number; y: number }, parent: string | null) => {
    const all = (id: string) => (id === "new" ? p : pos(id));
    const kids = new Set(channels.map((c) => c.parent_id));
    for (const c of channels) if (c.id !== "new" && !kids.has(c.id)) expect(overlaps(boxAt(p), boxAt(all(c.id)!))).toBe(false);
    for (const [id, b] of frames(channels, all)) if (id !== parent && !parent?.startsWith(`${id}/`)) expect(overlaps(boxAt(p), b)).toBe(false);
  };

  test("under its parent's lowest step, clear of every other step", () => {
    const p = place(before, pos, "dev", { x: 0, y: 0 });
    const lowest = Math.max(pos("dev/implement")!.y, pos("dev/review")!.y);
    expect(p.y).toBeGreaterThan(lowest);
    clear([...before, { id: "new", path: "dev/new", parent_id: "dev" }], p, "dev");
  });

  test("a parent without steps gives up its card to its first one when its frame has room there", () => {
    const roomy = ["solo", "far"].map(ch);
    const spots = new Map([["solo", { x: 0, y: 0 }], ["far", { x: 2000, y: 0 }]]);
    expect(place(roomy, (id) => spots.get(id), "solo", { x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
    // `general` sits 24px from `people`: a frame there would take `people` in, so its first step goes elsewhere.
    const p = place(before, pos, "general", { x: 0, y: 0 });
    noFalseNesting(before, at, "general", p);
  });

  test("beside its siblings when growing the frame down would cover the frame below", () => {
    const tight = ["a", "a/x", "b", "b/y"].map(ch);
    const spots = new Map([["a/x", { x: 0, y: 0 }], ["b/y", { x: 0, y: NODE_H + PAD.bottom + PAD.top + 24 }]]);
    const p = place(tight, (id) => spots.get(id), "a", { x: 0, y: 0 });
    expect(p.y).toBe(0);
    expect(p.x).toBeGreaterThan(NODE_W);
    const after = frames([...tight, { id: "new", path: "a/new", parent_id: "a" }], (id) => (id === "new" ? p : spots.get(id)));
    expect(overlaps(after.get("a")!, after.get("b")!)).toBe(false);
  });

  test("at the top level it starts where asked and moves down off anything it covers", () => {
    const far = { x: 99_000, y: 99_000 };
    expect(place(before, pos, null, far)).toEqual(far);
    const onDev = pos("dev/implement")!;
    const p = place(before, pos, null, onDev)!;
    expect(p.x).toBe(onDev.x);
    clear([...before, { id: "new", path: "new", parent_id: null }], p, null);
  });

  // Every card and frame outside `parent`'s line must stay clear of the frames the new step sits in.
  const noFalseNesting = (channels: ReturnType<typeof ch>[], spots: Map<string, { x: number; y: number }>, parent: string, p: { x: number; y: number }) => {
    const all = [...channels, { id: "new", path: `${parent}/new`, parent_id: parent }];
    const after = frames(all, (id) => (id === "new" ? p : spots.get(id)));
    const line = (id: string) => [id, ...all.filter((c) => id.startsWith(`${c.id}/`)).map((c) => c.id)];
    for (const f of line(parent)) {
      for (const c of channels) {
        if (c.id === f || c.id.startsWith(`${f}/`) || f.startsWith(`${c.id}/`)) continue;
        const o = after.get(c.id) ?? boxAt(spots.get(c.id)!);
        expect(overlaps(after.get(f)!, o)).toBe(false);
      }
    }
    for (const c of channels) if (!after.has(c.id)) expect(overlaps(boxAt(p), boxAt(spots.get(c.id)!))).toBe(false);
  };

  test("boxed in below and to the right, it goes where the frame grows over nothing", () => {
    const tight = ["p", "p/first", "below", "beside"].map(ch);
    const spots = new Map([["p/first", { x: 1000, y: 1000 }], ["below", { x: 1000, y: 1150 }], ["beside", { x: 1320, y: 1000 }]]);
    const p = place(tight, (id) => spots.get(id), "p", { x: 0, y: 0 });
    noFalseNesting(tight, spots, "p", p);
    // Nothing that was there moved.
    expect(spots.get("p/first")).toEqual({ x: 1000, y: 1000 });
  });

  test("the frames around its parent's frame stay clear too", () => {
    // `inner` sits in `outer`; growing `inner` down or right is fine for `inner` but grows `outer` over its neighbours.
    const nested = ["outer", "outer/inner", "outer/inner/first", "south", "east"].map(ch);
    const spots = new Map([["outer/inner/first", { x: 1000, y: 1000 }], ["south", { x: 1000, y: 1240 }], ["east", { x: 1560, y: 880 }]]);
    const p = place(nested, (id) => spots.get(id), "outer/inner", { x: 0, y: 0 });
    noFalseNesting(nested, spots, "outer/inner", p);
  });

  test("walled in on every side: pinned one card step out where it covers least, the frame stays local, nothing moves", () => {
    const walled = ["p", "p/first", "n", "s", "e", "w"].map(ch);
    const spots = new Map([["p/first", { x: 1000, y: 1000 }], ["n", { x: 1000, y: 860 }], ["s", { x: 1000, y: 1150 }], ["e", { x: 1300, y: 1000 }], ["w", { x: 700, y: 1000 }]]);
    const was = new Map([...spots].map(([id, q]) => [id, { ...q }] as const));
    // Through the caller's path: what New step saves.
    const r = newStepPositions(walled, (id) => spots.get(id), "p", "p/new", { x: 0, y: 0 }, (v) => Math.round(v / 8) * 8);
    expect(r.crowded).toBe(true);
    const at = r.positions["p/new"]!;
    expect(at).toBeDefined();
    for (const [id, q] of was) expect(r.positions[id]).toEqual(q);
    expect(spots).toEqual(was);
    // The parent's frame grows by at most one card step, in one direction.
    const before = frames(walled, (id) => spots.get(id)).get("p")!;
    const after = frames([...walled, { id: "p/new", path: "p/new", parent_id: "p" }], (id) => r.positions[id]).get("p")!;
    const grew = [before.t - after.t, after.b - before.b, before.l - after.l, after.r - before.r];
    expect(grew.filter((g) => g > 0).length).toBe(1);
    expect(Math.max(...grew)).toBeLessThanOrEqual(NODE_W + 64);
    // Of the four spots next to it, the least covered: just below `first` (into `s` by a few px) or just above it.
    expect(at.x).toBe(1000);
    expect([1096, 904]).toContain(at.y);
  });

  test("placement is taken from the canvas before the create: a live update that lays it out again moves nothing", () => {
    // Unpinned steps follow the automatic layout, which shifts them once the new channel is in the rows.
    const rows = ["b", "b/first", "b/second", "c"].map(ch);
    const auto = layoutFlow(rows, []);
    const snapshot = newStepPositions(rows, (id) => auto.get(id), "b", "b/new", { x: 0, y: 0 });
    // The config event and the channel refetch land before the merge answers: the rows now hold the new step.
    const live = [...rows, { id: "b/new", path: "b/new", parent_id: "b" }];
    const relaid = layoutFlow(live, []);
    expect([...auto].some(([id, q]) => relaid.get(id)!.x !== q.x || relaid.get(id)!.y !== q.y)).toBe(true);
    // What is saved is still the canvas as it was, plus the new step where it was placed then.
    for (const [id, q] of auto) expect(snapshot.positions[id]).toEqual(q);
    expect(snapshot.positions["b/new"]).toEqual(placeNewStep(rows, (id) => auto.get(id), "b", { x: 0, y: 0 }).at);
    // And the new id is never an obstacle for itself, should the rows already hold it when placement runs.
    expect(newStepPositions(live, (id) => (id === "b/new" ? relaid.get(id) : auto.get(id)), "b", "b/new", { x: 0, y: 0 })).toEqual(snapshot);
  });

  test("spots are on the caller's grid", () => {
    const p = place(before, pos, "dev", { x: 0, y: 0 }, (v) => Math.round(v / 16) * 16)!;
    expect([p.x % 16, p.y % 16]).toEqual([0, 0]);
  });
});

describe("experiments on the canvas", () => {
  const rows = [
    { id: "dev", path: "dev", parent_id: null },
    { id: "handoff", path: "dev/handoff", parent_id: "dev" },
    { id: "ab", path: "dev/ab", parent_id: "dev" },
    { id: "impl", path: "dev/impl", parent_id: "dev" },
    { id: "v2", path: "dev/v2", parent_id: "dev" },
    { id: "qa", path: "dev/qa", parent_id: "dev" },
  ];
  const e = (from: string, to: string, exits: { name: string; kind: string; closes?: string }[], threads = 0) => ({ from, to, exits, on_error: false, threads });
  const edges = [
    e("handoff", "ab", [{ name: "go", kind: "settle" }], 9),
    e("ab", "impl", [{ name: "arm a", kind: "settle" }], 5),
    e("ab", "v2", [{ name: "arm b", kind: "settle" }], 4),
    e("impl", "qa", [{ name: "pr_open", kind: "settle", closes: "ab" }, { name: "skip", kind: "settle" }], 3),
    e("v2", "qa", [{ name: "done", kind: "settle", closes: "ab" }], 2),
  ];
  const g = withCounters(rows, edges, [{ id: "ab", to: "qa", out_n: 6 }]);

  test("exits through out meet at one counter in the router's frame, which goes on to out.to", () => {
    expect(g.channels.find((c) => isCounter(c.id))).toEqual({ id: counterId("ab"), path: "dev/ab/out", parent_id: "dev" });
    const pairs = g.edges.map((x) => `${x.from}>${x.to}:${x.exits.map((y) => y.name).join(",")}:${x.threads}`);
    expect(pairs).toEqual([
      "handoff>ab:go:9", "ab>impl:arm a:5", "ab>v2:arm b:4",
      // A mixed edge splits: the closing exit to the counter, the rest stays (and keeps the traffic).
      `out:ab>qa:out:6`, `impl>out:ab:pr_open:0`, "impl>qa:skip:3", `v2>out:ab:done:2`,
    ]);
  });

  test("the router sits between the source and its arms, the counter between the arms and out.to", () => {
    const at = layoutFlow(g.channels, g.edges);
    const x = (id: string) => at.get(id)!.x;
    expect(x("handoff")).toBeLessThan(x("ab"));
    expect(x("ab")).toBeLessThan(x("impl"));
    expect(x("impl")).toBe(x("v2"));
    expect(x("v2")).toBeLessThan(x(counterId("ab")));
    expect(x(counterId("ab"))).toBeLessThan(x("qa"));
    // The counter is a step of the router's frame.
    expect(frames(g.channels, (id) => at.get(id)).get("dev")!.r).toBeGreaterThanOrEqual(x(counterId("ab")) + NODE_W);
  });

  test("a router nobody can see draws no counter: its exits stay plain routes", () => {
    const h = withCounters(rows.filter((r) => r.id !== "ab"), edges.slice(3), []);
    expect(h.channels.some((c) => isCounter(c.id))).toBe(false);
    expect(h.edges).toEqual(edges.slice(3));
  });
});

describe("Help's step counts", () => {
  test("an A/B router counts as a test, not as a conversation step", () => {
    const designs = [{ id: "a", kind: "agent" }, { id: "b", kind: "people" }, { id: "c", kind: "code" }, { id: "t", kind: "conversation" }, { id: "ab", kind: "conversation" }] as const;
    const n = stepKinds(designs, new Set(["ab"]));
    expect(n).toEqual({ agent: 1, people: 1, code: 1, conversation: 1 });
    expect(Object.values(n).reduce((s, x) => s + x, 0) + 1).toBe(designs.length);
  });
});
