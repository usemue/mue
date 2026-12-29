// `mue host enrol` keeps host.yaml private (0600), as setup writes it, also when it rewrites an existing one.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import { issueTicket } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
});
afterAll(() => env.close());

test("re-enrolling over a world-readable host.yaml leaves it 0600, pointing at the new server", async () => {
  const server = Bun.serve({ port: 0, fetch: buildApp(env.ctx).fetch });
  const home = mkdtempSync(`${tmpdir()}/mue-enrol-`);
  try {
    // T3 Code installed and running here (enrol checks both before spending the ticket).
    mkdirSync(`${home}/.t3/userdata`, { recursive: true });
    writeFileSync(`${home}/.t3/userdata/server-runtime.json`, JSON.stringify({ port: 1 }));
    const hostHome = `${home}/host`;
    mkdirSync(hostHome);
    writeFileSync(`${hostHome}/host.yaml`, "server: http://old.example\nt3:\n  url: http://127.0.0.1:1\nruntime_mode: auto\ncapacity: 1\n");
    chmodSync(`${hostHome}/host.yaml`, 0o644);
    const ticket = await issueTicket(env.ctx, "host", env.snap.byHandle.get("claude")!, null);
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, "host", "enrol", "--server", server.url.origin, "--ticket", ticket], {
      env: { PATH: process.env["PATH"]!, HOME: home, MUE_CONFIG_DIR: home, MUE_HOST_HOME: hostHome, T3CODE_CLI_PATH: "/bin/true" },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toContain("enrolled as @claude");
    expect(statSync(`${hostHome}/host.yaml`).mode & 0o777).toBe(0o600);
    expect(parse(readFileSync(`${hostHome}/host.yaml`, "utf8"))).toMatchObject({ server: server.url.origin, runtime_mode: "auto", capacity: 1 });
  } finally {
    server.stop(true);
    Bun.spawnSync(["rm", "-rf", home]);
  }
});
