// Org structure and manual runs (ADR 0004): managers act where their reports act, and run threads
// with an agent now, next or last in its queue.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { can, manages, workChannels, type Actor } from "../src/domain/access.ts";
import { compile, ConfigError } from "../src/domain/config.ts";
import { newId, sha256 } from "../src/domain/ids.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { migrate } from "../src/server/db.ts";
import { buildApp } from "../src/server/http.ts";
import { kill, lift, why } from "../src/server/ops.ts";
import * as people from "../src/server/people.ts";
import { queue, threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor, bob: Actor, cara: Actor, dan: Actor;
const id = (handle: string) => env.snap.byHandle.get(handle)!;
const as = (handle: string): Actor => ({ memberId: id(handle), sessionKind: "cli" });
const member = (key: string, handle: string, kind: string, manager?: string) =>
  `id: mb_01org${key.padEnd(21, "0")}\nname: ${handle}\nkind: ${kind}\nrole: member\nteams: [${kind === "agent" ? "agents" : "people"}]\n${manager ? `manager: ${manager}\n` : ""}`;
const run = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
// shop: cara holds only the claim grant, codex works it. Not cara's report: only the old dispatch rule applies.
const shop = (dispatch: string) => `schema: 1\nid: ch_01orgshop00000000000000000\ntitle: Shop\nprocess:\n  run: ${JSON.stringify(run)}\n  exits:\n    done: { kind: settle }\nops:\n  dispatch: ${dispatch}\naccess:\n  grants:\n    read: [member:cara, member:codex, member:zed]\n    claim: [member:cara]\n    work: [member:codex]\n`;
const lab = (extra = "") => `schema: 1\nid: ch_01orglab000000000000000000\ntitle: Lab\nprocess:\n  run: ${JSON.stringify(run)}\n  exits:\n    done: { kind: settle }\nops:\n  dispatch: off\n${extra}access:\n  grants:\n    read: [member:claude, member:codex]\n    post: [member:claude]\n    reply: [member:claude]\n`;

async function code(p: Promise<unknown>): Promise<string> {
  const e = await p.then(() => null, (x) => x);
  if (!(e instanceof Problem)) throw new Error(`expected a problem, got ${e}`);
  return e.code;
}

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

async function advert(handle: string, capacity: number) {
  await env.sql`insert into hosts (member_id, adverts) values (${id(handle)}, ${env.sql.json({ workspaces: ["monorepo"], capacity, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})
                on conflict (id) do update set adverts = excluded.adverts`;
}

/** Lift kills, end every live claim and cancel open threads, so each test starts from an empty queue. */
async function reset() {
  await env.sql`update kill_switches set lifted_at = now() where lifted_at is null`;
  for (const c of await env.sql<{ id: string; host_id: string }[]>`select id, host_id from claims where status <> 'ended' and kind <> 'human'`) {
    await w.report(env.ctx, c.host_id, c.id, { outcome: "host_terminating" });
  }
  for (const t of await env.sql<{ id: string }[]>`select id from threads where state in ('ready','blocked','waiting','claimed')`) {
    await w.threadVerb(env.ctx, ada, t.id, "cancel").catch(() => {});
  }
}

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  // dan → bob → claude: bob manages claude directly, dan through bob. cara is nobody's manager.
  await apply({
    "people/members/dan.yaml": member("dan", "dan", "human"),
    "people/members/bob.yaml": member("bob", "bob", "human", "dan"),
    "people/members/cara.yaml": member("cara", "cara", "human"),
    "people/members/claude.yaml": `${env.snap.files["people/members/claude.yaml"]!}manager: bob\n`,
    "channels/lab/channel.yaml": lab(),
    "people/members/zed.yaml": member("zed", "zed", "agent"),
    "channels/shop/channel.yaml": shop("manual"),
    "channels/vault/channel.yaml": "schema: 1\nid: ch_01orgvault0000000000000000\ntitle: Vault\naccess:\n  restricted: true\n  grants:\n    work: [member:claude]\n",
  });
  bob = as("bob");
  cara = as("cara");
  dan = as("dan");
  await advert("claude", 25);
  await advert("codex", 25);
  await advert("zed", 25);
});
afterAll(() => env.close());

