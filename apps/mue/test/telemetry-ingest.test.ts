// Telemetry ingest (ADR 0018, D4, plan "The concurrency model"): a registered gate's signed batches land as issues on
// the telemetry pool, with dedup, the per-minute store cap, transitions, releases, drops and directives.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import type { Ctx } from "../src/server/context.ts";
import { buildApp } from "../src/server/http.ts";
import * as telAdmin from "../src/server/telemetry-admin.ts";
import { registerRelease, setIssueStatus, telemetrySweep } from "../src/server/telemetry-issues.ts";
import { fingerprint } from "../src/telemetry/fingerprint.ts";
import { GATE_HEADER, INGEST_PATH } from "../src/telemetry/protocol.ts";
import { signedHeaders } from "../src/telemetry/sign.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, event, type App, type Gate, gateConfig, ingest, ingestRaw, item, newGate, newProject } from "./support/telemetry.ts";

let env: TestEnv;
let app: App;
let ada: Actor;
let gate: Gate;

/** A project with a policy file (`policy`: its YAML besides the issues channel). */
async function project(slug: string, policy = ""): Promise<{ id: string; num: number }> {
  const r = await newProject(env, ada, { slug, channel: "general" });
  if (policy) await apply(env, ada, { [`telemetry/${slug}.yaml`]: `issues_channel: general\n${policy}` });
  return { id: r.project.id, num: r.project.num };
}

const issues = async (projectId: string) => [...await env.tsql<{ id: string; status: string; events: string; users: number; unknown_release_events: string; first_release: string | null; last_release: string | null }[]>`
  select id, status, events, users, unknown_release_events, first_release, last_release from error_issues where project_id = ${projectId} order by events desc, first_seen, id`];
const transitions = async (issueId: string) => [...await env.tsql<{ kind: string; emitted: boolean; reason: string | null }[]>`
  select kind, emitted_at is not null as emitted, reason from error_issue_transitions where issue_id = ${issueId} order by id`];
const stored = async (issueId: string) => Number((await env.tsql<{ n: string }[]>`select count(*) as n from error_events where issue_id = ${issueId}`)[0]!.n);

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  gate = await newGate(env, ada);
});
afterAll(() => env.close());

