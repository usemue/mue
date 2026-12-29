import { describe, expect, test } from "bun:test";
import { compile, ConfigError, parseCron, runTranscript } from "../src/domain/config.ts";
import { seedFiles } from "../src/server/seed.ts";

describe("config compiler", () => {
  test("the seed compiles with inherited ops and per-key grants", async () => {
    const snap = compile("cf_t", await seedFiles({ handle: "ada", name: "Ada" }));
    const impl = snap.channels.get(snap.byPath.get("dev/implement")!)!;
    expect(impl.ops.priority).toBe(20000); // inherited from dev
    expect(impl.grants.work).toEqual(["member:claude"]);
    expect(impl.grants.read).toEqual(["role:member"]); // root default
    expect(impl.runKey).toBe("claudeAgent:claude-opus-5-5:high");
    expect(impl.prompt).toContain("Never push to main"); // policy from the base, resolved relative to the base
    const ops = snap.channels.get(snap.byPath.get("ops/resolver")!)!;
    expect(ops.ops.dispatch).toBe("auto");
    expect(snap.installation.default_owner).toBe("ada");
  });

  test("default_owner may name a member of any kind, an agent too (D121); an unknown one is refused", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const inst = files["ops/installation.yaml"]!.replace(/^default_owner:.*$/m, "default_owner: claude");
    expect(compile("cf_x", { ...files, "ops/installation.yaml": inst }).installation.default_owner).toBe("claude");
    const unknown = files["ops/installation.yaml"]!.replace(/^default_owner:.*$/m, "default_owner: nobody");
    expect(() => compile("cf_y", { ...files, "ops/installation.yaml": unknown })).toThrow(/unknown default_owner 'nobody'/);
  });

  test("process ID ignores formatting and ops, changes with behaviour", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const a = compile("cf_a", files).channels.get(compile("cf_a", files).byPath.get("dev/review")!)!.processId;
    const path = "channels/dev/review/channel.yaml";
    const reformatted = { ...files, [path]: files[path]!.replace("ops:", "ops:   ") + "\n# comment\n" };
    const withOps = { ...files, [path]: files[path]! + "ops:\n  priority: 5\n" };
    const behaviour = { ...files, "channels/dev/review/prompt.md": "Different." };
    const pid = (f: Record<string, string>) => { const s = compile("cf_x", f); return s.channels.get(s.byPath.get("dev/review")!)!.processId; };
    expect(pid(reformatted)).toBe(a);
    expect(pid(withOps)).toBe(a);
    expect(pid(behaviour)).not.toBe(a);
  });

  test("process.transcript: maximum by default, inherited through extends, none in a sensitive tree, checked", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const at = (f: Record<string, string>, p: string) => { const s = compile("cf_x", f); return s.channels.get(s.byPath.get(p)!)!; };
    expect(at(files, "dev/implement").transcript).toBe("maximum");
    // dev/implement extends ../_agent.yaml: a level set there reaches it; its own key wins.
    const base: Record<string, string> = { ...files, "channels/dev/_agent.yaml": files["channels/dev/_agent.yaml"]!.replace("process:\n", "process:\n  transcript: normal\n") };
    expect(at(base, "dev/implement").transcript).toBe("normal");
    const own = { ...base, "channels/dev/implement/channel.yaml": base["channels/dev/implement/channel.yaml"]!.replace("process:\n", "process:\n  transcript: none\n") };
    expect(at(own, "dev/implement").transcript).toBe("none");
    const open = { sensitive: false, transcript: "maximum" as const };
    const closed = { sensitive: true, transcript: "maximum" as const };
    expect(runTranscript(closed, closed)).toEqual({ sensitive: true, level: "none" });
    // Either side sensitive is enough: a pin made sensitive later, or a channel made sensitive since the pin.
    expect(runTranscript(open, closed)).toEqual({ sensitive: true, level: "none" });
    expect(runTranscript(closed, open)).toEqual({ sensitive: true, level: "none" });
    // Otherwise the pinned level, then the active one.
    expect(runTranscript(open, { sensitive: false, transcript: "normal" })).toEqual({ sensitive: false, level: "normal" });
    expect(runTranscript({ sensitive: false, transcript: "normal" }, undefined)).toEqual({ sensitive: false, level: "normal" });
    const bad = { ...files, "channels/dev/implement/channel.yaml": files["channels/dev/implement/channel.yaml"]!.replace("process:\n", "process:\n  transcript: everything\n") };
    expect(() => compile("cf", bad)).toThrow(ConfigError);
  });

  test("ops.order: pile by default, inherited, overridden, checked", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const at = (f: Record<string, string>, p: string) => { const s = compile("cf_x", f); return s.channels.get(s.byPath.get(p)!)!.ops; };
    const dev = "channels/dev/channel.yaml";
    const impl = "channels/dev/implement/channel.yaml";
    const withDev = (keys: string): Record<string, string> => ({ ...files, [dev]: files[dev]!.replace("ops:\n", `ops:\n${keys}`) });
    expect(at(files, "dev/implement")).toMatchObject({ order: "pile" });
    expect(at(files, "general")).toMatchObject({ order: "pile" });
    // Set on dev, it reaches dev/implement.
    for (const order of ["pile", "queue"] as const) expect(at(withDev(`  order: ${order}\n`), "dev/implement")).toMatchObject({ order });
    // A child sets it back; its parent keeps its own.
    const inherited = withDev("  order: queue\n");
    const back = { ...inherited, [impl]: inherited[impl]!.replace("ops:\n", "ops:\n  order: pile\n") };
    expect(at(back, "dev/implement")).toMatchObject({ order: "pile" });
    expect(at(back, "dev")).toMatchObject({ order: "queue" });
    expect(() => compile("cf", withDev("  order: stack\n"))).toThrow(ConfigError);
  });

  test("later-phase keys are refused with their phase; unknown keys rejected", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const path = "channels/general/channel.yaml";
    expect(() => compile("cf", { ...files, [path]: files[path] + "intake: true\n" })).toThrow(/phase E0/);
    expect(() => compile("cf", { ...files, [path]: files[path] + "colour: blue\n" })).toThrow(ConfigError);
  });

  test("cross references: unknown member, missing successor channel, owner required", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const p = "channels/dev/review/channel.yaml";
    expect(() => compile("cf", { ...files, [p]: files[p]!.replace("member:codex", "member:nobody") })).toThrow(/unknown member 'nobody'/);
    expect(() => compile("cf", { ...files, [p]: files[p]!.replace("channel: ../merge", "channel: ../nowhere") })).toThrow(/not found/);
    expect(() => compile("cf", { ...files, "people/members/ada.yaml": files["people/members/ada.yaml"]!.replace("role: owner", "role: admin") })).toThrow(/owner is required/);
  });

  test("cron parsing", () => {
    const c = parseCron("0 8 * * 1-5");
    expect([...c.hour]).toEqual([8]);
    expect([...c.dow]).toEqual([1, 2, 3, 4, 5]);
    expect(() => parseCron("61 * * * *")).toThrow();
  });
});
