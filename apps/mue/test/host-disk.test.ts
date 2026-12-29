// A wrapper's free disk (`disk` on host.hello and host.heartbeat): validated, stored on `hosts`, and shown by
// `people.list` / `ops.doctor` and the CLI's `mue members` / `mue doctor` in the same words as the web.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { issueTicket } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { diskFree, diskSize, diskText, LOW_DISK_BYTES } from "../src/domain/disk.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let token: string;
let hostToken: string;

const GiB = 1024 ** 3;

async function call(method: string, path: string, body?: unknown, auth = token) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method,
    headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

const hello = (extra: Record<string, unknown> = {}) => call("POST", "/v1/host/hello", { version: "test", workspaces: ["monorepo"], capacity: 1, runs: [], ...extra }, hostToken);
const beat = (extra: Record<string, unknown> = {}) => call("POST", "/v1/host/heartbeat", { claims: [], ...extra }, hostToken);
const stored = async () => (await env.sql<{ free: string | null; total: string | null }[]>`
  select disk_free_bytes::text free, disk_total_bytes::text total from hosts where member_id = ${env.snap.byHandle.get("claude")!}`)[0];
const wrapper = async () => (await call("GET", "/v1/members")).json["members"].find((m: any) => m.handle === "claude").wrapper;
const doctorHost = async () => (await call("GET", "/v1/ops/doctor")).json["hosts"].find((h: any) => h.host === "claude");

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  const t = await issueTicket(env.ctx, "cli-login", env.snap.byHandle.get("ada")!, null);
  token = (await call("POST", "/v1/auth/exchange", { ticket: t }, "")).json["token"];
  const h = await issueTicket(env.ctx, "host", env.snap.byHandle.get("claude")!, null);
  hostToken = (await call("POST", "/v1/host/enrol", { ticket: h }, "")).json["token"];
});
afterAll(() => env.close());

