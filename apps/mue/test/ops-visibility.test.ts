// Operations data follows channel access: live claims list only claims on threads you can
// read, live sync tells the Operations page about claims in readable channels and about kill switches (which have no
// channel), and a removed member's History stays readable by handle. Doctor counts stale claims only in
// channels you can read, and a removed member's ID is read from any valid YAML spelling of their file.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createBunWebSocket } from "hono/bun";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { Tailer } from "../src/server/events.ts";
import { buildApp } from "../src/server/http.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: Actor; // owner
let bea: Actor; // plain member: reads neither `sec` (restricted: admins only) nor `club`
let cal: Actor; // plain member granted read on `club`
let opr: Actor; // plain member with the `operator` capability: runs doctor, reads neither `sec` nor `club`
const tokens: Record<string, string> = {};

async function call(who: string, method: string, path: string, body: unknown = {}) {
  const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }));
  return { status: res.status, json: (await res.json()) as any };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/bea.yaml": "id: mb_ovbea\nname: Bea\nkind: human\nrole: member\n",
    "people/members/cal.yaml": "id: mb_ovcal\nname: Cal\nkind: human\nrole: member\n",
    "people/members/opr.yaml": "id: mb_ovopr\nname: Opr\nkind: human\nrole: member\ncapabilities: [operator]\n",
    // Valid YAML the line-oriented `id:` regex must handle: a quoted key, a flow mapping.
    "people/members/quoted.yaml": "\"id\": mb_ovquoted\nname: Quoted\nkind: human\nrole: member\n",
    "people/members/flowy.yaml": "{ id: mb_ovflowy, name: Flowy, kind: human, role: member }\n",
    "channels/sec/channel.yaml": "schema: 1\nid: ch_ovsec\ntitle: Secret work\naccess:\n  restricted: true\n",
    "channels/club/channel.yaml": "schema: 1\nid: ch_ovclub\ntitle: Club work\naccess:\n  grants:\n    read: [member:cal]\n",
    "channels/open/channel.yaml": "schema: 1\nid: ch_ovopen\ntitle: Open work\n",
  }, "ops visibility test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const snap = await active(env.ctx);
  bea = { memberId: snap.byHandle.get("bea")!, sessionKind: "cli" };
  cal = { memberId: snap.byHandle.get("cal")!, sessionKind: "cli" };
  opr = { memberId: snap.byHandle.get("opr")!, sessionKind: "cli" };
  for (const [h, a] of [["ada", ada], ["bea", bea], ["cal", cal], ["opr", opr]] as const) tokens[h] = await createSession(env.ctx, a.memberId, "cli");
  app = buildApp(env.ctx);
});
afterAll(() => env.close());

describe("ops.claims", () => {
  test("a claim in a channel you cannot read, and its title, is left out; admins and granted readers see it", async () => {
    const hidden = await w.postRoot(env.ctx, ada, "sec", { title: "Hidden title ovsec", body: "" });
    const club = await w.postRoot(env.ctx, ada, "club", { title: "Club title ovclub", body: "" });
    const shown = await w.postRoot(env.ctx, ada, "open", { title: "Open title ovopen", body: "" });
    const hc = await w.claim(env.ctx, ada, hidden.id);
    const cc = await w.claim(env.ctx, ada, club.id);
    const sc = await w.claim(env.ctx, ada, shown.id);
    const seen = async (who: string) => {
      const r = await call(who, "GET", "/v1/ops/claims");
      expect(r.status).toBe(200);
      return { ids: (r.json as any[]).map((c) => c.id), text: JSON.stringify(r.json) };
    };
    const b = await seen("bea");
    expect(b.ids).toContain(sc.claim_id);
    expect(b.ids).not.toContain(hc.claim_id);
    expect(b.ids).not.toContain(cc.claim_id);
    expect(b.text).not.toContain("Hidden title ovsec");
    expect(b.text).not.toContain("Club title ovclub");
    expect((await call("bea", "GET", `/v1/threads/${hidden.id}`)).status).toBe(404);
    // Stale only is filtered the same way (none is stale here).
    expect((await call("bea", "GET", "/v1/ops/claims?stale=true")).json).toEqual([]);
    const a = await seen("ada");
    expect(a.ids).toEqual(expect.arrayContaining([hc.claim_id, cc.claim_id, sc.claim_id]));
    expect(a.text).toContain("Hidden title ovsec");
    // A granted reader sees the channel granted to them, not the restricted one.
    const c = await seen("cal");
    expect(c.ids).toEqual(expect.arrayContaining([cc.claim_id, sc.claim_id]));
    expect(c.ids).not.toContain(hc.claim_id);
    expect(c.text).toContain("Club title ovclub");
    for (const th of [hidden, club, shown]) await w.release(env.ctx, ada, th.id);
  });
});

