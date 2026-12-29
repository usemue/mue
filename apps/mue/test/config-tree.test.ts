import { expect, test } from "bun:test";
import { ancestors, fileTree } from "../src/web/config-tree.ts";

test("files nest under their folders, folders before files, single-child folders compacted", () => {
  const t = fileTree(["people/members/alice.yaml", "policies/a.yaml", "channels/acme/channel.yaml", "channels/acme/my-work/channel.yaml", "workspace.yaml", "skills/mue/SKILL.md"]);
  expect(t.files).toEqual(["workspace.yaml"]);
  expect(t.folders.map((f) => f.name)).toEqual(["channels/acme", "people/members", "policies", "skills/mue"]);
  const acme = t.folders[0]!;
  expect(acme.path).toBe("channels/acme");
  expect(acme.files).toEqual(["channels/acme/channel.yaml"]);
  expect(acme.folders.map((f) => [f.name, f.path, f.files])).toEqual([["my-work", "channels/acme/my-work", ["channels/acme/my-work/channel.yaml"]]]);
});

test("ancestors lists every folder above a file", () => {
  expect(ancestors("channels/acme/x.yaml")).toEqual(["channels", "channels/acme"]);
  expect(ancestors("top.yaml")).toEqual([]);
});
