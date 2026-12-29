import { expect, test } from "bun:test";
import { parse } from "yaml";
import { channelSlug, editChannel, newChannelFile, relativeChannel, removeWorkflow, setHookAuth, setPaused, setWorkflowEnabled, upsertWorkflow, workflowId } from "../src/web/channel-yaml.ts";
import { compile } from "../src/domain/config.ts";
import { newId } from "../src/domain/ids.ts";
import { seedFiles } from "../src/server/seed.ts";

const source = `schema: 1
id: ch_x
title: X
# ops:
#   schedules:
#     - { id: old, cron: "0 7 * * *", title: Old }
ops:
  priority: 100 # keep me
`;

test("workflows are added, replaced, toggled and removed without touching the rest", () => {
  const w = { id: "digest", title: "Digest {{date}}", body: "Sum up.", cron: "0 9,21 * * *", tz: "America/Toronto", enabled: true };
  let s = upsertWorkflow(source, w);
  expect(s).toContain("# keep me");
  expect(s).toContain("#     - { id: old");
  expect(parse(s).ops).toEqual({ priority: 100, schedules: [{ id: "digest", title: "Digest {{date}}", body: "Sum up.", cron: "0 9,21 * * *", tz: "America/Toronto" }] });
  s = upsertWorkflow(s, { ...w, cron: ["0 9 * * 1-5", "30 15 * * 1-5"], body: "" });
  expect(parse(s).ops.schedules).toEqual([{ id: "digest", title: "Digest {{date}}", cron: ["0 9 * * 1-5", "30 15 * * 1-5"], tz: "America/Toronto" }]);
  s = setWorkflowEnabled(s, "digest", false);
  expect(parse(s).ops.schedules[0].enabled).toBe(false);
  s = setWorkflowEnabled(s, "digest", true);
  expect("enabled" in parse(s).ops.schedules[0]).toBe(false);
  s = upsertWorkflow(s, { ...w, id: "second" });
  expect(parse(s).ops.schedules.map((x: { id: string }) => x.id)).toEqual(["digest", "second"]);
  s = removeWorkflow(removeWorkflow(s, "digest"), "second");
  expect(parse(s).ops).toEqual({ priority: 100 });
});

test("editing a workflow keeps its swarm: block (an installation-admin key the editor does not show)", () => {
  const sw = { owner: "robin", limit: 15000000, max_running: 6 };
  const withSwarm = `schema: 1\nid: ch_x\ntitle: X\nops:\n  schedules:\n    - id: weekly\n      title: Weekly\n      cron: "0 7 * * 1"\n      swarm: { owner: robin, limit: 15000000, max_running: 6 }\n`;
  const s = upsertWorkflow(withSwarm, { id: "weekly", title: "Weekly audit", body: "", cron: "0 7 * * 1", tz: "America/Toronto", enabled: true });
  expect(parse(s).ops.schedules).toEqual([{ id: "weekly", title: "Weekly audit", cron: "0 7 * * 1", tz: "America/Toronto", swarm: sw }]);
});

test("webhook mode and ids", () => {
  const on = setHookAuth(source, "none");
  expect(parse(on).ops.hooks).toEqual({ auth: "none" });
  expect(parse(setHookAuth(on, null)).ops).toEqual({ priority: 100 });
  expect(parse(setHookAuth("schema: 1\n", "secret-url-only")).ops.hooks).toEqual({ auth: "secret-url-only" });
  expect(workflowId("Daily scout!", [])).toBe("daily-scout");
  expect(workflowId("Daily scout", ["daily-scout"])).toBe("daily-scout-2");
});

test("flow canvas edits write only what changed and keep the rest", () => {
  const src = `schema: 1
id: ch_review
title: Review
extends: ../_agent.yaml # base
process:
  prompt: prompt.md
  run: { adapter: t3code, workspace: mono, provider: claudeAgent, model: claude-opus-5-5, effort: high }
  exits:
    approve:
      kind: settle
      create:
        - { id: merge, channel: ../merge }
ops:
  max_concurrent: 2
`;
  const out = editChannel(src, {
    title: "Opus review", description: "",
    run: { adapter: "t3code", workspace: "mono", provider: "codex", model: "gpt-6.1-sol", effort: "medium" },
    workers: ["member:claude", "team:people"], max_concurrent: null, dispatch: "manual",
    exits: { approve: { description: "looks good", add: ["../merge", "../ship"] }, changes: { kind: "wait", add: ["../implement"] } },
  });
  expect(out).toContain("extends: ../_agent.yaml # base");
  expect(out).toContain("run: { adapter: t3code, workspace: mono, provider: codex, model: gpt-6.1-sol, effort: medium }");
  expect(out).toContain("work: [member:claude, team:people]");
  const doc = parse(out);
  expect(doc.title).toBe("Opus review");
  expect(doc.description).toBeUndefined();
  expect(doc.ops).toEqual({ dispatch: "manual" });
  expect(doc.process.prompt).toBe("prompt.md");
  // An existing successor is not added twice; a new exit gets a kind.
  expect(doc.process.exits.approve.create.map((s: { channel: string }) => s.channel)).toEqual(["../merge", "../ship"]);
  expect(doc.process.exits.approve.description).toBe("looks good");
  expect(doc.process.exits.changes).toEqual({ kind: "wait", create: [{ channel: "../implement" }] });
});

