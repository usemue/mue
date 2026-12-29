// scripts/preview.sh (ADR 0022): whoever opens it gets a session on an unsandboxed server of the host's user, so that
// session must not be able to make the server act there, and its Vite must not hand out the rest of the checkout.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const app = join(import.meta.dir, "..");
// preview.sh leaves a $TMPDIR over 68 characters for /var/tmp, and `tmp` is 17 longer than this one's parent.
const dir = mkdtempSync(join(tmpdir().length > 51 ? "/var/tmp" : tmpdir(), "mue-psh-"));
const tmp = join(dir, "t");
let script: ReturnType<typeof Bun.spawn>;
let base = "";
let demo = "";
let cookie = "";

const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { redirect: "manual", headers: { cookie, ...headers } });
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { cookie, origin: base, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: (await r.json()) as any };
};

beforeAll(async () => {
  mkdirSync(tmp);
  const env: Record<string, string | undefined> = { ...process.env, TMPDIR: tmp };
  delete env["PORT"];
  // Its output goes to a file: a pipe nobody reads any more would end Vite.
  const out = Bun.file(join(dir, "out"));
  script = Bun.spawn(["bash", join(app, "scripts/preview.sh")], { env, stdout: out, stderr: "inherit" });
  let port: string | undefined;
  while (!(port = /^open http:\/\/[^:]+:(\d+)\//m.exec(await out.text().catch(() => ""))?.[1])) {
    if (script.exitCode !== null) throw new Error(`preview.sh ended with ${script.exitCode}`);
    await Bun.sleep(100);
  }
  base = `http://localhost:${port}`;
  const made = readdirSync(tmp).find((f) => f.startsWith("mue-self-"));
  if (!made) throw new Error(`preview.sh did not put its directory in ${tmp}`);
  demo = join(tmp, made);
  // As a browser opens it: the page, the login link it is sent to, and the session that sets. The address is printed
  // a moment before Vite listens on it.
  let page: Response | undefined;
  while (!(page = await get("/", { accept: "text/html" }).catch(() => undefined))) await Bun.sleep(100);
  expect(page.status).toBe(302);
  const login = await get(page.headers.get("location")!, { accept: "text/html" });
  cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  expect(cookie).toContain("mue_session=");
}, 90_000);

afterAll(async () => {
  script.kill("SIGTERM");
  await script.exited;
  const left = readdirSync(tmp).filter((f) => f.startsWith("mue-self-"));
  rmSync(dir, { recursive: true, force: true });
  expect(left).toEqual([]);
}, 30_000);

test("a viewer is a plain member, and cannot make the server act on its host", async () => {
  expect((await call("GET", "/v1/me")).json.role).toBe("member");
  const merge = async (files: Record<string, string>) => {
    const d = await call("POST", "/v1/config/drafts", { title: "x", files });
    if (d.status !== 200) return d;
    return call("POST", `/v1/config/drafts/${d.json.id}/merge`, { expected_version: Number(d.json.version), diff_hash: d.json.diff_hash });
  };
  const refused = async (files: Record<string, string>, why: string) => {
    const r = await merge(files);
    expect([Object.keys(files)[0], r.status, JSON.stringify(r.json)]).toEqual([Object.keys(files)[0]!, 403, expect.stringContaining(why)]);
  };
  await refused({ "databases/peek.yaml": `engine: sqlite\nconnection: { path: ${join(dir, "x.db")} }\nroles:\n  read: { access: read, members: [member:demo] }\n` }, "needs an installation admin");
  await refused({ "repos.yaml": `remotes:\n  - { name: x, repo: config, url: "file://${dir}/x.git" }\n` }, "remotes (repos.yaml) are owner changes");
  // Nor become someone who could.
  for (const body of [{ purpose: "login", handle: "owner" }, { purpose: "cli-login", handle: "owner" }, { purpose: "host", handle: "claude" }]) {
    expect([body, (await call("POST", "/v1/auth/tickets", body)).status]).toEqual([body, 403]);
  }
  expect((await call("POST", "/v1/people/demo/role", { role: "owner" })).status).toBe(403);
}, 30_000);

test("Vite serves the UI, and no other file of the checkout or the demo", async () => {
  expect(await (await get("/", { accept: "text/html" })).text()).toContain("/main.tsx");
  expect((await get("/main.tsx")).status).toBe(200);
  expect((await get(`/@fs${app}/src/domain/ids.ts`)).status).toBe(200);
  // Files that exist wherever apps/mue does (CI has no more of the repo): for a missing one Vite answers 200 with the page.
  for (const file of [`${app}/package.json`, `${app}/README.md`, `${demo}/cli/config.json`, `${demo}/server.log`]) {
    expect([file, (await get(`/@fs${file}?raw`)).status]).toEqual([file, 403]);
  }
  // Vite's own "open in editor" starts a program on this machine.
  expect((await get("/__open-in-editor?file=nothing")).status).toBe(404);
}, 30_000);
