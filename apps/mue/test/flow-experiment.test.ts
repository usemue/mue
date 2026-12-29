// The flow canvas's A/B test edits (ADR 0008): every edit keeps comments and unrelated keys, and the result
// compiles: the router routes, each arm's out exit is tagged `closes`, and ending the test leaves no router behind.
import { expect, test } from "bun:test";
import { parse } from "yaml";
import { armsEdit, armWeights, editExperiment, newRouterFile, nextArmId, refPath, relativeChannel, retarget, rewireArms, unwireOut, wireOut, type ArmEdits, type RouteMap } from "../src/web/channel-yaml.ts";
import { compile, ConfigError, type CompiledSuccessor, type Files } from "../src/domain/config.ts";
import { seedFiles } from "../src/server/seed.ts";

const HANDOFF = `schema: 1
id: ch_handoff
title: Handoff # the entry
process:
  exits:
    go:
      kind: settle
      description: Ready to build.
      create:
        - { id: build, channel: ../implement, refs: { stage: one } } # keep me
    stuck: { kind: fail }
`;
const IMPLEMENT = `schema: 1
id: ch_implement
title: Implement
process:
  exits:
    pr_open:
      kind: settle
      create:
        - { id: qa, channel: ../qa, title: "QA: {{thread.title}}" }
    blocked: { kind: fail }
ops:
  priority: 50 # keep
`;
const V2 = `schema: 1
id: ch_v2
title: Implement v2
process:
  exits:
    done: { kind: settle, description: The step is finished. }
`;
const QA = "schema: 1\nid: ch_qa\ntitle: QA\nprocess:\n  exits:\n    ok: { kind: settle }\n";

async function base(): Promise<Files> {
  return { ...(await seedFiles({ handle: "ada", name: "Ada" })), "channels/dev/handoff/channel.yaml": HANDOFF, "channels/dev/implement/channel.yaml": IMPLEMENT, "channels/dev/v2/channel.yaml": V2, "channels/dev/qa/channel.yaml": QA };
}
const F = (p: string) => `channels/${p}/channel.yaml`;

/** What Save on the A/B form writes for handoff → implement, arm B v2 ending with done. */
function setUp(files: Files): Files {
  const router = newRouterFile({ id: "ch_ab", title: "implement-ab", arms: [{ id: "a", channel: relativeChannel("dev/implement-ab", "dev/implement"), weight: 70 }, { id: "b", channel: "../v2", weight: 30 }], to: relativeChannel("dev/implement-ab", "dev/qa") });
  const src = retarget(files[F("dev/handoff")]!, "dev/handoff", (p) => p === "dev/implement", relativeChannel("dev/handoff", "dev/implement-ab"), { exit: "go" });
  expect(src.n).toBe(1);
  return {
    ...files,
    [F("dev/implement-ab")]: router,
    [F("dev/handoff")]: src.text,
    [F("dev/implement")]: wireOut(files[F("dev/implement")]!, "dev/implement", "pr_open", "dev/qa", "dev/implement-ab"),
    [F("dev/v2")]: wireOut(files[F("dev/v2")]!, "dev/v2", "done", "dev/qa", "dev/implement-ab"),
  };
}

test("setting up a test from a route writes a router, points the route at it and ends each arm at out", async () => {
  const files = setUp(await base());
  expect(files[F("dev/implement-ab")]).toBe(`schema: 1
id: ch_ab
title: implement-ab
process:
  experiment:
    salt: v1
    arms:
      - { id: a, channel: ../implement, weight: 70 }
      - { id: b, channel: ../v2, weight: 30 }
    out: { to: ../qa }
    status: running
`);
  // Only the successor's channel changes: comments, ids, refs and other exits stay.
  expect(files[F("dev/handoff")]).toBe(HANDOFF.replace("channel: ../implement,", "channel: ../implement-ab,"));
  expect(files[F("dev/implement")]).toBe(IMPLEMENT.replace("channel: ../qa,", "channel: ../implement-ab/out,"));
  expect(parse(files[F("dev/v2")]!).process.exits.done).toEqual({ kind: "settle", description: "The step is finished.", create: [{ channel: "../implement-ab/out" }] });

  const snap = compile("cf_t", files);
  const ch = (p: string) => snap.channels.get(snap.byPath.get(p)!)!;
  expect(ch("dev/implement-ab").experiment).toMatchObject({ status: "running", toId: "ch_qa", arms: [{ id: "a", channelId: "ch_implement", weight: 70 }, { id: "b", channelId: "ch_v2", weight: 30 }] });
  const closes = (p: string, exit: string) => (ch(p).process.exits![exit]!.create![0] as CompiledSuccessor);
  expect(closes("dev/implement", "pr_open")).toMatchObject({ channel: "/dev/qa", closes: "ch_ab", title: "QA: {{thread.title}}" });
  expect(closes("dev/v2", "done")).toMatchObject({ channel: "/dev/qa", closes: "ch_ab" });
});