describe("org structure", () => {
  test("the compiler rejects an unknown manager and a cycle", () => {
    const files = env.snap.files;
    const bad = (path: string, text: string) => {
      try {
        compile("cf", { ...files, [path]: text });
      } catch (e) {
        return (e as ConfigError).invalid.map((i) => i.message).join("\n");
      }
      return "";
    };
    expect(bad("people/members/cara.yaml", member("cara", "cara", "human", "nobody"))).toContain("unknown manager 'nobody'");
    expect(bad("people/members/dan.yaml", member("dan", "dan", "human", "claude"))).toContain("manager cycle");
    expect(bad("people/members/cara.yaml", member("cara", "cara", "human", "cara"))).toContain("manager cycle");
  });

  test("reports are everyone below, direct and indirect", () => {
    expect(manages(env.snap, id("bob"), id("claude"))).toBe(true);
    expect(manages(env.snap, id("dan"), id("claude"))).toBe(true);
    expect(manages(env.snap, id("claude"), id("bob"))).toBe(false);
    expect(manages(env.snap, id("cara"), id("claude"))).toBe(false);
  });

  test("a manager acts where its reports act, but never as admin, in restricted channels or in their queue", () => {
    const s = env.snap;
    const ch = (path: string) => s.channels.get(s.byPath.get(path)!)!;
    for (const key of ["read", "post", "reply"] as const) {
      expect(can(s, bob, key, ch("lab"))).toBe(true);
      expect(can(s, dan, key, ch("lab"))).toBe(true);
      expect(can(s, cara, key, ch("lab"))).toBe(false);
    }
    // claude works dev/implement: its managers may claim there; cara may not.
    expect(can(s, bob, "claim", ch("dev/implement"))).toBe(true);
    expect(can(s, cara, "claim", ch("dev/implement"))).toBe(false);
    expect(can(s, bob, "admin", ch("lab"))).toBe(false);
    expect(can(s, bob, "work", ch("dev/implement"))).toBe(false);
    expect(can(s, bob, "read", ch("vault"))).toBe(false);
    expect(workChannels(s, id("bob")).map((c) => c.path)).not.toContain("dev/implement");
  });

  test("admins set a manager by draft; removing a manager moves its reports up", async () => {
    expect(await code(people.setManager(env.ctx, bob, "cara", "bob"))).toBe("forbidden");
    expect(await code(people.setManager(env.ctx, ada, "dan", "claude"))).toBe("config_invalid");
    await people.setManager(env.ctx, ada, "cara", "@bob");
    env.snap = await active(env.ctx);
    expect(env.snap.members.get(id("cara"))!.manager).toBe("bob");
    await people.setManager(env.ctx, ada, "cara", null);
    env.snap = await active(env.ctx);
    expect(env.snap.members.get(id("cara"))!.manager).toBeUndefined();
    // A middle manager leaves: claude now reports to dan.
    await apply({ "people/members/eve.yaml": member("eve", "eve", "human", "dan"), "people/members/fay.yaml": member("fay", "fay", "human", "eve") });
    await people.remove(env.ctx, ada, "eve");
    env.snap = await active(env.ctx);
    expect(env.snap.members.get(id("fay"))!.manager).toBe("dan");
  });
});