describe("gate authentication", () => {
  const body = JSON.stringify({ events: [], drops: [] });
  const status = async (headers: Record<string, string>) => {
    const res = await app.fetch(new Request(`http://test${INGEST_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
    return { status: res.status, code: ((await res.json()) as { code?: string }).code };
  };

  test("a signed batch from a registered gate is taken", async () => {
    expect(await ingest(app, gate, [])).toEqual({ accepted: 0, stored: 0, counted: 0, dropped: 0, directives: {} });
  });

  test("unsigned, wrongly signed, stale, unknown or revoked: 401 before anything is read", async () => {
    expect(await status({})).toEqual({ status: 401, code: "gate_required" });
    expect(await status({ [GATE_HEADER]: gate.id })).toEqual({ status: 401, code: "bad_signature" });
    expect(await status({ [GATE_HEADER]: gate.id, ...(await signedHeaders("whsec_" + btoa("another secret of 24 b!"), body)) })).toEqual({ status: 401, code: "bad_signature" });
    expect(await status({ [GATE_HEADER]: gate.id, ...(await signedHeaders(gate.secret, body, { now: Date.now() - 10 * 60_000 })) })).toEqual({ status: 401, code: "bad_signature" });
    expect(await status({ [GATE_HEADER]: "tg_nope", ...(await signedHeaders(gate.secret, body)) })).toEqual({ status: 401, code: "unknown_gate" });
    const other = await newGate(env, ada);
    await telAdmin.gateRevoke(env.ctx, ada, other.id);
    expect(await status({ [GATE_HEADER]: other.id, ...(await signedHeaders(other.secret, body)) })).toEqual({ status: 401, code: "unknown_gate" });
    // A body changed after signing.
    const res = await app.fetch(new Request(`http://test${INGEST_PATH}`, { method: "POST", headers: { [GATE_HEADER]: gate.id, ...(await signedHeaders(gate.secret, body)) }, body: body.replace("[]", "[ ]") }));
    expect(res.status).toBe(401);
  });

  test("a member's session is not a gate", async () => {
    const token = await createSession(env.ctx, ada.memberId, "cli");
    expect(await status({ authorization: `Bearer ${token}` })).toEqual({ status: 401, code: "gate_required" });
  });

  test("over 1 MB or over 100 events: 413", async () => {
    const p = await project("big");
    const huge = await ingestRaw(app, gate, JSON.stringify({ events: [item(p.num, { ...event(), message: "x".repeat(1024 * 1024) })], drops: [] }));
    expect(huge.status).toBe(413);
    const many = await ingestRaw(app, gate, JSON.stringify({ events: Array.from({ length: 101 }, () => item(p.num, event())), drops: [] }));
    expect(many.status).toBe(413);
    expect(((await many.json()) as { code: string }).code).toBe("too_many_events");
    expect(await issues(p.id)).toEqual([]);
  });

  test("gate config: live projects with unrevoked keys and policies, ETag and 304", async () => {
    const p = await project("cfg", "allowed_origins: [https://app.example.com]\nresidency: ca\n");
    const extra = await telAdmin.keyNew(env.ctx, ada, "cfg", { allowed_origins: ["https://x.example.com"] });
    await telAdmin.keyRevoke(env.ctx, ada, extra.key.public_key);
    const res = await gateConfig(app, gate);
    expect(res.status).toBe(200);
    const cfg = (await res.json()) as { version: string; projects: { num: number; slug: string; keys: unknown[]; allowed_origins: string[]; residency: string }[] };
    const mine = cfg.projects.find((x) => x.slug === "cfg")!;
    expect(mine).toMatchObject({ num: p.num, allowed_origins: ["https://app.example.com"], residency: "ca" });
    expect(mine.keys).toHaveLength(1);
    expect(cfg.projects.find((x) => x.slug === "mue")).toMatchObject({ num: 1, keys: [] });
    expect(res.headers.get("etag")).toBe(`"${cfg.version}"`);
    expect((await gateConfig(app, gate, `"${cfg.version}"`)).status).toBe(304);
    await telAdmin.keyNew(env.ctx, ada, "cfg", {});
    expect((await gateConfig(app, gate, `"${cfg.version}"`)).status).toBe(200);
    const unsigned = await app.fetch(new Request("http://test/v1/telemetry/gate/config"));
    expect(unsigned.status).toBe(401);
  });
});

describe("issues", () => {
  test("events group by Mue's own fingerprint into one issue with counters, users, releases and an hourly row", async () => {
    const p = await project("group");
    const a = await ingest(app, gate, [
      item(p.num, event({ value: "x 1 undefined", user: "u1", release: "v1" }), "gate-hint-ignored"),
      item(p.num, event({ value: "x 2 undefined", user: "u2", release: "v2" }), "another-hint"),
      item(p.num, event({ value: "x 3 undefined", user: "u1", release: null })),
      item(p.num, event({ type: "RangeError", value: "out of range" })),
    ]);
    expect(a).toMatchObject({ accepted: 4, stored: 4, counted: 0, dropped: 0 });
    const [one, two] = await issues(p.id);
    expect(one).toMatchObject({ status: "open", events: "3", users: 2, first_release: "v1", last_release: "v2" });
    expect(two).toMatchObject({ events: "1", users: 0 });
    expect(await stored(one!.id)).toBe(3);
    const [hourly] = await env.tsql`select events, users from error_issue_hourly where issue_id = ${one!.id}`;
    expect(hourly).toEqual({ events: 3, users: 2 });
    const rel = [...await env.tsql`select version, registered from releases where project_id = ${p.id} order by 1`];
    expect(rel).toEqual([{ version: "v1", registered: false }, { version: "v2", registered: false }]);
    // Only a hash of the user is kept.
    const hashes = await env.tsql<{ user_hash: string }[]>`select user_hash from error_issue_users where issue_id = ${one!.id}`;
    expect(hashes.every((h) => /^[0-9a-f]{64}$/.test(h.user_hash) && !h.user_hash.includes("u1"))).toBe(true);
    const [ev] = await env.tsql<{ user_hash: string; payload: { user: { id: string } } }[]>`select user_hash, payload from error_events where issue_id = ${one!.id} limit 1`;
    expect(ev!.user_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a replayed webhook-id gets the stored answer and changes nothing", async () => {
    const p = await project("replay");
    const events = [item(p.num, event()), item(p.num, event())];
    const first = await ingest(app, gate, events, [], "msg_replayed");
    const again = await ingest(app, gate, events, [], "msg_replayed");
    expect(again).toEqual({ ...first, duplicate: true });
    expect((await issues(p.id))[0]!.events).toBe("2");
    // Another gate's batch with the same ID is its own.
    const other = await newGate(env, ada);
    expect((await ingest(app, other, events, [], "msg_replayed")).duplicate).toBeUndefined();
  });

  test("the store cap per issue per minute: the rest are counted, dropped as store_cap and the gate told to drop the hash", async () => {
    const p = await project("cap", "store_per_minute: 2\n");
    const a = await ingest(app, gate, Array.from({ length: 5 }, () => item(p.num, event({ type: "Loop" }), "100f")));
    expect(a).toMatchObject({ accepted: 5, stored: 2, counted: 3, dropped: 0 });
    const secs = a.directives[String(p.num)]!.fingerprints!["100f"]!;
    expect(secs).toBeGreaterThan(0);
    expect(secs).toBeLessThanOrEqual(60);
    const [iss] = await issues(p.id);
    expect(iss!.events).toBe("5");
    expect(await stored(iss!.id)).toBe(2);
    const [d] = await env.tsql`select category, reason, source, count from ingest_drops where project_id = ${p.id}`;
    expect(d).toEqual({ category: "error", reason: "store_cap", source: "mue", count: "3" });
  });

  test("past the project's volume across gates this minute: retry_after.error", async () => {
    const p = await project("flood", "gate_limits: { key: 3 }\n");
    const a = await ingest(app, gate, Array.from({ length: 6 }, () => item(p.num, event())));
    expect(a.directives[String(p.num)]?.retry_after).toBeUndefined();
    const b = await ingest(app, await newGate(env, ada), [item(p.num, event())]);
    expect(b.directives[String(p.num)]!.retry_after!["error"]).toBeGreaterThan(0);
  });

  test("D3 per key: a leaked browser key flooding is refused alone; the server key in the same project keeps landing", async () => {
    const r = await newProject(env, ada, { slug: "leak", channel: "general" });
    await apply(env, ada, { "telemetry/leak.yaml": "issues_channel: general\ngate_limits: { key: 3 }\n" });
    const browser = r.key.public_key;
    const server = (await telAdmin.keyNew(env.ctx, ada, "leak", {})).key.public_key;
    const num = String(r.project.num);
    // 7 > 3 × 2 from the browser key: its own retry_after; the project (2 live keys: ceiling 12) is not refused
    const a = await ingest(app, gate, Array.from({ length: 7 }, () => item(r.project.num, event())));
    expect(a.directives[num]!.keys![browser]!.retry_after!["error"]).toBeGreaterThan(0);
    expect(a.directives[num]!.retry_after).toBeUndefined();
    expect(a.directives[num]!.keys![server]).toBeUndefined();
    const b = await ingest(app, gate, [{ ...item(r.project.num, event()), key: server }]);
    expect(b.accepted).toBe(1);
    expect(b.directives[num]?.keys?.[server]).toBeUndefined();
    expect(b.directives[num]?.retry_after).toBeUndefined();
    const [k] = await env.tsql<{ minute_events: number }[]>`select minute_events from keys where public_key = ${server}`;
    expect(k!.minute_events).toBe(1);
  });

  test("new: the reason says 1 event, 1 user (singular), 2 events (plural)", async () => {
    const p = await project("plural");
    await ingest(app, gate, [item(p.num, event({ type: "Once", user: "u1" }))]);
    const [iss] = await issues(p.id);
    expect((await transitions(iss!.id)).find((t) => t.kind === "new")!.reason).toBe("1 event, 1 user");
    const q = await project("plural2", "min_events: 2\n");
    await ingest(app, gate, [item(q.num, event({ type: "Twice" })), item(q.num, event({ type: "Twice" }))]);
    const [i2] = await issues(q.id);
    expect((await transitions(i2!.id)).find((t) => t.kind === "new")!.reason).toBe("2 events, 0 users");
  });

  test("Mue keeps only the gate's user hash: a user's id, username and email from the gate are not stored", async () => {
    const p = await project("userids");
    const e = { ...event(), user: { id: "cust-48213", username: "alice.smith", email: "alice@example.com", segment: "pro" } };
    await ingest(app, gate, [item(p.num, e)]);
    const [row] = await env.tsql<{ payload: { user?: unknown } }[]>`select payload from error_events where project_id = ${p.id}`;
    expect(row!.payload.user).toEqual({ segment: "pro" });
  });

  test("an unknown project's events are dropped and counted", async () => {
    const a = await ingest(app, gate, [item(99999, event())]);
    expect(a).toMatchObject({ accepted: 0, dropped: 1 });
    expect([...await env.tsql`select reason, count from ingest_drops where project_id = 'unknown' and reason = 'unknown_project'`]).toEqual([{ reason: "unknown_project", count: "1" }]);
  });

  test("drop reports from the gate and the SDKs' client reports land in ingest_drops", async () => {
    const p = await project("drops");
    await ingest(app, gate, [], [
      { project: p.num, category: "error", reason: "rate_limited", source: "gate", count: 40 },
      { project: p.num, category: "error", reason: "ratelimit_backoff", source: "client_report", count: 7 },
      { project: p.num, category: "error", reason: "rate_limited", source: "gate", count: 2 },
      { project: p.num, category: "error", reason: "bogus", source: "mue" as "gate", count: 5 },
      { project: p.num, category: "error", reason: "bad", source: "gate", count: -1 },
    ]);
    expect([...await env.tsql`select reason, source, count from ingest_drops where project_id = ${p.id} order by source, reason`]).toEqual([
      { reason: "ratelimit_backoff", source: "client_report", count: "7" },
      { reason: "rate_limited", source: "gate", count: "42" },
    ]);
  });
});

describe("gate drops per group (hint)", () => {
  test("a hint equal to an issue's fingerprint adds to its events; one matching no issue is counted unmatched_hint (R5)", async () => {
    const p = await project("hinted");
    await ingest(app, gate, [item(p.num, event({ user: "a" }))]);
    const [iss] = await env.tsql<{ fingerprint_hash: string }[]>`select fingerprint_hash from error_issues where project_id = ${p.id}`;
    await ingest(app, gate, [], [
      { project: p.num, category: "error", reason: "directive", source: "gate", count: 5, hint: iss!.fingerprint_hash },
      { project: p.num, category: "error", reason: "fingerprint_limited", source: "gate", count: 3, hint: "abc123" },
    ]);
    expect((await issues(p.id)).map((i) => Number(i.events))).toEqual([6]);
    expect([...await env.tsql`select reason, count from ingest_drops where project_id = ${p.id} and source = 'mue'`]).toEqual([{ reason: "unmatched_hint", count: "3" }]);
  });
});

describe("transitions", () => {
  test("new: once, when the issue first has min_events and min_users", async () => {
    const p = await project("thresholds", "min_events: 3\nmin_users: 2\n");
    await ingest(app, gate, [item(p.num, event({ user: "a" })), item(p.num, event({ user: "a" })), item(p.num, event({ user: "a" }))]);
    const [iss] = await issues(p.id);
    expect(await transitions(iss!.id)).toEqual([]);
    await ingest(app, gate, [item(p.num, event({ user: "b" }))]);
    expect(await transitions(iss!.id)).toEqual([{ kind: "new", emitted: false, reason: "4 events, 2 users" }]);
    await ingest(app, gate, [item(p.num, event({ user: "c" })), item(p.num, event({ user: "d" }))]);
    expect((await transitions(iss!.id)).length).toBe(1);
  });

  test("new with the defaults: the first event, users or not", async () => {
    const p = await project("defaults");
    await ingest(app, gate, [item(p.num, event()), item(p.num, event())]);
    const [iss] = await issues(p.id);
    // A batch's events of one issue are taken together: the transition counts both.
    expect(await transitions(iss!.id)).toEqual([{ kind: "new", emitted: false, reason: "2 events, 0 users" }]);
  });

  test("expected: events keep counting hourly, nothing is stored, nothing emits", async () => {
    const p = await project("expected");
    await ingest(app, gate, [item(p.num, event())]);
    const [iss] = await issues(p.id);
    await setIssueStatus(env.ctx, ada, iss!.id, "expect", {});
    const a = await ingest(app, gate, [item(p.num, event()), item(p.num, event())]);
    expect(a).toMatchObject({ stored: 0, counted: 2 });
    expect((await issues(p.id))[0]).toMatchObject({ status: "expected", events: "3" });
    expect(await stored(iss!.id)).toBe(1);
    expect((await transitions(iss!.id)).map((t) => [t.kind, t.emitted])).toEqual([["new", false], ["expected", true]]);
  });

  test("ignored: reopens (not emitted) when its event count is reached, or its period ended", async () => {
    const p = await project("ignored");
    await ingest(app, gate, [item(p.num, event())]);
    const [iss] = await issues(p.id);
    await setIssueStatus(env.ctx, ada, iss!.id, "ignore", { events: 2 });
    await ingest(app, gate, [item(p.num, event())]);
    expect((await issues(p.id))[0]!.status).toBe("ignored");
    await ingest(app, gate, [item(p.num, event())]);
    expect((await issues(p.id))[0]!.status).toBe("open");
    await setIssueStatus(env.ctx, ada, iss!.id, "ignore", { for: "1h" });
    await ingest(app, gate, [item(p.num, event())]);
    expect((await issues(p.id))[0]!.status).toBe("ignored");
    await env.tsql`update error_issues set ignored_until = now() - interval '1 minute' where id = ${iss!.id}`;
    await ingest(app, gate, [item(p.num, event())]);
    expect((await issues(p.id))[0]!.status).toBe("open");
    expect((await transitions(iss!.id)).map((t) => [t.kind, t.emitted])).toEqual([["new", false], ["ignored", true], ["reopened", true], ["ignored", true], ["reopened", true]]);
  });

  test("resolved by SHA: an event from a release without the fix stays resolved; one from a release with it regresses", async () => {
    const p = await project("regress");
    await registerRelease(env.ctx, ada, "regress", { version: "v1", sha: "aaaaaaa" });
    await ingest(app, gate, [item(p.num, event({ release: "v1" }))]);
    const [iss] = await issues(p.id);
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "bbbbbbb", releases_containing: [] });
    await ingest(app, gate, [item(p.num, event({ release: "v1" }))]);
    expect((await issues(p.id))[0]!.status).toBe("resolved");
    // An unregistered release, or none, never reopens: counted on the issue.
    await ingest(app, gate, [item(p.num, event({ release: "v9-unregistered" })), item(p.num, event({ release: null }))]);
    expect((await issues(p.id))[0]).toMatchObject({ status: "resolved", unknown_release_events: "2" });
    await registerRelease(env.ctx, ada, "regress", { version: "v2", sha: "ccccccc", fixes: [iss!.id] });
    await ingest(app, gate, [item(p.num, event({ release: "v2" }))]);
    expect((await issues(p.id))[0]!.status).toBe("open");
    expect((await transitions(iss!.id)).map((t) => [t.kind, t.emitted])).toEqual([["new", false], ["resolved", true], ["regressed", false]]);
    expect((await transitions(iss!.id))[2]!.reason).toBe("an event from v2, which contains the fix");
  });

  test("resolve naming the registered releases that contain the fix (ancestry decided in the caller's checkout)", async () => {
    const p = await project("contain");
    await registerRelease(env.ctx, ada, "contain", { version: "v5" });
    await ingest(app, gate, [item(p.num, event({ release: "v4" }))]);
    const [iss] = await issues(p.id);
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "ddddddd", releases_containing: ["v5"] });
    await ingest(app, gate, [item(p.num, event({ release: "v5" }))]);
    expect((await issues(p.id))[0]!.status).toBe("open");
    await expect(setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "ddddddd", releases_containing: ["nope"] })).rejects.toMatchObject({ code: "unknown_release" });
  });

  test("--no-ancestry: only a release registered after the resolve reopens it", async () => {
    const p = await project("noancestry");
    await registerRelease(env.ctx, ada, "noancestry", { version: "before" });
    await ingest(app, gate, [item(p.num, event({ release: "before" }))]);
    const [iss] = await issues(p.id);
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "eeeeeee", no_ancestry: true });
    await ingest(app, gate, [item(p.num, event({ release: "before" }))]);
    expect((await issues(p.id))[0]!.status).toBe("resolved");
    await registerRelease(env.ctx, ada, "noancestry", { version: "after" });
    await ingest(app, gate, [item(p.num, event({ release: "after" }))]);
    expect((await issues(p.id))[0]!.status).toBe("open");
    expect((await transitions(iss!.id)).at(-1)).toEqual({ kind: "regressed", emitted: false, reason: "an event from after, registered after the resolve" });
  });

  test("a SHA-256 commit resolves and registers (7 to 64 hex, as the CLI sends)", async () => {
    const p = await project("sha256");
    await ingest(app, gate, [item(p.num, event())]);
    const [iss] = await issues(p.id);
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "ab".repeat(32) });
    await registerRelease(env.ctx, ada, "sha256", { version: "v1", sha: "cd".repeat(32) });
    await expect(setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "a".repeat(65) })).rejects.toMatchObject({ code: "bad_sha" });
    await expect(setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "abcdef" })).rejects.toMatchObject({ code: "bad_sha" });
  });

  test("a re-resolve forgets the earlier resolve's fix releases: an event from a release with only the old fix stays resolved", async () => {
    const p = await project("reresolve");
    await registerRelease(env.ctx, ada, "reresolve", { version: "v2" });
    await registerRelease(env.ctx, ada, "reresolve", { version: "v3" });
    await ingest(app, gate, [item(p.num, event({ release: "v2" }))]);
    const [iss] = await issues(p.id);
    // Fix A is in v2: a v2 event regresses it. Fix B is only in v3: a later v2 event says nothing about B.
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "aaaaaaa", releases_containing: ["v2"] });
    await ingest(app, gate, [item(p.num, event({ release: "v2" }))]);
    expect((await issues(p.id))[0]!.status).toBe("open");
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "bbbbbbb", releases_containing: ["v3"] });
    await ingest(app, gate, [item(p.num, event({ release: "v2" }))]);
    expect((await issues(p.id))[0]!.status).toBe("resolved");
    await ingest(app, gate, [item(p.num, event({ release: "v3" }))]);
    expect((await issues(p.id))[0]!.status).toBe("open");
  });

  test("a re-resolve by --release forgets the earlier release: an event from it stays resolved", async () => {
    const p = await project("rerelease");
    await registerRelease(env.ctx, ada, "rerelease", { version: "v2" });
    await ingest(app, gate, [item(p.num, event({ release: "v2" }))]);
    const [iss] = await issues(p.id);
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { release: "v2" });
    await ingest(app, gate, [item(p.num, event({ release: "v2" }))]);
    expect((await issues(p.id))[0]!.status).toBe("open");
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { release: "v3" });
    await ingest(app, gate, [item(p.num, event({ release: "v2" }))]);
    expect((await issues(p.id))[0]!.status).toBe("resolved");
    // v3, registered later, has the fix: its event regresses the issue.
    await registerRelease(env.ctx, ada, "rerelease", { version: "v3" });
    await ingest(app, gate, [item(p.num, event({ release: "v3" }))]);
    expect((await issues(p.id))[0]!.status).toBe("open");
  });
});