test("an arm left unconnected is refused with the compiler's message naming the arm", async () => {
  const files = setUp(await base());
  files[F("dev/v2")] = V2;
  try {
    compile("cf_t", files);
    throw new Error("compiled");
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as ConfigError).invalid.map((i) => i.message)).toContain("experiment: arm b (dev/v2) never reaches dev/implement-ab/out over static routes: route its last exit there");
  }
});

test("wiring an exit with no route adds a successor (and the exit when new); wiring twice adds nothing", async () => {
  const once = wireOut(V2, "dev/v2", "ship", "dev/qa", "dev/implement-ab");
  expect(parse(once).process.exits.ship).toEqual({ kind: "settle", create: [{ channel: "../implement-ab/out" }] });
  expect(wireOut(once, "dev/v2", "ship", "dev/qa", "dev/implement-ab")).toBe(once);
  // An exit that already goes to out.to keeps its other successors.
  const two = "schema: 1\nid: ch_v2\ntitle: V2\nprocess:\n  exits:\n    done:\n      kind: settle\n      create:\n        - { channel: ../notes, new_lineage: true }\n        - { channel: /dev/qa }\n";
  expect(parse(wireOut(two, "dev/v2", "done", "dev/qa", "dev/implement-ab")).process.exits.done.create).toEqual([{ channel: "../notes", new_lineage: true }, { channel: "../implement-ab/out" }]);
});

test("an exit that already routes elsewhere is never wired beside that route, so it never forks", () => {
  const review = "schema: 1\nid: ch_v2\ntitle: V2\nprocess:\n  exits:\n    done:\n      kind: settle\n      create: [{ channel: ../review }]\n";
  expect(() => wireOut(review, "dev/v2", "done", "dev/qa", "dev/implement-ab")).toThrow("#dev/v2's exit done already routes elsewhere");
  // A fields.* route is a route too.
  const picked = review.replace("../review", "fields.to");
  expect(() => wireOut(picked, "dev/v2", "done", "dev/qa", "dev/implement-ab")).toThrow("already routes elsewhere");
});

test("ending a test after wiring restores each exit's route: no fork is left behind", () => {
  // An exit with a route to out.to beside another successor: wired, then ended, it is back byte for byte.
  const two = "schema: 1\nid: ch_v2\ntitle: V2\nprocess:\n  exits:\n    done:\n      kind: settle\n      create:\n        - { channel: ../notes, new_lineage: true }\n        - { channel: ../qa } # on\n";
  const wired = wireOut(two, "dev/v2", "done", "dev/qa", "dev/implement-ab");
  expect(parse(wired).process.exits.done.create).toEqual([{ channel: "../notes", new_lineage: true }, { channel: "../implement-ab/out" }]);
  expect(unwireOut(wired, "dev/v2", "dev/implement-ab", "dev/qa")).toBe(two);
  // An exit with no route goes on to out.to only, the route the test gave it.
  const ended = unwireOut(wireOut(V2, "dev/v2", "done", "dev/qa", "dev/implement-ab"), "dev/v2", "dev/implement-ab", "dev/qa");
  expect(parse(ended).process.exits.done.create).toEqual([{ channel: "../qa" }]);
});