describe("team managers (ADR 0005)", () => {
  const teamManager = (team: string) => env.snap.teams.get(team)?.manager;
  test("a team manager manages everyone in the team; unknown managers and cycles are rejected", async () => {
    const ch = (path: string) => env.snap.channels.get(env.snap.byPath.get(path)!)!;
    expect(manages(env.snap, id("cara"), id("codex"))).toBe(false);
    expect(await code(people.setTeamManager(env.ctx, bob, "foreman", "cara"))).toBe("forbidden");
    expect(await code(people.setTeamManager(env.ctx, ada, "nope", "cara"))).toBe("not_found");
    expect(await code(people.setTeamManager(env.ctx, ada, "foreman", "nobody"))).toBe("unknown_manager");
    await people.setTeamManager(env.ctx, ada, "foreman", "@cara");
    env.snap = await active(env.ctx);
    expect(teamManager("foreman")).toBe("cara");
    // codex is in foreman: cara now acts where codex acts, never as admin or in its queue.
    expect(manages(env.snap, id("cara"), id("codex"))).toBe(true);
    expect(can(env.snap, cara, "read", ch("lab"))).toBe(true);
    expect(can(env.snap, cara, "work", ch("shop"))).toBe(false);
    expect((await queue(env.ctx, ada, "codex")).manager?.handle).toBe("cara");
    // A team manager in its own team is not above itself.
    await people.setTeamManager(env.ctx, ada, "foreman", "codex");
    env.snap = await active(env.ctx);
    expect(manages(env.snap, id("codex"), id("codex"))).toBe(false);
    // people holds dan; claude is below dan (claude → bob → dan), so claude cannot manage people.
    expect(await code(people.setTeamManager(env.ctx, ada, "people", "claude"))).toBe("config_invalid");
    let message = "";
    try {
      compile("cf", { ...env.snap.files, "people/teams.yaml": "teams:\n  agents: { title: Agents }\n  foreman: { title: Foreman, manager: ghost }\n  people: { title: People }\n" });
    } catch (e) {
      message = (e as ConfigError).invalid.map((i) => i.message).join("\n");
    }
    expect(message).toContain("team 'foreman': unknown manager 'ghost'");
    await people.setTeamManager(env.ctx, ada, "foreman", null);
    env.snap = await active(env.ctx);
    expect(teamManager("foreman")).toBeUndefined();
  });

  test("a cycle through a team manager points at people/teams.yaml and the team to change", () => {
    const errors = (changes: Record<string, string>) => {
      try {
        compile("cf", { ...env.snap.files, ...changes });
      } catch (e) {
        return (e as ConfigError).invalid.map((i) => `${i.path}: ${i.message}`);
      }
      return [];
    };
    const teams = (managers: Record<string, string>) =>
      `teams:\n${["agents", "foreman", "people"].map((t) => `  ${t}: { title: ${t}${managers[t] ? `, manager: ${managers[t]}` : ""} }\n`).join("")}`;
    // bob is in foreman, codex in agents and foreman: bob → foreman's codex → agents' bob. Reported once.
    const bobInForeman = member("bob", "bob", "human", "dan").replace("teams: [people]", "teams: [foreman]");
    expect(errors({ "people/members/bob.yaml": bobInForeman, "people/teams.yaml": teams({ agents: "bob", foreman: "codex" }) })).toEqual([
      "people/teams.yaml: manager cycle: @bob → team foreman (@codex) → team agents (@bob); change the manager of team foreman or agents",
    ]);
    // Mixed with manager lines (claude → bob → dan, all but claude in people): only the team line is named.
    expect(errors({ "people/teams.yaml": teams({ people: "claude" }) })).toEqual([
      "people/teams.yaml: manager cycle: @bob → team people (@claude) → manager @bob; change the manager of team people",
      "people/teams.yaml: manager cycle: @dan → team people (@claude) → manager @bob → manager @dan; change the manager of team people",
    ]);
  });

  test("a team named '' is still a team: its own manager is no cycle, a cycle through it is on people/teams.yaml", () => {
    const compiled = (changes: Record<string, string>) => {
      try {
        return compile("cf", { ...env.snap.files, ...changes });
      } catch (e) {
        return (e as ConfigError).invalid.map((i) => `${i.path}: ${i.message}`);
      }
    };
    const teams = (managers: Record<string, string>) =>
      `teams:\n${["agents", "foreman", "people", ""].map((t) => `  ${JSON.stringify(t)}: { title: ${t || "blank"}${managers[t] ? `, manager: ${managers[t]}` : ""} }\n`).join("")}`;
    const bobIn = (list: string) => member("bob", "bob", "human", "dan").replace("teams: [people]", `teams: [${list}]`);
    // bob alone manages team '': no self-report, and reports match the same org without that team.
    const blank = compiled({ "people/members/bob.yaml": bobIn('people, ""'), "people/teams.yaml": teams({ "": "bob" }) });
    const plain = compiled({ "people/teams.yaml": teams({}) });
    if (Array.isArray(blank) || Array.isArray(plain)) throw new Error(`expected both to compile: ${blank} ${plain}`);
    expect(blank.reports.get(id("bob"))).not.toContain(id("bob"));
    expect(blank.reports).toEqual(plain.reports);
    // bob → team '' (codex) → team agents (bob): rejected on people/teams.yaml, the team quoted.
    expect(compiled({ "people/members/bob.yaml": bobIn('""'), "people/teams.yaml": teams({ "": "codex", agents: "bob" }) })).toEqual([
      'people/teams.yaml: manager cycle: @bob → team "" (@codex) → team agents (@bob); change the manager of team "" or agents',
    ]);
  });

  test("a manager: line that coincides with a team manager is a manager: line: the cycle stays on the member file", () => {
    // dan → claude both by dan's own line and by team foreman: the cycle claude → bob → dan → claude is all manager: lines.
    const dan = `${member("dan", "dan", "human", "claude").replace("teams: [people]", "teams: [foreman]")}`;
    let paths: string[] = [];
    try {
      compile("cf", { ...env.snap.files, "people/members/dan.yaml": dan, "people/teams.yaml": "teams:\n  agents: { title: agents }\n  foreman: { title: foreman, manager: claude }\n  people: { title: people }\n" });
    } catch (e) {
      paths = (e as ConfigError).invalid.map((i) => `${i.path}: ${i.message}`);
    }
    expect(paths).toContain("people/members/dan.yaml: manager cycle: @dan is above itself");
    expect(paths.filter((p) => p.startsWith("people/teams.yaml"))).toEqual([]);
  });

  test("removing a team manager hands the team to their manager", async () => {
    await apply({ "people/members/gil.yaml": member("gil", "gil", "human", "dan") });
    await people.setTeamManager(env.ctx, ada, "foreman", "gil");
    await people.remove(env.ctx, ada, "gil");
    env.snap = await active(env.ctx);
    expect(teamManager("foreman")).toBe("dan");
    await apply({ "people/members/hal.yaml": member("hal", "hal", "human") });
    await people.setTeamManager(env.ctx, ada, "foreman", "hal");
    await people.remove(env.ctx, ada, "hal");
    env.snap = await active(env.ctx);
    expect(teamManager("foreman")).toBeUndefined();
  });
});