describe("concurrency", () => {
  test("parallel batches on the same fingerprints, in every order, never deadlock and lose nothing", async () => {
    const p = await project("parallel", "store_per_minute: 1000\n");
    const types = ["A", "B", "C", "D", "E"];
    const batches = Array.from({ length: 12 }, (_, b) =>
      Array.from({ length: 40 }, (_, i) => item(p.num, event({ type: types[(i * (b + 1) + b) % types.length]!, user: `u${i % 7}` }))));
    const answers = await Promise.all(batches.map((events) => ingest(app, gate, events)));
    expect(answers.reduce((n, a) => n + a.accepted, 0)).toBe(480);
    const rows = await issues(p.id);
    expect(rows.length).toBe(5);
    expect(rows.reduce((n, r) => n + Number(r.events), 0)).toBe(480);
    for (const r of rows) expect(r.users).toBeLessThanOrEqual(7);
    for (const r of rows) expect((await transitions(r.id)).filter((t) => t.kind === "new").length).toBe(1);
  });

  test("ingest never touches the work pool", async () => {
    let used = 0;
    const poisoned = new Proxy(env.sql, {
      apply: (target, self, args) => {
        used++;
        return Reflect.apply(target as never, self, args);
      },
      get: (target, k, r) => {
        if (k === "begin" || k === "reserve" || k === "unsafe") used++;
        return Reflect.get(target, k, r);
      },
    });
    const ctx: Ctx = { ...env.ctx, sql: poisoned };
    const isolated = buildApp(ctx);
    const p = await project("isolated");
    const a = await ingest(isolated, gate, [item(p.num, event()), item(p.num, event({ type: "Other" }))], [{ project: p.num, category: "error", reason: "x", source: "gate", count: 1 }]);
    expect(a.stored).toBe(2);
    expect((await gateConfig(isolated, gate)).status).toBe(200);
    expect(used).toBe(0);
  });

  test("Mue groups by its own fingerprint, not the gate's hint", async () => {
    const p = await project("hint");
    const e = event({ type: "Same" });
    await ingest(app, gate, [item(p.num, e, "hint-one"), item(p.num, event({ type: "Same" }), "hint-two")]);
    const rows = await env.tsql<{ fingerprint_hash: string }[]>`select fingerprint_hash from error_issues where project_id = ${p.id}`;
    expect([...rows]).toEqual([{ fingerprint_hash: (await fingerprint(e)).hash }]);
  });
});