test("a route a base file sets is not in the channel's own file: nothing changes and n is 0", () => {
  const own = "schema: 1\nid: ch_x\ntitle: X\nextends: ../_agent.yaml\n";
  expect(retarget(own, "dev/x", () => true, "../y")).toEqual({ text: own, n: 0 });
  // An id reference is followed with `ids`; fields.* never is.
  const byId = "schema: 1\nid: ch_x\ntitle: X\nprocess:\n  exits:\n    go:\n      kind: settle\n      create: [{ channel: ch_implement }, { channel: fields.to }]\n";
  expect(retarget(byId, "dev/x", (p) => p === "dev/implement", "../ab").n).toBe(0);
  expect(parse(retarget(byId, "dev/x", (p) => p === "dev/implement", "../ab", { ids: (id) => (id === "ch_implement" ? "dev/implement" : undefined) }).text).process.exits.go.create).toEqual([{ channel: "../ab" }, { channel: "fields.to" }]);
  expect(refPath("dev/x", "/dev/qa")).toBe("dev/qa");
  expect(refPath("dev/x", "../../../up")).toBeNull();
});

test("editing weights, status, salt and arms keeps the rest of the router file", async () => {
  const files = setUp(await base());
  const src = files[F("dev/implement-ab")]!.replace("title: implement-ab", "title: implement-ab # our test");
  let out = editExperiment(src, { weights: { a: 50, b: 50 }, salt: "v2" });
  expect(out).toContain("# our test");
  expect(out).toContain("- { id: a, channel: ../implement, weight: 50 }");
  expect(parse(out).process.experiment.salt).toBe("v2");
  out = editExperiment(out, { add: [{ id: nextArmId(["a", "b"]), channel: "../qa", weight: 10 }] });
  expect(parse(out).process.experiment.arms.map((a: { id: string }) => a.id)).toEqual(["a", "b", "c"]);
  out = editExperiment(out, { remove: ["c"], status: "concluded", winner: "b" });
  expect(parse(out).process.experiment).toMatchObject({ status: "concluded", winner: "b", arms: [{ id: "a" }, { id: "b" }] });
  out = editExperiment(out, { status: "paused" });
  expect(parse(out).process.experiment.winner).toBeUndefined();
  expect(compile("cf_t", { ...files, [F("dev/implement-ab")]: out }).channels.get("ch_ab")!.experiment!.status).toBe("paused");
});

test("the panel's weights and the saved router agree after a removed arm, an added arm, the slider and a typed weight", async () => {
  const src = setUp(await base())[F("dev/implement-ab")]!;
  const saved = [{ id: "a", weight: 70 }, { id: "b", weight: 30 }];
  const agree = (e: ArmEdits) => {
    const shown = armWeights(saved, e);
    const written = parse(editExperiment(src, armsEdit(saved, e))).process.experiment.arms.map((a: { id: string; weight: number }) => ({ id: a.id, weight: a.weight }));
    expect(written).toEqual(shown);
    return shown;
  };
  // Remove B and add C (at the panel's default weight): A 70, C 50.
  let e: ArmEdits = { weights: { c: 50 }, removed: ["b"], added: [{ id: "c", channel: "../qa" }] };
  expect(agree(e)).toEqual([{ id: "a", weight: 70 }, { id: "c", weight: 50 }]);
  // The slider sets both arms it shows.
  e = { ...e, weights: { ...e.weights, a: 70, c: 30 } };
  expect(agree(e)).toEqual([{ id: "a", weight: 70 }, { id: "c", weight: 30 }]);
  // Typing C's weight after the slider: shown and saved both read 60.
  e = { ...e, weights: { ...e.weights, c: 60 } };
  expect(agree(e)).toEqual([{ id: "a", weight: 70 }, { id: "c", weight: 60 }]);
  // The added arm's weight is written once, with the arm, never as a second weight edit.
  expect(armsEdit(saved, e)).toEqual({ weights: { a: 70 }, remove: ["b"], add: [{ id: "c", channel: "../qa", weight: 60 }] });
});

