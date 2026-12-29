import { expect, test } from "bun:test";
import { parse } from "yaml";
import { readPlan } from "../src/web/project-plan.ts";

test("guided plan edits retain identities, unknown metadata, dependencies and untouched comments", () => {
  const source = `# Launch checklist
owner: ada
tasks:
  - key: scope
    title: Agree on scope # Keep the approval context
    notes: Check with support
    estimate: 3
  - key: build
    title: Build the first version
    after: [scope]
    links: [https://example.test/plan]
`;
  const plan = readPlan(source);
  expect(plan.serialize(plan.tasks)).toBe(source);
  const output = plan.serialize(plan.tasks.map((t) => t.key === "build" ? { ...t, title: "Build the accessible version", notes: "Include keyboard support" } : t));
  expect(output).toContain("# Launch checklist");
  expect(output).toContain("# Keep the approval context");
  expect(parse(output)).toEqual({ owner: "ada", tasks: [
    { key: "scope", title: "Agree on scope", notes: "Check with support", estimate: 3 },
    { key: "build", title: "Build the accessible version", after: ["scope"], links: ["https://example.test/plan"], notes: "Include keyboard support" },
  ] });
  expect(plan.serialize(plan.tasks)).toBe(source);
});

test("adding, reordering and removing tasks changes only the intended entries", () => {
  const plan = readPlan("tasks:\n  - { key: a, title: First, custom: keep }\n  - { key: b, title: Second, after: [a] }\n");
  const a = plan.tasks[0]!, b = plan.tasks[1]!;
  const output = plan.serialize([{ ...b, after: [] }, a, { key: "new-task", title: "Third", after: ["b"], notes: "Check this" }]);
  expect(parse(output).tasks).toEqual([
    { key: "b", title: "Second", after: [] }, { key: "a", title: "First", custom: "keep" },
    { key: "new-task", title: "Third", after: ["b"], notes: "Check this" },
  ]);
  expect(parse(plan.serialize([{ ...b, after: [] }])).tasks).toEqual([{ key: "b", title: "Second", after: [] }]);
});

test("task aliases use the source-editing fallback instead of rewriting their definitions", () => {
  expect(() => readPlan("definition: &task { key: a, title: First }\ntasks: [*task]\n")).toThrow("source editing");
});