describe("wrapper free disk", () => {
  test("hello stores disk; a heartbeat updates it, and one without it keeps the last report", async () => {
    expect((await hello({ disk: { free_bytes: 42 * GiB, total_bytes: 200 * GiB } })).status).toBe(200);
    expect(await stored()).toEqual({ free: String(42 * GiB), total: String(200 * GiB) });
    // Beyond 2^32: a bigint, read back exactly.
    expect((await beat({ disk: { free_bytes: 41 * GiB + 7, total_bytes: 200 * GiB } })).status).toBe(200);
    expect(await stored()).toEqual({ free: String(41 * GiB + 7), total: String(200 * GiB) });
    expect((await beat()).status).toBe(200); // an ack or probe beat, or an older wrapper
    expect(await stored()).toEqual({ free: String(41 * GiB + 7), total: String(200 * GiB) });
    expect((await beat({ disk: null })).status).toBe(200);
    expect(await stored()).toEqual({ free: String(41 * GiB + 7), total: String(200 * GiB) });
  });

  test("people.list and ops.doctor return the stored figures as numbers", async () => {
    await hello({ disk: { free_bytes: 42 * GiB, total_bytes: 200 * GiB } });
    expect(await wrapper()).toMatchObject({ disk_free_bytes: 42 * GiB, disk_total_bytes: 200 * GiB });
    expect(await doctorHost()).toMatchObject({ disk_free_bytes: 42 * GiB, disk_total_bytes: 200 * GiB });
  });

  test("a hello without disk (an older wrapper) clears what an earlier one reported", async () => {
    await hello({ disk: { free_bytes: 42 * GiB, total_bytes: 200 * GiB } });
    expect((await hello()).status).toBe(200);
    expect(await stored()).toEqual({ free: null, total: null });
    expect(await wrapper()).toMatchObject({ disk_free_bytes: null, disk_total_bytes: null });
    expect(await doctorHost()).toMatchObject({ disk_free_bytes: null, disk_total_bytes: null });
  });

  test("malformed disk is a 422 bad_field on hello and heartbeat, and changes nothing", async () => {
    await hello({ disk: { free_bytes: 42 * GiB, total_bytes: 200 * GiB } });
    const bad: unknown[] = [
      "42", 42, [], {}, { free_bytes: 1 }, { total_bytes: 1 }, { free_bytes: -1, total_bytes: 10 }, { free_bytes: 1.5, total_bytes: 10 },
      { free_bytes: "1", total_bytes: 10 }, { free_bytes: 11, total_bytes: 10 }, { free_bytes: 2 ** 53, total_bytes: 2 ** 53 },
    ];
    for (const disk of bad) {
      for (const send of [hello, beat]) {
        const r = await send({ disk });
        expect([JSON.stringify(disk), r.status, r.json["code"]]).toEqual([JSON.stringify(disk), 422, "bad_field"]);
      }
    }
    expect(await stored()).toEqual({ free: String(42 * GiB), total: String(200 * GiB) });
  });

  test("mue members and mue doctor print free disk as the web does, (low) under 5 GiB, nothing when unreported", async () => {
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = mkdtempSync(`${tmpdir()}/mue-disk-cli-`);
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
        env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token },
        stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect([err, exit]).toEqual(["", 0]);
      return out.split("\n");
    };
    const claudeLine = async (...args: string[]) => (await mue(...args)).find((l) => /^@claude\b|^host claude\b/.test(l)) ?? "";
    try {
      await hello({ disk: { free_bytes: 42 * GiB, total_bytes: 200 * GiB } });
      expect(await claudeLine("members")).toMatch(/wrapper seen \d+s ago · 42 GB free$/);
      expect(await claudeLine("doctor")).toMatch(/^host claude last seen \d+s · 42 GB free$/);
      expect((await beat({ disk: { free_bytes: Math.round(3.2 * GiB), total_bytes: 200 * GiB } })).status).toBe(200);
      expect(await claudeLine("members")).toMatch(/ · 3\.2 GB free \(low\)$/);
      expect(await claudeLine("doctor")).toMatch(/ · 3\.2 GB free \(low\)$/);
      await hello();
      expect(await claudeLine("members")).toMatch(/wrapper seen \d+s ago$/);
      expect(await claudeLine("doctor")).toMatch(/^host claude last seen \d+s$/);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("disk wording: binary units, exact figures for the tooltip, low under 5 GiB, null when unreported", () => {
  expect(diskSize(512 * 1024 ** 2)).toBe("512 MB");
  expect(diskSize(3.21 * GiB)).toBe("3.2 GB");
  expect(diskSize(42.4 * GiB)).toBe("42 GB");
  expect(diskSize(1.8 * 1024 * GiB)).toBe("1.8 TB");
  expect(diskSize(0)).toBe("0 B");
  expect(diskSize(1023.6 * 1024 ** 2)).toBe("1.0 GB"); // rounded first, carried to the next unit
  expect(diskSize(1023.4 * 1024 ** 2)).toBe("1023 MB");
  expect(diskSize(9.96 * GiB)).toBe("10 GB");
  expect(diskSize(9.94 * GiB)).toBe("9.9 GB");
  expect(diskFree({ disk_free_bytes: 42 * GiB, disk_total_bytes: 200 * GiB })).toEqual({
    text: "42 GB free", title: "42 GB free of 200 GB (45,097,156,608 of 214,748,364,800 bytes)", low: false,
  });
  expect(diskFree({ disk_free_bytes: LOW_DISK_BYTES - 1, disk_total_bytes: 200 * GiB })?.low).toBe(true);
  expect(diskFree({ disk_free_bytes: LOW_DISK_BYTES, disk_total_bytes: 200 * GiB })?.low).toBe(false);
  expect(diskFree({ disk_free_bytes: null, disk_total_bytes: null })).toBeNull();
  expect(diskFree(null)).toBeNull();
  expect(diskText({})).toBe("");
  expect(diskText({ disk_free_bytes: GiB, disk_total_bytes: 2 * GiB })).toBe("1.0 GB free (low)");
});
