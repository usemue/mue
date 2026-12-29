// Clean room (A12) and Worker-first (S1) rules for the telemetry code, enforced on every build:
// - no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) package in the lockfile or node_modules;
// - every module under src/telemetry/, src/gate/, src/sdk/ carries a provenance comment;
// - those modules use Web APIs only: no `node:`/`bun` imports, no `Bun`, `process`, `Buffer`, `require` globals, no
//   imports from the rest of Mue; the one declared runtime entry (src/gate/gate-main.ts, the Bun binary) is exempt;
// - they typecheck against Web-only libs (tsconfig.web-only.json: ES + DOM, no Bun or Node types).
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const APP = join(import.meta.dir, "..");
const DIRS = ["src/telemetry", "src/gate", "src/sdk"];
/** Runtime entries that may touch their host: the Bun gate binary. Everything they import is still checked. */
export const RUNTIME_ENTRIES = new Set(["src/gate/gate-main.ts"]);

function files(): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(relative(APP, p));
    }
  };
  for (const d of DIRS) walk(join(APP, d));
  return out.sort();
}

const FORBIDDEN_GLOBALS = new Set(["Bun", "process", "Buffer", "require", "__dirname", "__filename", "global"]);

/** Problems in one module: host imports, host globals, imports reaching outside the three folders. */
export function webOnlyProblems(path: string, text: string): string[] {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const problems: string[] = [];
  const at = (n: ts.Node) => `${path}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  const visit = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      if (spec.startsWith("node:") || spec === "bun" || spec.startsWith("bun:")) problems.push(`${at(n)} imports ${spec}`);
      else if (spec.startsWith(".")) {
        const target = relative(APP, join(APP, path, "..", spec));
        if (!DIRS.some((d) => target.startsWith(`${d}/`))) problems.push(`${at(n)} imports ${spec} (outside src/telemetry|gate|sdk)`);
      } else if (!(ts.isImportDeclaration(n) && n.importClause?.isTypeOnly) && !(ts.isExportDeclaration(n) && n.isTypeOnly)) problems.push(`${at(n)} imports package ${spec} (the wire modules have no runtime dependencies)`);
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) problems.push(`${at(n)} dynamic import`);
    if (ts.isIdentifier(n) && FORBIDDEN_GLOBALS.has(n.text)) {
      const p = n.parent;
      const isName = (ts.isPropertyAccessExpression(p) && p.name === n) || ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === n);
      if (!isName) problems.push(`${at(n)} uses ${n.text}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return problems;
}

describe("telemetry clean room (A12)", () => {
  test("no FSL or PolyForm package, no sentry-cli, in the lockfile or node_modules", () => {
    const lock = readFileSync(join(APP, "bun.lock"), "utf8");
    expect(lock.match(/"(@sentry\/cli[^"]*|sentry-cli[^"]*)"/g) ?? []).toEqual([]);
    const bad: string[] = [];
    const nm = join(APP, "node_modules");
    const check = (dir: string) => {
      const pj = join(dir, "package.json");
      if (!existsSync(pj)) return;
      let meta: { name?: string; license?: unknown };
      try {
        meta = JSON.parse(readFileSync(pj, "utf8"));
      } catch {
        return;
      }
      const lic = JSON.stringify(meta.license ?? "");
      if (/FSL|Functional Source|PolyForm|BUSL|Elastic-2|SSPL/i.test(lic) || /^(@sentry\/cli|sentry-cli)/.test(meta.name ?? "")) bad.push(`${meta.name}: ${lic}`);
    };
    for (const e of existsSync(nm) ? readdirSync(nm) : []) {
      if (e.startsWith(".")) continue;
      if (e.startsWith("@")) for (const s of readdirSync(join(nm, e))) check(join(nm, e, s));
      else check(join(nm, e));
    }
    expect(bad).toEqual([]);
  });

  test("every module that touches the source-map wire names the format, the Debug ID convention and trace-mapping", () => {
    for (const f of ["src/telemetry/sourcemap.ts"]) {
      const head = readFileSync(join(APP, f), "utf8").slice(0, 2000);
      expect({ f, ecma426: /ECMA-426/.test(head), debugId: /Debug ID/.test(head), traceMapping: /@jridgewell\/trace-mapping` \(MIT\)/.test(head) }).toEqual({ f, ecma426: true, debugId: true, traceMapping: true });
    }
  });

  test("every wire, gate and SDK module names its provenance", () => {
    const missing = files().filter((f) => /\.(ts|tsx|js|mjs)$/.test(f) && !/^\/\/ Provenance: /m.test(readFileSync(join(APP, f), "utf8").slice(0, 2000)));
    expect(files().length).toBeGreaterThan(5);
    expect(missing).toEqual([]);
  });
});

describe("Worker-first (S1): Web APIs only", () => {
  test("no host imports or globals under src/telemetry, src/gate, src/sdk (declared runtime entries aside)", () => {
    const problems = files().filter((f) => !RUNTIME_ENTRIES.has(f)).flatMap((f) => webOnlyProblems(f, readFileSync(join(APP, f), "utf8")));
    expect(problems).toEqual([]);
  });

  test("the rule catches what it should", () => {
    expect(webOnlyProblems("src/gate/x.ts", `import { x } from "node:fs"; const a = process.env; Buffer.from(""); Bun.serve; import y from "../server/db.ts";`).length).toBe(5);
    expect(webOnlyProblems("src/gate/x.ts", `const o = { process: 1 }; o.process; import type { T } from "./t.ts";`)).toEqual([]);
    expect(webOnlyProblems("src/telemetry/x.ts", `import { TraceMap } from "@jridgewell/trace-mapping"; import { y } from "yaml";`)).toHaveLength(2);
  });

  test("they typecheck against Web-only libs (no Bun or Node types)", () => {
    const tsc = join(APP, "node_modules/typescript/bin/tsc");
    const r = Bun.spawnSync(["bun", tsc, "--noEmit", "-p", join(APP, "tsconfig.web-only.json")], { cwd: APP, stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString() + r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  }, 60_000);
});