describe("owner changes through team managers (ADR 0005)", () => {
  const admin = () => as("ivy");
  test("only an owner moves an owner under someone, through any file", async () => {
    await apply({ "people/members/ivy.yaml": member("ivy", "ivy", "human").replace("role: member", "role: admin") });
    // people holds ada, the owner: a manager there puts her below cara, with no change to her own file.
    expect(await code(people.setTeamManager(env.ctx, admin(), "people", "cara"))).toBe("forbidden");
    expect(await people.setTeamManager(env.ctx, admin(), "people", "cara").catch((e: Problem) => e.message)).toContain("owner changes need an owner");
    // foreman holds no owner: an admin sets and clears its manager.
    await people.setTeamManager(env.ctx, admin(), "foreman", "cara");
    await people.setTeamManager(env.ctx, admin(), "foreman", null);
    env.snap = await active(env.ctx);
    expect(env.snap.teams.get("foreman")?.manager).toBeUndefined();
    // An owner may.
    await people.setTeamManager(env.ctx, ada, "people", "cara");
    env.snap = await active(env.ctx);
    expect(manages(env.snap, id("cara"), id("ada"))).toBe(true);
    // Clearing it, or removing cara (the handover takes her off ada), moves the owner too: refused,
    // and the removal is refused before cara is suspended.
    expect(await code(people.setTeamManager(env.ctx, admin(), "people", null))).toBe("forbidden");
    expect(await code(people.remove(env.ctx, admin(), "cara"))).toBe("forbidden");
    const [c] = await env.sql`select disabled_at from members where id = ${id("cara")}`;
    expect(c!["disabled_at"]).toBeNull();
    await people.setTeamManager(env.ctx, ada, "people", null);
    env.snap = await active(env.ctx);
    expect(manages(env.snap, id("cara"), id("ada"))).toBe(false);
  });

  test("POST /v1/teams/:team/manager sets, clears and refuses", async () => {
    const app = buildApp(env.ctx);
    const post = async (token: string, team: string, body: unknown) => {
      const res = await app.fetch(new Request(`http://test/v1/teams/${team}/manager`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
      }));
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const ivy = await createSession(env.ctx, id("ivy"), "cli");
    expect((await post(ivy, "foreman", { manager: "@cara" })).json).toMatchObject({ team: "foreman", manager: "cara" });
    expect((await active(env.ctx)).teams.get("foreman")?.manager).toBe("cara");
    expect((await post(ivy, "foreman", { manager: null })).json).toMatchObject({ team: "foreman", manager: null });
    expect((await active(env.ctx)).teams.get("foreman")?.manager).toBeUndefined();
    expect((await post(ivy, "nope", { manager: "cara" })).status).toBe(404);
    expect((await post(ivy, "foreman", { manager: "nobody" })).status).toBe(422);
    // The owner rule holds on the HTTP path.
    const refused = await post(ivy, "people", { manager: "cara" });
    expect(refused.status).toBe(403);
    expect(String(refused.json["title"])).toContain("owner changes need an owner");
    // A claim on an untrusted thread is refused, even an owner's.
    const th = await w.postRoot(env.ctx, ada, "lab", { title: "untrusted input", body: "" });
    const { claim_id } = await w.claim(env.ctx, ada, th.id);
    await env.sql`update threads set trust = 'untrusted' where id = ${th.id}`;
    const token = "org-untrusted-claim-token";
    await env.sql`insert into sessions (id, member_id, kind, claim_id, token_hash, expires_at)
                  values (${newId("ss")}, ${ada.memberId}, 'claim', ${claim_id}, ${sha256(token)}, now() + interval '1 hour')`;
    expect((await post(token, "foreman", { manager: "cara" })).status).toBe(403);
    expect((await active(env.ctx)).teams.get("foreman")?.manager).toBeUndefined();
    await env.sql`update threads set trust = 'trusted' where id = ${th.id}`;
    await reset();
  });
});