describe("no partition", () => {
  test("an event with no partition for today is counted on its issue and dropped as no_partition", async () => {
    const p = await project("nopart");
    const today = `error_events_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
    const moved = await env.tsql<{ n: string }[]>`select count(*) as n from ${env.tsql(today)}`;
    expect(moved.length).toBe(1);
    await env.tsql.unsafe(`alter table error_events detach partition ${today}`);
    try {
      const a = await ingest(app, gate, [item(p.num, event())]);
      expect(a).toMatchObject({ accepted: 1, stored: 0, dropped: 1 });
      expect((await issues(p.id))[0]!.events).toBe("1");
      expect([...await env.tsql`select reason, count from ingest_drops where project_id = ${p.id}`]).toEqual([{ reason: "no_partition", count: "1" }]);
    } finally {
      await env.tsql.unsafe(`alter table error_events attach partition ${today} for values from ('${new Date().toISOString().slice(0, 10)} 00:00:00+00') to ('${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)} 00:00:00+00')`);
    }
    expect((await telemetrySweep(env.ctx)).created).not.toContain(today);
  });
});

describe("hardening (council P1 round 1)", () => {
  test("H1: a 2000-row drop report makes a bounded number of rows, named only from the known lists", async () => {
    const p = await project("hostile-drops");
    const rows = Array.from({ length: 2000 }, (_, i) => ({ project: p.num, category: `cat-${i}`, reason: `reason-${i}`, source: "client_report" as const, count: 1 }));
    rows.push({ project: p.num, category: "error", reason: "queue_overflow", source: "client_report", count: 5 });
    rows.push({ project: p.num, category: "error", reason: "rate_limited", source: "gate" as never, count: 2 });
    await ingest(app, gate, [], rows);
    const got = [...await env.tsql<{ category: string; reason: string; source: string; count: string }[]>`
      select category, reason, source, count from ingest_drops where project_id = ${p.id} order by source, category, reason`];
    expect(got).toEqual([
      { category: "error", reason: "queue_overflow", source: "client_report", count: "5" },
      { category: "other", reason: "other", source: "client_report", count: "2000" },
      { category: "error", reason: "rate_limited", source: "gate", count: "2" },
    ]);
  });

  test("H1: past 500 distinct rows in one batch, the rest fold into one unknown overflow row", async () => {
    const many = [await project("fold-0"), await project("fold-1"), await project("fold-2")];
    const reasons = ["bad_origin", "directive", "filtered", "fingerprint_limited", "forward_blocked", "forward_failed", "forward_backlog", "malformed", "rate_limited", "skipped_item", "too_large", "unsupported_encoding", "upstream_backlog", "upstream_failed"];
    const cats = ["default", "error", "transaction", "replay", "security", "attachment", "session", "internal", "profile", "profile_chunk", "monitor", "feedback", "metric_bucket", "span", "log_item", "log_byte"];
    const rows = many.flatMap((p) => reasons.flatMap((reason) => cats.map((category) => ({ project: p.num, category, reason, source: "gate" as const, count: 1 }))));
    expect(rows.length).toBe(672);
    await ingest(app, gate, [], rows);
    const n = await env.tsql<{ rows: string; total: string }[]>`select count(*) as rows, sum(count) as total from ingest_drops where project_id = any(${many.map((p) => p.id)})`;
    const overflow = await env.tsql<{ count: string }[]>`select count from ingest_drops where project_id = 'unknown' and reason = 'overflow'`;
    expect(Number(n[0]!.rows)).toBeLessThanOrEqual(500);
    expect(Number(n[0]!.total) + Number(overflow[0]!.count)).toBe(672);
  });

  test("H2: NUL bytes, lone surrogates and a cut emoji in release and message never fail a batch: every event is stored", async () => {
    const p = await project("hostile-text");
    const bad = [
      { ...event({ type: "Nul", release: "v1\u0000x" }), message: "a\u0000b" },
      { ...event({ type: "Lone", release: "v\ud800" }), message: "x\udc00y\ud83d" },
      { ...event({ type: "Cut", release: `${"r".repeat(199)}😀` }), message: `${"m".repeat(8 * 1024 - 1)}😀 tail` },
      { ...event({ type: "Fine" }), message: "ok", tags: { "k\u0000": "v\ud800" }, extra: { "\ud800key": "a\u0000" } },
    ];
    const a = await ingest(app, gate, bad.map((e) => item(p.num, e)));
    expect(a).toMatchObject({ accepted: 4, stored: 4, dropped: 0 });
    const rows = await env.tsql<{ release: string | null; payload: { message?: string; release?: string } }[]>`
      select release, payload from error_events where project_id = ${p.id} order by occurred_at`;
    expect(rows).toHaveLength(4);
    const text = JSON.stringify(rows);
    expect(text).not.toContain("\\u0000");
    expect(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i.test(text)).toBe(false);
    expect(rows.map((r) => r.release)).toEqual(expect.arrayContaining(["v1x", "v�", "r".repeat(199)]));
    const [rel] = await env.tsql`select count(*) as n from releases where project_id = ${p.id}`;
    expect(Number(rel!["n"])).toBe(4);
  });

  test("H3: an event's key must be a live key of its project; a gate writes to and is told about only its projects", async () => {
    const a = await project("scoped-a");
    const b = await project("scoped-b");
    const [aKey] = await env.tsql<{ public_key: string }[]>`select public_key from keys where project_id = ${a.id}`;
    // a made-up key, another project's key, a revoked key: refused as bad_key; the right key lands
    const extra = await telAdmin.keyNew(env.ctx, ada, "scoped-a", {});
    await telAdmin.keyRevoke(env.ctx, ada, extra.key.public_key);
    const r = await ingest(app, gate, [
      { ...item(a.num, event()), key: "f".repeat(32) },
      { ...item(a.num, event()), key: (await env.tsql<{ public_key: string }[]>`select public_key from keys where project_id = ${b.id}`)[0]!.public_key },
      { ...item(a.num, event()), key: extra.key.public_key },
      { ...item(a.num, event()), key: aKey!.public_key },
    ]);
    expect(r).toMatchObject({ accepted: 1, dropped: 3 });
    expect([...await env.tsql`select reason, count from ingest_drops where project_id = ${a.id} and source = 'mue'`]).toEqual([{ reason: "bad_key", count: "3" }]);

    // a gate scoped to b: a's events are unknown to it, its config names only b
    const scoped = await newGate(env, ada, { projects: ["scoped-b"] });
    const s = await ingest(app, scoped, [item(a.num, event()), item(b.num, event())], [{ project: a.num, category: "error", reason: "rate_limited", source: "gate", count: 4 }]);
    expect(s).toMatchObject({ accepted: 1, dropped: 1 });
    const cfg = (await (await gateConfig(app, scoped)).json()) as { projects: { slug: string; user_salt: string }[] };
    expect(cfg.projects.map((x) => x.slug)).toEqual(["scoped-b"]);
    expect(cfg.projects[0]!.user_salt).toMatch(/^[0-9a-f]{64}$/);
    expect(Number((await env.tsql`select coalesce(sum(count), 0) as n from ingest_drops where project_id = ${a.id} and reason = 'rate_limited'`)[0]!["n"])).toBe(0);
    // a scope names its projects or says all, never neither
    await expect(telAdmin.gateNew(env.ctx, ada, {})).rejects.toMatchObject({ code: "gate_scope" });
    await expect(telAdmin.gateNew(env.ctx, ada, { projects: ["nope"] })).rejects.toMatchObject({ status: 404 });
    expect((await telAdmin.gates(env.ctx, ada)).gates.find((g) => g.id === scoped.id)!.projects).toEqual(["scoped-b"]);
  });

  test("M6: users count by the gate's hash; an event with none or a malformed one counts no user", async () => {
    const p = await project("users");
    const h = (s: string) => s.repeat(64 / s.length);
    const base = { ...item(p.num, event({ type: "Users" })) };
    await ingest(app, gate, [
      { ...base, event: event({ type: "Users" }), user_hash: h("a1") },
      { ...base, event: event({ type: "Users" }), user_hash: h("b2") },
      { ...base, event: event({ type: "Users" }), user_hash: h("a1") },
      { ...base, event: event({ type: "Users" }), user_hash: "not-a-hash" },
    ]);
    expect((await issues(p.id))[0]).toMatchObject({ events: "4", users: 2 });
  });

  test("M7: the public routes refuse cheaply: no signing headers, a stale or odd timestamp, an over-1 MB length", async () => {
    const body = JSON.stringify({ events: [], drops: [] });
    const post = (headers: Record<string, string>, b = body) => app.fetch(new Request(`http://test${INGEST_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.7", ...headers }, body: b }));
    const signed = await signedHeaders(gate.secret, body);
    const code = async (r: Response) => [r.status, ((await r.json()) as { code: string }).code];
    expect(await code(await post({ [GATE_HEADER]: gate.id, "webhook-id": "x", "webhook-signature": "v1,x" }))).toEqual([401, "bad_signature"]);
    expect(await code(await post({ [GATE_HEADER]: gate.id, ...signed, "webhook-timestamp": "12e3" }))).toEqual([401, "bad_signature"]);
    expect(await code(await post({ [GATE_HEADER]: gate.id, ...signed, "content-length": String(2 * 1024 * 1024) }))).toEqual([413, "too_large"]);
  });

  test("G2: no per-address lockout: a valid gate is served while another client at the same address keeps failing", async () => {
    const body = JSON.stringify({ events: [], drops: [] });
    const at = { "content-type": "application/json", "x-forwarded-for": "198.51.100.9" };
    const post = (headers: Record<string, string>) => app.fetch(new Request(`http://test${INGEST_PATH}`, { method: "POST", headers: { ...at, ...headers }, body }));
    // a rotated-out gate, a skewed neighbour and a stranger behind the same egress, 60 times each
    const old = await newGate(env, ada);
    const oldSigned = await signedHeaders(old.secret, body);
    await telAdmin.gateRevoke(env.ctx, ada, old.id);
    for (let i = 0; i < 60; i++) {
      expect((await post({ [GATE_HEADER]: old.id, ...oldSigned })).status).toBe(401);
      expect((await post({ [GATE_HEADER]: "tg_nope", ...oldSigned })).status).toBe(401);
      expect((await post({ [GATE_HEADER]: gate.id, ...(await signedHeaders(gate.secret, body)), "webhook-timestamp": String(Math.floor(Date.now() / 1000) - 3600) })).status).toBe(401);
    }
    const res = await post({ [GATE_HEADER]: gate.id, ...(await signedHeaders(gate.secret, body)) });
    expect(res.status).toBe(200);
    expect((await gateConfig(app, gate)).status).toBe(200);
  });

  test("G10: while the gates cannot be read, requests answer 503 from one failed lookup a second; never unknown_gate; after recovery the gate is served", async () => {
    let down = true;
    let lookups = 0;
    const tsql = new Proxy(env.tsql, {
      apply: (target, self, args) => {
        if (String((args[0] as string[])?.join?.("")).includes("from telemetry.gates")) {
          lookups++;
          if (down) return Promise.reject(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }));
        }
        return Reflect.apply(target as never, self, args);
      },
    });
    const flaky = buildApp({ ...env.ctx, tsql } as Ctx);
    const body = JSON.stringify({ events: [], drops: [] });
    const logged: unknown[][] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void logged.push(a);
    let answers: Response[];
    try {
      answers = await Promise.all(Array.from({ length: 10 }, () => ingestRaw(flaky, gate, body)));
      for (let i = 0; i < 10; i++) answers.push(await ingestRaw(flaky, gate, body));
      answers.push(await gateConfig(flaky, gate));
    } finally {
      console.error = orig;
    }
    // J1: the failed lookup is logged on Mue's side, once (the memo answers the rest without a lookup)
    expect(logged.filter((a) => a[0] === "telemetry gates lookup")).toEqual([["telemetry gates lookup", "connection refused"]]);
    for (const r of answers) {
      expect([r.status, ((await r.json()) as { code: string }).code, r.headers.get("retry-after")]).toEqual([503, "unavailable", "1"]);
    }
    expect(lookups).toBe(1);
    down = false;
    await Bun.sleep(1_050);
    expect((await ingestRaw(flaky, gate, body)).status).toBe(200);
    expect((await gateConfig(flaky, gate)).status).toBe(200);
    expect(lookups).toBe(2);
  });

  test("M7: gates are cached; a revoke on this node takes effect at once", async () => {
    const g = await newGate(env, ada);
    expect((await gateConfig(app, g)).status).toBe(200);
    await telAdmin.gateRevoke(env.ctx, ada, g.id);
    expect((await gateConfig(app, g)).status).toBe(401);
  });

  test("M9: Mue records a gate's last request and version, and its last error", async () => {
    const g = await newGate(env, ada);
    await ingestRaw(app, g, JSON.stringify({ events: [], drops: [] }), { headers: { "mue-gate-version": "p1.1" } });
    expect((await ingestRaw(app, g, "{ not json")).status).toBe(422);
    await Bun.sleep(50);
    const [row] = await env.tsql<{ last_seen_at: Date | null; version: string | null; last_error: string | null }[]>`select last_seen_at, version, last_error from gates where id = ${g.id}`;
    expect(row!.last_seen_at).not.toBeNull();
    expect(row!.version).toBe("p1.1");
    expect(row!.last_error).toMatch(/^422 /);
  });

  test("G5: a request that never verified (bad signature, unsigned 413) leaves a real gate's last_error alone", async () => {
    const g = await newGate(env, ada);
    const body = JSON.stringify({ events: [], drops: [] });
    expect((await ingestRaw(app, g, body, { headers: { "webhook-signature": "v1,AAAA" } })).status).toBe(401);
    const big = "x".repeat(1024 * 1024 + 10);
    const huge = await app.fetch(new Request(`http://test${INGEST_PATH}`, { method: "POST", headers: { "content-type": "application/json", [GATE_HEADER]: g.id, ...(await signedHeaders(g.secret, body)) }, body: big }));
    expect(huge.status).toBe(413);
    await Bun.sleep(50);
    const [row] = await env.tsql<{ last_error: string | null; last_error_at: Date | null }[]>`select last_error, last_error_at from gates where id = ${g.id}`;
    expect(row).toEqual({ last_error: null, last_error_at: null });
  });

  test("G8: a drop row past 1e9 is clamped, not skipped: the real drops merged into it are kept", async () => {
    const p = await project("clamped");
    await ingest(app, gate, [], [{ project: p.num, category: "error", reason: "queue_overflow", source: "client_report", count: 2e9 + 3 }]);
    expect([...await env.tsql`select reason, count from ingest_drops where project_id = ${p.id} and source = 'client_report'`]).toEqual([{ reason: "queue_overflow", count: "1000000000" }]);
  });

  test("G7: the retention sweep finds expired user hashes by index, not by reading the table", async () => {
    await env.tsql`set enable_seqscan = off`;
    try {
      const plan = (await env.tsql.unsafe(`explain select u.issue_id from error_issue_users u where u.at < now() - interval '30 days'`)).map((r) => Object.values(r)[0]).join("\n");
      expect(plan).toContain("error_issue_users_at");
    } finally {
      await env.tsql`set enable_seqscan = on`;
    }
  });

  test("F7: one issue's events in a batch are taken together: counters, the store cap, and a regression judged per release", async () => {
    const p = await project("grouped", "store_per_minute: 3\n");
    const a = await ingest(app, gate, Array.from({ length: 40 }, (_, i) => item(p.num, event({ type: "Grouped", user: `u${i % 4}` }))));
    expect(a).toMatchObject({ accepted: 40, stored: 3, counted: 37 });
    const [iss] = await issues(p.id);
    expect(iss).toMatchObject({ events: "40", users: 4 });
    expect([...await env.tsql`select events, users from error_issue_hourly where issue_id = ${iss!.id}`]).toEqual([{ events: 40, users: 4 }]);
    expect((await transitions(iss!.id)).map((t) => t.kind)).toEqual(["new"]);
    // Resolved, fixed in v2: a batch from v1 (no fix), an unregistered release and v2 regresses once, on v2.
    await registerRelease(env.ctx, ada, "grouped", { version: "v1" });
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { in: "abcdef1" });
    await registerRelease(env.ctx, ada, "grouped", { version: "v2", fixes: [iss!.id] });
    await ingest(app, gate, [item(p.num, event({ type: "Grouped", release: "v1" })), item(p.num, event({ type: "Grouped", release: "nightly" })), item(p.num, event({ type: "Grouped", release: "v2" }))]);
    const after = await transitions(iss!.id);
    expect(after.filter((t) => t.kind === "regressed")).toEqual([{ kind: "regressed", emitted: false, reason: "an event from v2, which contains the fix" }]);
    expect((await issues(p.id))[0]).toMatchObject({ status: "open", events: "43", unknown_release_events: "0" });
  });

  test("L12: batches naming the same releases in opposite orders, in parallel, never deadlock", async () => {
    const p = await project("rel-order", "store_per_minute: 1000\n");
    const versions = Array.from({ length: 20 }, (_, i) => `r${i}`);
    const batch = (order: string[], t: string) => order.map((v) => item(p.num, event({ type: t, release: v })));
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => ingest(app, gate, batch(i % 2 ? [...versions].reverse() : versions, i % 3 ? "Ra" : "Rb"))));
    expect(answers.reduce((n, a) => n + a.stored, 0)).toBe(160);
  });
});