test("ending the test rewires the source to the winner, every out exit back to out.to, and removes the router", async () => {
  const files = setUp(await base());
  const ended: Files = { ...files };
  delete ended[F("dev/implement-ab")];
  ended[F("dev/handoff")] = retarget(files[F("dev/handoff")]!, "dev/handoff", (p) => p === "dev/implement-ab", relativeChannel("dev/handoff", "dev/v2")).text;
  ended[F("dev/implement")] = unwireOut(files[F("dev/implement")]!, "dev/implement", "dev/implement-ab", "dev/qa");
  ended[F("dev/v2")] = unwireOut(files[F("dev/v2")]!, "dev/v2", "dev/implement-ab", "dev/qa");
  expect(ended[F("dev/handoff")]).toBe(HANDOFF.replace("channel: ../implement,", "channel: ../v2,"));
  // Arm A's exit is back as it was, byte for byte.
  expect(ended[F("dev/implement")]).toBe(IMPLEMENT);
  const snap = compile("cf_t", ended);
  expect([...snap.channels.values()].some((c) => c.experiment)).toBe(false);
  expect((snap.channels.get("ch_v2")!.process.exits!["done"]!.create![0] as CompiledSuccessor)).toEqual({ channel: "../qa" });
});

test("one save that adds an arm and removes another keeps an out exit the added arm still passes", async () => {
  // A → out; B → shared → out; C → shared. One save adds C (ending at shared.done) and removes B.
  const ch = (id: string, exits: string) => `schema: 1\nid: ch_${id}\ntitle: ${id}\nprocess:\n  exits:\n${exits}`;
  const go = (exit: string, to: string) => `    ${exit}: { kind: settle, create: [{ channel: ${to} }] }\n`;
  const files: Files = {
    ...(await base()),
    [F("lab/start")]: ch("start", go("go", "../ab")),
    [F("lab/ab")]: newRouterFile({ id: "ch_ab", title: "ab", arms: [{ id: "a", channel: "../a", weight: 50 }, { id: "b", channel: "../b", weight: 50 }], to: "../next" }),
    [F("lab/a")]: ch("a", go("done", "../ab/out")),
    [F("lab/b")]: ch("b", go("done", "../shared")),
    [F("lab/c")]: ch("c", go("done", "../shared")),
    [F("lab/shared")]: ch("shared", go("done", "../ab/out")),
    [F("lab/next")]: ch("next", "    ok: { kind: settle }\n"),
  };
  compile("cf_t", files);
  const node = (id: string, ...targets: string[]) => [`ch_${id}`, { file: F(`lab/${id}`), exits: [{ targets: targets.map((t) => `ch_${t}`) }] }] as const;
  const routes: RouteMap = new Map([node("start", "ab"), node("ab"), node("a", "ab"), node("b", "shared"), node("c", "shared"), node("shared", "ab"), node("next")]);
  const path = (id: string) => `lab/${id.slice(3)}`;
  const saved: Record<string, string | null> = {};
  const touched = await rewireArms({
    routes, stop: new Set(["ch_ab", "ch_next"]), path, ids: (id) => (routes.has(id) ? path(id) : undefined),
    router: "lab/ab", to: "lab/next", outFrom: ["ch_a", "ch_shared"],
    left: ["ch_a", "ch_c"], removed: ["ch_b"], added: [{ channel: "ch_shared", exit: "done" }],
    files: saved, read: async (f) => (typeof saved[f] === "string" ? saved[f]! : files[f]!),
  });
  saved[F("lab/ab")] = editExperiment(files[F("lab/ab")]!, armsEdit([{ id: "a" }, { id: "b" }], { weights: { c: 50 }, removed: ["b"], added: [{ id: "c", channel: "../c" }] }));
  expect(touched).toEqual(["ch_shared"]);
  const after = { ...files, ...saved } as Files;
  expect(parse(after[F("lab/shared")]!).process.exits.done.create).toEqual([{ channel: "../ab/out" }]);
  const snap = compile("cf_t", after);
  expect(snap.channels.get("ch_ab")!.experiment!.arms.map((a) => a.id)).toEqual(["a", "c"]);

  // Removing B alone, with nothing else passing shared, does send shared.done straight to out.to again.
  const alone: Record<string, string | null> = {};
  await rewireArms({
    routes, stop: new Set(["ch_ab", "ch_next"]), path, router: "lab/ab", to: "lab/next", outFrom: ["ch_a", "ch_shared"],
    left: ["ch_a"], removed: ["ch_b"], added: [], files: alone, read: async (f) => files[f]!,
  });
  expect(parse(alone[F("lab/shared")]!).process.exits.done.create).toEqual([{ channel: "../next" }]);
});