describe("manual runs", () => {
  test("a run reaches a non-worker on a dispatch: off channel, only for that agent, and clears when it starts", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "lab", { title: "debate done", body: "" });
    expect(await w.offer(env.ctx, id("claude"))).toBeNull();
    const r = await w.runThread(env.ctx, bob, th.id, { for: "claude" });
    expect(r.mode).toBe("next");
    expect((await threadDetail(env.ctx, bob, th.id)).thread.run?.for.handle).toBe("claude");
    expect(await w.offer(env.ctx, id("codex"))).toBeNull();
    const o = (await w.offer(env.ctx, id("claude")))!;
    expect(o.thread.id).toBe(th.id);
    // An offer that never starts leaves the stage in place.
    await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "host_terminating" });
    expect((await w.getThread(env.sql, th.id)).run_for).toBe(id("claude"));
    const o2 = (await w.offer(env.ctx, id("claude")))!;
    await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o2.claim_id }, th.id);
    expect((await w.getThread(env.sql, th.id)).run_for).toBeNull();
    await w.exitThread(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o2.claim_id }, th.id, { exit: "done" });
    expect((await w.getThread(env.sql, th.id)).state).toBe("settled");
  });

  test("queue order: now, next, the work queue, last; first come first served within each", async () => {
    await reset();
    const normal = await w.postRoot(env.ctx, ada, "dev/implement", { title: "normal", body: "" });
    const last = await w.postRoot(env.ctx, ada, "lab", { title: "last", body: "" });
    const next1 = await w.postRoot(env.ctx, ada, "lab", { title: "next 1", body: "" });
    const next2 = await w.postRoot(env.ctx, ada, "lab", { title: "next 2", body: "" });
    const now = await w.postRoot(env.ctx, ada, "lab", { title: "now", body: "" });
    await w.runThread(env.ctx, bob, last.id, { for: "claude", mode: "last" });
    await w.runThread(env.ctx, bob, next1.id, { for: "claude", mode: "next" });
    await w.runThread(env.ctx, dan, next2.id, { for: "claude", mode: "next" });
    await w.runThread(env.ctx, bob, now.id, { for: "claude", mode: "now" });
    const q = await queue(env.ctx, bob, "claude");
    expect(q.staged.map((t) => t.id)).toEqual([now.id, next1.id, next2.id, last.id]);
    expect(q.staged.every((t) => t.can_manage)).toBe(true);
    expect(q.manager?.handle).toBe("bob");
    const order: string[] = [];
    for (let i = 0; i < 5; i++) order.push((await w.offer(env.ctx, id("claude")))!.thread.id);
    expect(order).toEqual([now.id, next1.id, next2.id, normal.id, last.id]);
  });

  test("now starts at capacity; next and last wait for a free slot", async () => {
    await reset();
    await advert("claude", 1);
    try {
      const busy = await w.postRoot(env.ctx, ada, "dev/implement", { title: "busy", body: "" });
      expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(busy.id);
      const next = await w.postRoot(env.ctx, ada, "lab", { title: "next", body: "" });
      await w.runThread(env.ctx, bob, next.id, { for: "claude", mode: "next" });
      expect(await w.offer(env.ctx, id("claude"))).toBeNull();
      expect((await why(env.ctx, bob, next.id)).run?.blockers.some((b) => b.includes("at capacity"))).toBe(true);
      const now = await w.postRoot(env.ctx, ada, "lab", { title: "now", body: "" });
      await w.runThread(env.ctx, bob, now.id, { for: "claude", mode: "now" });
      expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(now.id);
    } finally {
      await advert("claude", 25);
    }
    // A wrapper that says it is full gets only now runs, whatever the server counts.
    await reset();
    const next = await w.postRoot(env.ctx, ada, "lab", { title: "next", body: "" });
    await w.runThread(env.ctx, bob, next.id, { for: "claude", mode: "next" });
    expect(await w.offer(env.ctx, id("claude"), null, true)).toBeNull();
    expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(next.id);
  });

  test("who may run what, for whom", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "lab", { title: "perm", body: "" });
    expect(await code(w.runThread(env.ctx, cara, th.id, { for: "claude" }))).toBe("not_found"); // cara cannot even see lab
    const impl = await w.postRoot(env.ctx, ada, "dev/implement", { title: "perm", body: "" });
    expect(await code(w.runThread(env.ctx, cara, impl.id, { for: "claude" }))).toBe("forbidden");
    expect(await code(w.runThread(env.ctx, bob, th.id, { for: "codex" }))).toBe("forbidden"); // not bob's report
    expect(await code(w.runThread(env.ctx, bob, th.id, { for: "dan" }))).toBe("not_an_agent");
    expect(await code(w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "soon" }))).toBe("bad_mode");
    expect((await w.runThread(env.ctx, ada, th.id, { for: "codex" })).for).toBe("codex"); // admins run for anyone who can read
    expect((await threadDetail(env.ctx, bob, th.id)).run_targets).toEqual(["claude"]);
    expect((await threadDetail(env.ctx, bob, th.id)).can.unstage).toBe(false); // staged for codex
    await w.unstageRun(env.ctx, ada, th.id);
    expect((await w.getThread(env.sql, th.id)).run_for).toBeNull();
    const plain = await w.postRoot(env.ctx, ada, "general", { title: "no process", body: "" });
    expect(await code(w.runThread(env.ctx, ada, plain.id, { for: "claude" }))).toBe("nothing_to_run");
  });

  test("a run still respects pause and waits while the thread is not ready", async () => {
    await reset();
    await apply({ "channels/lab/channel.yaml": lab("  paused: true\n") });
    const th = await w.postRoot(env.ctx, ada, "lab", { title: "paused", body: "" });
    await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "now" });
    expect(await w.offer(env.ctx, id("claude"))).toBeNull();
    expect((await why(env.ctx, bob, th.id)).run?.blockers).toContain("the channel is paused");
    await apply({ "channels/lab/channel.yaml": lab() });
    await env.sql`update threads set state = 'waiting' where id = ${th.id}`;
    expect(await w.offer(env.ctx, id("claude"))).toBeNull();
    await env.sql`update threads set state = 'ready' where id = ${th.id}`;
    expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(th.id);
  });
});

