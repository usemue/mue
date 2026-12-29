// Interface parity: every route row with a CLI verb is a command of `mue`, never "unknown verb".
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ROUTES } from "../src/schema/routes.ts";

test("every route verb has a case in the CLI", () => {
  const cli = readFileSync(`${import.meta.dir}/../src/cli/main.ts`, "utf8");
  const missing = ROUTES.flatMap((r) => (r.verb && !cli.includes(`case "${r.verb}":`) ? [r.verb] : []));
  expect(missing).toEqual([]);
});
