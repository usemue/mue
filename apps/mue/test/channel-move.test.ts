import { expect, test } from "bun:test";
import { parse } from "yaml";
import { moveChannel, movedPath } from "../src/domain/channel-move.ts";
import { compile, type Files } from "../src/domain/config.ts";
import { seedFiles } from "../src/server/seed.ts";

const apply = (files: Files, changes: Record<string, string | null>): Files => {
  const out = { ...files };
  for (const [k, v] of Object.entries(changes)) if (v === null) delete out[k]; else out[k] = v;
  return out;
};
const pathOf = (files: Files, id: string) => compile("cf_t", files).channels.get(id)!.path;

test("nesting a channel moves its folder and sub-channels and keeps every route", async () => {
  const files = await seedFiles({ handle: "ada", name: "Ada" });
  const before = compile("cf_a", files);
  const dev = before.byPath.get("dev")!, implement = before.byPath.get("dev/implement")!, review = before.byPath.get("dev/review")!;
  const m = moveChannel(files, "dev", "ops");
  expect(m.path).toBe("ops/dev");
  expect(m.channels).toBe(5); // dev, implement, review, merge and the department lead channel dev/leads
  expect(m.changes["channels/dev/channel.yaml"]).toBeNull();
  expect(m.changes["channels/dev/implement/prompt.md"]).toBeNull();
  expect(m.changes["channels/ops/dev/implement/prompt.md"]).toBe(files["channels/dev/implement/prompt.md"]!);
  const after = apply(files, m.changes);
  const snap = compile("cf_b", after);
  expect(snap.channels.get(dev)!.path).toBe("ops/dev");
  expect(snap.channels.get(dev)!.parentId).toBe(before.byPath.get("ops")!);
  expect(snap.channels.get(implement)!.path).toBe("ops/dev/implement");
  // Relative routes inside the tree still work untouched; the base's policy now climbs one more level.
  expect(after["channels/ops/dev/implement/channel.yaml"]).toBe(files["channels/dev/implement/channel.yaml"]!);
  expect(parse(after["channels/ops/dev/_agent.yaml"]!).process.policy).toEqual(["../../../policies/repo.md"]);
  expect(snap.channels.get(implement)!.prompt).toContain(files["policies/repo.md"]!.trim().split("\n")[0]!);
  expect(snap.channels.get(review)!.path).toBe("ops/dev/review");
});

test("references into and out of the moved tree are rewritten in every form", async () => {
  const seed = await seedFiles({ handle: "ada", name: "Ada" });
  const files: Files = {
    ...seed,
    "channels/a/channel.yaml": "schema: 1\nid: ch_a\ntitle: A\n",
    "channels/a/_base.yaml": "process:\n  prompt: base.md\n",
    "channels/a/base.md": "Base prompt.\n",
    "channels/a/b/channel.yaml": [
      "schema: 1", "id: ch_b", "title: B", "extends: ../_base.yaml",
      "process:", "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: m }",
      "  exits:", "    done:", "      kind: settle", "      create:",
      "        - { channel: ../../c, title: To C } # out of the tree, relative",
      "        - { channel: /a, title: To A }",
      "        - { channel: ./d, title: To D }", "",
    ].join("\n"),
    "channels/a/b/d/channel.yaml": "schema: 1\nid: ch_d\ntitle: D\n",
    "channels/c/channel.yaml": [
      "schema: 1", "id: ch_c", "title: C", "extends: ../a/_base.yaml",
      "process:", "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: m }",
      "  exits:", "    done:", "      kind: settle", "      create:",
      "        - { channel: ../a/b, title: To B }",
      "        - { channel: /a/b/d, title: To D }",
      "        - { channel: a/b, title: Bare }", "",
    ].join("\n"),
    "ops/installation.yaml": "name: Mue\nresolver: a/b/d\n",
  };
  compile("cf_0", files);
  // Escape the nesting: B goes to the top level with D under it.
  const m = moveChannel(files, "a/b", "");
  expect(m.path).toBe("b");
  expect(m.channels).toBe(2);
  const after = apply(files, m.changes);
  const snap = compile("cf_1", after);
  expect(pathOf(after, "ch_b")).toBe("b");
  expect(pathOf(after, "ch_d")).toBe("b/d");
  expect(snap.channels.get("ch_b")!.parentId).toBeNull();
  expect(snap.channels.get("ch_b")!.prompt).toBe("Base prompt.");
  const b = parse(after["channels/b/channel.yaml"]!);
  expect(b.extends).toBe("../a/_base.yaml");
  expect(b.process.exits.done.create.map((c: { channel: string }) => c.channel)).toEqual(["../c", "/a", "./d"]);
  expect(after["channels/b/channel.yaml"]).toContain("# out of the tree, relative");
  const c = parse(after["channels/c/channel.yaml"]!);
  expect(c.process.exits.done.create.map((x: { channel: string }) => x.channel)).toEqual(["../b", "/b/d", "b"]);
  expect(c.extends).toBe("../a/_base.yaml");
  expect(m.changes["channels/c/channel.yaml"]).toBeDefined();
  expect(parse(after["ops/installation.yaml"]!).resolver).toBe("b/d");
  // A file nothing points into is left alone.
  expect(m.changes["channels/a/channel.yaml"]).toBeUndefined();
});