describe("manual runs", () => {
  test("a claim holder runs a worker only next, on a manual channel, and never past its capacity", async () => {
    await reset();
    await apply({ "channels/shop/channel.yaml": shop("auto") });
    const a = await w.postRoot(env.ctx, ada, "shop", { title: "auto", body: "" });
    expect(await code(w.runThread(env.ctx, cara, a.id, { for: "codex", mode: "now" }))).toBe("forbidden");
    expect(await code(w.runThread(env.ctx, cara, a.id, { for: "codex", mode: "next" }))).toBe("forbidden");
    await w.threadVerb(env.ctx, ada, a.id, "cancel");
    await apply({ "channels/shop/channel.yaml": shop("manual") });
    await advert("codex", 1);
    try {
      const busy = await w.postRoot(env.ctx, ada, "shop", { title: "busy", body: "" });
      const th = await w.postRoot(env.ctx, ada, "shop", { title: "manual", body: "" });
      expect(await code(w.runThread(env.ctx, cara, th.id, { for: "codex", mode: "now" }))).toBe("forbidden");
      expect(await code(w.runThread(env.ctx, cara, th.id, { for: "codex", mode: "last" }))).toBe("forbidden");
      // Busy: an admin's now run fills codex's one slot.
      await w.runThread(env.ctx, ada, busy.id, { for: "codex", mode: "now" });
      expect((await w.offer(env.ctx, id("codex")))!.thread.id).toBe(busy.id);
      expect((await w.runThread(env.ctx, cara, th.id, { for: "codex", mode: "next" })).mode).toBe("next");
      expect(await w.offer(env.ctx, id("codex"))).toBeNull();
      expect(await w.offer(env.ctx, id("codex"), null, true)).toBeNull();
      expect((await why(env.ctx, cara, th.id)).run?.blockers.some((b) => b.includes("at capacity"))).toBe(true);
    } finally {
      await advert("codex", 25);
    }
  });

  test("replacing a stage needs the right to take the current one back", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "lab", { title: "restage", body: "" });
    await w.runThread(env.ctx, ada, th.id, { for: "codex", mode: "next" });
    expect(await code(w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "now" }))).toBe("forbidden");
    expect((await w.getThread(env.sql, th.id)).run_for).toBe(id("codex"));
    // bob may replace a stage of his own, and an admin may replace anyone's.
    await w.unstageRun(env.ctx, ada, th.id);
    await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "next" });
    await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "last" });
    await w.runThread(env.ctx, ada, th.id, { for: "codex", mode: "next" });
    expect((await w.getThread(env.sql, th.id)).run_for).toBe(id("codex"));
  });

  test("a person's claim spends the stage; settle, reopen and cancel never revive it", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "lab", { title: "human", body: "" });
    await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "now" });
    await w.claim(env.ctx, ada, th.id);
    expect((await w.getThread(env.sql, th.id)).run_for).toBeNull();
    await w.exitThread(env.ctx, ada, th.id, { exit: "done" });
    await w.threadVerb(env.ctx, ada, th.id, "reopen");
    expect(await w.offer(env.ctx, id("claude"))).toBeNull();
    const d = await threadDetail(env.ctx, bob, th.id);
    expect(d.thread.run).toBeNull();
    expect(d.can.unstage).toBe(false);
    // A thread that ends while staged drops the stage too.
    await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "next" });
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
    expect((await w.getThread(env.sql, th.id)).run_for).toBeNull();
  });

  test("unstage waits out a live offer", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "lab", { title: "offered", body: "" });
    await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "next" });
    const o = (await w.offer(env.ctx, id("claude")))!;
    expect(o.thread.id).toBe(th.id);
    expect((await threadDetail(env.ctx, bob, th.id)).can.unstage).toBe(false);
    expect(await code(w.unstageRun(env.ctx, bob, th.id))).toBe("state_changed");
  });

  test("why names full max_concurrent slots, as offer sees them", async () => {
    await reset();
    await apply({ "channels/lab/channel.yaml": lab("  max_concurrent: 1\n") });
    try {
      const first = await w.postRoot(env.ctx, ada, "lab", { title: "first", body: "" });
      const second = await w.postRoot(env.ctx, ada, "lab", { title: "second", body: "" });
      await w.runThread(env.ctx, bob, first.id, { for: "claude", mode: "now" });
      await w.runThread(env.ctx, ada, second.id, { for: "codex", mode: "now" });
      expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(first.id);
      expect(await w.offer(env.ctx, id("codex"))).toBeNull();
      const r = await why(env.ctx, ada, second.id);
      expect(r.run?.blockers.some((b) => b.includes("max_concurrent") && b.includes(first.id))).toBe(true);
      // A staged run ignores dispatch and the work grant: why does not blame them.
      expect(r.reasons).toEqual([]);
    } finally {
      await reset();
      await apply({ "channels/lab/channel.yaml": lab() });
    }
  });

  test("why names a provider hold and probing, as offer sees them", async () => {
    await reset();
    await env.sql`delete from provider_holds`;
    const th = await w.postRoot(env.ctx, ada, "lab", { title: "held", body: "" });
    await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "now" });
    await env.sql`insert into provider_holds (host_id, provider, until) values (${id("claude")}, 'claudeAgent', now() + interval '30 minutes')`;
    expect(await w.offer(env.ctx, id("claude"))).toBeNull();
    expect((await why(env.ctx, bob, th.id)).run?.blockers.some((b) => b.includes("usage hold until"))).toBe(true);
    // Lifted but probing: one live claim on the provider holds the next back.
    await env.sql`update provider_holds set until = now() - interval '1 second'`;
    const probe = (await w.offer(env.ctx, id("claude")))!;
    expect(probe.thread.id).toBe(th.id);
    const other = await w.postRoot(env.ctx, ada, "lab", { title: "after probe", body: "" });
    await w.runThread(env.ctx, bob, other.id, { for: "claude", mode: "now" });
    expect(await w.offer(env.ctx, id("claude"))).toBeNull();
    expect((await why(env.ctx, bob, other.id)).run?.blockers.some((b) => b.includes("probing claudeAgent"))).toBe(true);
    await env.sql`delete from provider_holds`;
    expect((await why(env.ctx, bob, other.id)).run?.blockers).toEqual([]);
    expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(other.id);
  });

  test("removing an agent takes its staged runs off; suspending keeps them", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "shop", { title: "for zed", body: "" });
    await w.runThread(env.ctx, ada, th.id, { for: "zed", mode: "next" });
    await people.suspend(env.ctx, ada, "zed", true);
    expect((await w.getThread(env.sql, th.id)).run_for).toBe(id("zed"));
    await people.suspend(env.ctx, ada, "zed", false);
    await people.remove(env.ctx, ada, "zed");
    expect((await w.getThread(env.sql, th.id)).run_for).toBeNull();
  });
});

