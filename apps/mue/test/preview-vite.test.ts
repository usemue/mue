// scripts/preview.sh, with stand-ins for all it starts but Vite: whoever opens a preview of Mue is signed in as a plain
// member, and gets nothing of the checkout but the UI. preview-sh.test.ts, in the slow lane, runs the real one.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const app = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "mue-pv-"));
/** What Vite asked of the server for a visitor without a session. */
const asked: unknown[] = [];
let api: ReturnType<typeof Bun.serve>;
let vite: ReturnType<typeof Bun.spawn>;
let base = "";
const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { redirect: "manual", headers });

beforeAll(async () => {
  api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    if (new URL(req.url).pathname === "/v1/me") return new Response("", { status: 401 });
    asked.push([req.headers.get("authorization"), await req.json()]);
    return Response.json({ url: "http://mue.example.com/login?t=ticket" });
  } });
  mkdirSync(`${dir}/cli`);
  writeFileSync(`${dir}/cli/config.json`, JSON.stringify({ token: "owners" }));
  const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = free.port;
  await free.stop(true);
  base = `http://127.0.0.1:${port}`;
  // As preview.sh starts it.
  vite = Bun.spawn(["node", "node_modules/vite/bin/vite.js", "--config", "scripts/preview.vite.ts", "--configLoader", "runner"], {
    cwd: app, env: { ...process.env, PORT: String(port), MUE_PORT: String(api.port), MUE_HOME: dir }, stdout: "ignore", stderr: "inherit",
  });
  while (!(await get("/__open-in-editor").catch(() => null))) {
    if (vite.exitCode !== null) throw new Error(`Vite ended with ${vite.exitCode}`);
    await Bun.sleep(50);
  }
}, 30_000);
afterAll(async () => {
  vite.kill();
  await vite.exited;
  await api.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("a visitor without a session is signed in as @demo, never as the owner whose token asks for it", async () => {
  const r = await get("/", { accept: "text/html" });
  expect([r.status, r.headers.get("location")]).toEqual([302, "/login?t=ticket"]);
  expect(asked).toEqual([["Bearer owners", { purpose: "login", handle: "demo" }]]);
});

test("Vite serves no file but the UI's, and starts no editor", async () => {
  expect((await get(`/@fs${app}/src/domain/ids.ts`)).status).toBe(200);
  for (const file of [`${app}/package.json`, `${app}/README.md`, `${dir}/cli/config.json`]) {
    expect([file, (await get(`/@fs${file}?raw`)).status]).toEqual([file, 403]);
  }
  expect((await get("/__open-in-editor?file=nothing")).status).toBe(404);
});

test("preview.sh invites @demo as a plain member, and passes on none of the caller's settings", async () => {
  // In place of `bun` and `node`: the server prints a login link, the CLI writes down how it was called, Vite is over at once.
  mkdirSync(`${dir}/bin`);
  writeFileSync(`${dir}/bin/bun`, `#!/usr/bin/env bash
case "$*" in
  -e*) exec ${process.execPath} "$@" ;;
  src/server/main.ts*) echo "server \${MUE_DATABASE_URL-unset}" >>"${dir}/calls"; echo "open http://x/login?t=first"; exec sleep 60 ;;
  *) echo "\${MUE_CONFIG_DIR##*/} \${*:2}" >>"${dir}/calls"; echo "th_x x" ;;
esac
`);
  writeFileSync(`${dir}/bin/node`, "#!/bin/sh\n");
  for (const f of ["bun", "node"]) chmodSync(`${dir}/bin/${f}`, 0o755);
  const p = Bun.spawn(["bash", "scripts/preview.sh"], { cwd: app, env: { ...process.env, PATH: `${dir}/bin:${process.env["PATH"]}`, TMPDIR: dir, MUE_DATABASE_URL: "postgres://db.example.com/mue" }, stdout: "ignore", stderr: "inherit" });
  await p.exited;
  const calls = readFileSync(`${dir}/calls`, "utf8").split("\n");
  expect(calls[0]).toBe("server unset");
  expect(calls.filter((c) => /^\S+ (invite|ticket|login) /.test(c)).map((c) => c.replace(/127\.0\.0\.1:\d+/, "server"))).toEqual([
    "cli login --server http://server --ticket first",
    "cli invite demo --name Demo",
    "cli ticket cli-login demo",
    "demo login --server http://server --ticket th_x x",
  ]);
});