test("a taken name gets the next free one; a channel cannot go inside itself", async () => {
  const files = await seedFiles({ handle: "ada", name: "Ada" });
  const extra: Files = { ...files, "channels/ops/review/channel.yaml": "schema: 1\nid: ch_opsreview\ntitle: Ops review\n" };
  const m = moveChannel(extra, "dev/review", "ops");
  expect(m.path).toBe("ops/review-2");
  compile("cf_t", apply(extra, m.changes));
  expect(movedPath(["dev/review", "ops"], "dev/review", "ops")).toBe("ops/review");
  expect(() => moveChannel(files, "dev", "dev/implement")).toThrow(/inside itself/);
  expect(() => moveChannel(files, "dev", "dev")).toThrow(/inside itself/);
  expect(() => moveChannel(files, "dev/implement", "dev")).toThrow(/already there/);
  expect(() => moveChannel(files, "nope", "")).toThrow(/not a channel/);
});

test("a move lists everything it was worked out from and does not change: folders, the new parent, inherited bases", () => {
  const ch = (id: string, extra = "") => `schema: 1\nid: ${id}\ntitle: ${id}\n${extra}`;
  const files: Files = {
    "channels/a/channel.yaml": ch("ch_a"),
    "channels/a/_outer.yaml": "status: todo\n",
    "channels/a/_base.yaml": "extends: _outer.yaml\n",
    "channels/a/w/channel.yaml": ch("ch_w", "extends: ../_base.yaml\n"),
    "channels/a/w/_own.yaml": "status: todo\n",
    "channels/a/w/x/channel.yaml": ch("ch_x", "extends: ../_own.yaml\n"),
    "channels/b/channel.yaml": ch("ch_b"),
  };
  expect(moveChannel(files, "a/w", "b").unchanged.sort()).toEqual([
    "channels/a/_base.yaml", "channels/a/_outer.yaml", "channels/a/w/", "channels/b/channel.yaml", "channels/b/w/",
  ]);
  expect(moveChannel(files, "a/w", "").unchanged.sort()).toEqual(["channels/a/_base.yaml", "channels/a/_outer.yaml", "channels/a/w/", "channels/w/"]);
});

test("a telemetry policy's issues_channel follows the move, by path or with a leading slash; an ID is left alone", async () => {
  const seed = await seedFiles({ handle: "ada", name: "Ada" });
  const files: Files = {
    ...seed,
    "telemetry/web.yaml": "issues_channel: dev/implement\nmin_events: 2\n",
    "telemetry/api.yaml": "issues_channel: /dev/review\n",
    "telemetry/byid.yaml": `issues_channel: ${compile("cf_a", seed).byPath.get("dev/implement")!}\n`,
    "telemetry/elsewhere.yaml": "issues_channel: ops\n",
  };
  const before = compile("cf_a", files);
  const m = moveChannel(files, "dev", "ops");
  expect(m.changes["telemetry/web.yaml"]).toBe("issues_channel: ops/dev/implement\nmin_events: 2\n");
  expect(m.changes["telemetry/api.yaml"]).toBe("issues_channel: /ops/dev/review\n");
  expect(m.changes["telemetry/byid.yaml"]).toBeUndefined();
  expect(m.changes["telemetry/elsewhere.yaml"]).toBeUndefined();
  const snap = compile("cf_b", apply(files, m.changes));
  const channelOf = (slug: string) => snap.byPath.get(snap.telemetry.get(slug)!.issues_channel!.replace(/^\//, "")) ?? snap.telemetry.get(slug)!.issues_channel;
  expect(channelOf("web")).toBe(before.byPath.get("dev/implement")!);
  expect(channelOf("api")).toBe(before.byPath.get("dev/review")!);
  expect(channelOf("byid")).toBe(before.byPath.get("dev/implement")!);
});
