// Interface parity: every route row with a CLI verb is a command of `mue`, never "unknown verb".
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ROUTES } from "../src/schema/routes.ts";

test("every route verb has a case in the CLI", () => {
  const cli = readFileSync(`${import.meta.dir}/../src/cli/main.ts`, "utf8");
  const missing = ROUTES.flatMap((r) => (r.verb && !cli.includes(`case "${r.verb}":`) ? [r.verb] : []));
  expect(missing).toEqual([]);
});

test("starting the CLI does not load the configuration schema: it is most of the start, and every command pays it", () => {
  const files = new Set<string>(), packages = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    // Type-only and lazy imports load nothing at the start.
    for (const { kind, path } of new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(file, "utf8").replace(/^#!.*/, ""))) {
      if (kind !== "import-statement") continue;
      if (path.startsWith(".")) visit(resolve(dirname(file), path));
      else packages.add(path);
    }
  };
  visit(resolve(import.meta.dir, "../src/cli/main.ts"));
  expect(files.size).toBeGreaterThan(20);
  expect([...packages]).not.toContain("effect");
});