describe("manual runs", () => {
  test("a kill that fails a staged offer drops the stage; retry never revives it past capacity", async () => {
    await reset();
    await apply({ "channels/lab/channel.yaml": lab("  on_lost: fail\n  max_concurrent: 1\n") });
    try {
      const th = await w.postRoot(env.ctx, ada, "lab", { title: "killed", body: "" });
      await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "now" });
      expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(th.id);
      const k = await kill(env.ctx, ada, { scope: "host", target: "claude", reason: "test" });
      const dead = await w.getThread(env.sql, th.id);
      expect(dead.state).toBe("failed");
      expect([dead.run_for, dead.run_mode, dead.run_by, dead.run_at]).toEqual([null, null, null, null]);
      expect((await threadDetail(env.ctx, ada, th.id)).can.unstage).toBe(false);
      await lift(env.ctx, ada, k.id);
      const fill = await w.postRoot(env.ctx, ada, "lab", { title: "fills the slot", body: "" });
      await w.runThread(env.ctx, bob, fill.id, { for: "claude", mode: "now" });
      expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(fill.id);
      await w.threadVerb(env.ctx, ada, th.id, "retry");
      expect((await w.getThread(env.sql, th.id)).run_for).toBeNull();
      expect(await w.offer(env.ctx, id("claude"))).toBeNull();
    } finally {
      await reset();
      await apply({ "channels/lab/channel.yaml": lab() });
    }
  });

  test("a kill that requeues keeps an unspent stage", async () => {
    await reset();
    await apply({ "channels/lab/channel.yaml": lab("  on_lost: requeue\n") });
    try {
      const th = await w.postRoot(env.ctx, ada, "lab", { title: "requeued", body: "" });
      await w.runThread(env.ctx, bob, th.id, { for: "claude", mode: "now" });
      expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(th.id);
      const k = await kill(env.ctx, ada, { scope: "host", target: "claude", reason: "test" });
      const back = await w.getThread(env.sql, th.id);
      expect(back.state).toBe("ready");
      expect(back.run_for).toBe(id("claude"));
      await lift(env.ctx, ada, k.id);
      expect((await w.offer(env.ctx, id("claude")))!.thread.id).toBe(th.id);
    } finally {
      await reset();
      await apply({ "channels/lab/channel.yaml": lab() });
    }
  });

  test("removing an agent by an ordinary config draft takes its staged runs off too", async () => {
    await reset();
    const shopNow = env.snap.files["channels/shop/channel.yaml"]!;
    await apply({ "people/members/yan.yaml": member("yan", "yan", "agent"), "channels/shop/channel.yaml": shopNow.replace("member:codex", "member:codex, member:yan") });
    const th = await w.postRoot(env.ctx, ada, "shop", { title: "for yan", body: "" });
    await w.runThread(env.ctx, ada, th.id, { for: "yan", mode: "next" });
    expect((await w.getThread(env.sql, th.id)).run_for).toBe(id("yan"));
    await apply({ "people/members/yan.yaml": null, "channels/shop/channel.yaml": shopNow });
    expect((await w.getThread(env.sql, th.id)).run_for).toBeNull();
  });
});