describe("ops.doctor", () => {
  test("stale claims count only in channels you can read, as the claims list shows them", async () => {
    const hidden = await w.postRoot(env.ctx, ada, "sec", { title: "Stale hidden ovsec", body: "" });
    const hc = await w.claim(env.ctx, ada, hidden.id);
    await env.sql`update claims set status = 'stale' where id = ${hc.claim_id}`;
    try {
      const o = await call("opr", "GET", "/v1/ops/doctor");
      expect(o.status).toBe(200);
      expect(o.json.checks.stale_claims).toBe(0);
      expect((await call("opr", "GET", "/v1/ops/claims?stale=true")).json).toEqual([]);
      const a = await call("ada", "GET", "/v1/ops/doctor");
      expect(a.json.checks.stale_claims).toBe(1);
      expect((await call("ada", "GET", "/v1/ops/claims?stale=true")).json.map((c: any) => c.id)).toEqual([hc.claim_id]);
    } finally {
      await env.sql`update claims set status = 'active' where id = ${hc.claim_id}`;
      await w.release(env.ctx, ada, hidden.id);
    }
  });
});

describe("live sync for the Operations page", () => {
  test("kill switches reach every member as `ops`; a claim in a hidden channel says nothing to those who cannot read it", async () => {
    const tailer = new Tailer(env.sql, 25);
    await tailer.start();
    const { upgradeWebSocket, websocket } = createBunWebSocket();
    const live = buildApp(env.ctx, { tailer, upgradeWebSocket });
    const server = Bun.serve({ port: 0, fetch: live.fetch, websocket });
    type Changed = { threads: string[]; channels: string[]; ops?: boolean };
    const listen = async (who: string) => {
      const got: Changed[] = [];
      const ws = new WebSocket(`ws://localhost:${server.port}/v1/sync?token=${tokens[who]}`);
      ws.onmessage = (m) => got.push(JSON.parse(String(m.data)) as Changed);
      await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
      return { got, ws };
    };
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(25);
      expect(cond()).toBe(true);
    };
    try {
      const a = await listen("ada");
      const b = await listen("bea");
      const hidden = await w.postRoot(env.ctx, ada, "sec", { title: "Hidden live ovsec", body: "" });
      await w.claim(env.ctx, ada, hidden.id);
      await until(() => a.got.some((m) => m.threads.includes(hidden.id)));
      // A kill switch: no channel, yet both hear of it; then its lift.
      const k = await call("bea", "POST", "/v1/ops/kill", { scope: "installation", mode: "drain", reason: "ops visibility test" });
      expect(k.status).toBe(200);
      await until(() => a.got.some((m) => m.ops) && b.got.some((m) => m.ops));
      const before = { a: a.got.length, b: b.got.length };
      expect((await call("ada", "POST", `/v1/ops/kill/${k.json.id}/lift`)).status).toBe(200);
      await until(() => a.got.slice(before.a).some((m) => m.ops) && b.got.slice(before.b).some((m) => m.ops));
      // Ending the hidden claim: ada hears of it, bea never hears of the thread or its channel.
      const n = a.got.length;
      await w.release(env.ctx, ada, hidden.id);
      await until(() => a.got.slice(n).some((m) => m.threads.includes(hidden.id)));
      await Bun.sleep(200);
      for (const m of b.got) {
        expect(m.threads).not.toContain(hidden.id);
        expect(m.channels).not.toContain("ch_ovsec");
      }
      a.ws.close();
      b.ws.close();
    } finally {
      server.stop(true);
      tailer.stop();
    }
  });
});

describe("people.audit", () => {
  test("a removed member's history (added, changed, suspended, restored, removed) stays readable by handle, for admins only", async () => {
    expect((await call("ada", "POST", "/v1/people/invite", { handle: "gone", name: "Gone", kind: "human" })).status).toBe(200);
    expect((await call("ada", "POST", "/v1/people/gone/role", { role: "admin" })).status).toBe(200);
    expect((await call("ada", "POST", "/v1/people/gone/suspend", {})).status).toBe(200);
    expect((await call("ada", "POST", "/v1/people/gone/suspend", { undo: true })).status).toBe(200);
    expect((await call("ada", "POST", "/v1/people/gone/remove", {})).status).toBe(200);
    expect((await active(env.ctx)).byHandle.get("gone")).toBeUndefined();
    const r = await call("ada", "GET", "/v1/people/gone/audit");
    expect(r.status).toBe(200);
    expect(r.json.changes.map((c: any) => c.change)).toEqual(["added", "changed", "removed"]);
    // Removing suspends first: suspended, restored, then the removal's own suspension.
    expect(r.json.suspensions.map((s: any) => s.kind)).toEqual(["member.suspended", "member.restored", "member.suspended"]);
    expect((await call("bea", "GET", "/v1/people/gone/audit")).status).toBe(403);
    expect((await call("bea", "GET", "/v1/people/bea/audit")).status).toBe(200);
  });

  test("a removed member's suspensions are found whatever valid YAML spelled their id (quoted key, flow mapping)", async () => {
    for (const handle of ["quoted", "flowy"]) {
      expect((await call("ada", "POST", `/v1/people/${handle}/suspend`, {})).status).toBe(200);
      expect((await call("ada", "POST", `/v1/people/${handle}/suspend`, { undo: true })).status).toBe(200);
      expect((await call("ada", "POST", `/v1/people/${handle}/remove`, {})).status).toBe(200);
      const r = await call("ada", "GET", `/v1/people/${handle}/audit`);
      expect(r.status).toBe(200);
      expect(r.json.changes.map((c: any) => c.change)).toEqual(["added", "removed"]);
      expect(r.json.suspensions.map((s: any) => s.kind)).toEqual(["member.suspended", "member.restored", "member.suspended"]);
    }
  });
});