test("flow canvas edits set and remove ops.hard_concurrency only", () => {
  const src = "schema: 1\nid: ch_x\ntitle: X\nops:\n  max_concurrent: 2 # cap\n";
  const set = editChannel(src, { hard_concurrency: 1 });
  expect(parse(set).ops).toEqual({ max_concurrent: 2, hard_concurrency: 1 });
  expect(set).toContain("max_concurrent: 2 # cap");
  expect(parse(editChannel(set, { hard_concurrency: null })).ops).toEqual({ max_concurrent: 2 });
});

test("flow canvas edits keep the files' style: padded maps, unpadded lists, block text untouched", () => {
  const src = `schema: 1
id: ch_x
title: X
process:
  exits:
    done:
      kind: settle
      summary: { required: true, max: 3000 }
ops:
  schedules:
    - id: daily
      title: Daily
      cron: "0 8 * * *"
      body: |
        Example line that looks like yaml: [ keep me ]
access:
  grants:
    work: [member:claude]
    admin: [ member:alice ]
`;
  const out = editChannel(src, { title: "Y" });
  expect(out).toContain("summary: { required: true, max: 3000 }");
  expect(out).toContain("work: [member:claude]");
  expect(out).toContain("admin: [member:alice]");
  expect(out).toContain("Example line that looks like yaml: [ keep me ]");
});

test("relative channel refs read like the hand-written ones", () => {
  expect(relativeChannel("dev/implement", "dev/review")).toBe("../review");
  expect(relativeChannel("dev/implement", "dev/implement")).toBe(".");
  expect(relativeChannel("routines/babysit", "dev/implement")).toBe("../../dev/implement");
  expect(relativeChannel("dev", "dev/review")).toBe("./review");
});

test("new steps: a unique slug, and a channel file the compiler takes for each kind", async () => {
  expect(channelSlug("Review the PR!", [])).toBe("review-the-pr");
  expect(channelSlug("Review the PR", ["review-the-pr", "review-the-pr-2"])).toBe("review-the-pr-3");
  expect(channelSlug("   ", [])).toBe("step");
  expect(channelSlug("Économie", [])).toBe("economie");
  expect(channelSlug("x".repeat(39) + " y", [])).toBe("x".repeat(39));

  const run = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
  const agent = newChannelFile({ id: newId("ch"), title: " Write the draft ", description: "First pass", kind: "agent", run });
  expect(parse(agent)).toMatchObject({ schema: 1, title: "Write the draft", description: "First pass", process: { run, exits: { done: { kind: "settle" } } } });
  expect(agent).toContain("run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }");
  const people = newChannelFile({ id: newId("ch"), title: "Approve", kind: "people" });
  expect(parse(people).process).toEqual({ exits: { done: { kind: "settle", description: "The step is finished; hand the work on." } } });
  const talk = newChannelFile({ id: newId("ch"), title: "Lobby", kind: "conversation" });
  expect("process" in parse(talk)).toBe(false);
  expect(() => newChannelFile({ id: newId("ch"), title: "No model", kind: "agent" })).toThrow();
  const code = newChannelFile({ id: newId("ch"), title: "Fan out", kind: "code", onError: "/dev" });
  expect(parse(code).process).toMatchObject({ script: "run.ts", on_error: { channel: "/dev" }, exits: { done: { kind: "settle" } } });
  expect(() => newChannelFile({ id: newId("ch"), title: "Nowhere to fail", kind: "code" })).toThrow();

  const files = await seedFiles({ handle: "ada", name: "Ada" });
  const snap = compile("cf_t", { ...files, "channels/dev/write/channel.yaml": agent, "channels/people/approve/channel.yaml": people, "channels/lobby/channel.yaml": talk, "channels/dev/fan-out/channel.yaml": code, "channels/dev/fan-out/run.ts": "process.exit(1);\n" });
  const at = (path: string) => snap.channels.get(snap.byPath.get(path)!)!;
  expect(at("dev/write").process.run?.model).toBe("claude-opus-5-5");
  expect(at("dev/write").parentId).toBe(snap.byPath.get("dev")!);
  expect(Object.keys(at("people/approve").process.exits ?? {})).toEqual(["done"]);
  expect(at("people/approve").grants.work).toEqual(["kind:human"]);
  expect(at("lobby").process.exits).toBeUndefined();
  expect(at("dev/fan-out").process.script).toBe("run.ts");
});

test("pause and resume set ops.paused only, never another paused: key, and keep comments", () => {
  const src = `schema: 1
id: ch_x
title: X
process:
  kind: agent
  paused: true # not the channel's
ops:
  priority: 100 # keep me
`;
  const paused = setPaused(src, true);
  expect(parse(paused).ops).toEqual({ priority: 100, paused: true });
  expect(parse(paused).process.paused).toBe(true);
  expect(paused).toContain("priority: 100 # keep me");
  expect(paused).toContain("paused: true # not the channel's");
  const resumed = setPaused(paused, false);
  expect(parse(resumed).ops.paused).toBe(false);
  expect(parse(resumed).process.paused).toBe(true);
  // No ops block yet: one is added.
  expect(parse(setPaused("schema: 1\nid: ch_y\ntitle: Y\n", true)).ops).toEqual({ paused: true });
});