describe("migration 0013", () => {
  test("carries open dispatches whatever the id quoting, and keeps what it cannot resolve", async () => {
    const m = await testEnv();
    try {
      const a = m.actor("ada");
      const post = (title: string) => w.postRoot(m.ctx, a, "dev/implement", { title, body: "" });
      const [bare, single, double, ghost, odd, closed] = [await post("bare"), await post("single"), await post("double"), await post("ghost"), await post("odd"), await post("closed")];
      await w.threadVerb(m.ctx, a, closed.id, "cancel");
      // Back to just before 0013, with each people file's id written a different way.
      await m.sql`drop index threads_run_for`;
      await m.sql`alter table threads drop column run_for, drop column run_mode, drop column run_at, drop column run_by`;
      await m.sql`alter table claims drop column staged`;
      await m.sql`delete from schema_migrations where name = '0013_run_for.sql'`;
      const ids = { ada: m.snap.byHandle.get("ada")!, claude: m.snap.byHandle.get("claude")!, codex: m.snap.byHandle.get("codex")! };
      const files = { ...m.snap.files };
      const setId = (handle: string, line: string) => (files[`people/members/${handle}.yaml`] = files[`people/members/${handle}.yaml`]!.replace(/^id:.*$/m, line));
      setId("ada", `id: ${ids.ada}`);
      setId("claude", `id: '${ids.claude}'`);
      setId("codex", `id: "${ids.codex}"`);
      files["people/members/odd.yaml"] = "id: mb_01notamember0000000000000\nname: Odd\nkind: agent\n";
      await m.sql`update config_revisions r set files = ${m.sql.json(files as never)} from config_active a where r.id = a.revision_id`;
      const to = (th: { id: string }, handle: string) => m.sql`update threads set dispatch_to = ${handle} where id = ${th.id}`;
      await to(bare, "ada");
      await to(single, "claude");
      await to(double, "codex");
      await to(ghost, "ghost");
      await to(odd, "odd");
      await to(closed, "claude");
      await migrate(m.sql);
      const rows = await m.sql<{ id: string; run_for: string | null; run_mode: string | null; dispatch_to: string | null }[]>`
        select id, run_for, run_mode, dispatch_to from threads where id = any(${[bare.id, single.id, double.id, ghost.id, odd.id, closed.id]})`;
      const row = (th: { id: string }) => rows.find((r) => r.id === th.id)!;
      expect(row(bare)).toMatchObject({ run_for: ids.ada, run_mode: "next", dispatch_to: null });
      expect(row(single)).toMatchObject({ run_for: ids.claude, run_mode: "next", dispatch_to: null });
      expect(row(double)).toMatchObject({ run_for: ids.codex, run_mode: "next", dispatch_to: null });
      expect(row(ghost)).toMatchObject({ run_for: null, dispatch_to: null }); // the member is gone
      expect(row(odd)).toMatchObject({ run_for: null, dispatch_to: "odd" }); // unresolved: kept for an admin
      expect(row(closed)).toMatchObject({ run_for: null, dispatch_to: null });
    } finally {
      await m.close();
    }
  });
});
