import { afterAll, beforeAll, expect, test } from "bun:test";
import { Problem } from "../src/domain/problem.ts";
import { authenticate, createSession, issueTicketAs, redeem } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { why } from "../src/server/ops.ts";
import * as people from "../src/server/people.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
beforeAll(async () => {
  env = await testEnv();
});
afterAll(() => env.close());

test("invite adds a member by draft and a single-use login; suspension acts at once; audit shows both", async () => {
  const ada = env.actor("ada");
  expect(((await people.invite(env.ctx, env.actor("claude"), { handle: "bea", name: "Bea" }).catch((e) => e)) as Problem).code).toBe("forbidden");
  const r = await people.invite(env.ctx, ada, { handle: "bea", name: "Bea" });
  expect((await active(env.ctx)).byHandle.get("bea")).toBe(r.member_id);
  const ticket = new URL(r.url!).searchParams.get("t")!;
  const s = await redeem(env.ctx, ticket, ["login"], "browser", null);
  expect((await authenticate(env.ctx, s.token)).actor.memberId).toBe(r.member_id);
  await people.suspend(env.ctx, ada, "bea", true);
  expect(((await authenticate(env.ctx, s.token).catch((e) => e)) as Problem).status).toBe(401);
  // A suspended agent is offered nothing.
  const hostId = env.snap.byHandle.get("claude")!;
  await env.sql`insert into hosts (member_id, adverts) values (${hostId}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 2, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})`;
  await w.postRoot(env.ctx, ada, "dev/implement", { title: "x", body: "" });
  await people.suspend(env.ctx, ada, "claude", true);
  expect(await w.offer(env.ctx, hostId)).toBeNull();
  await people.suspend(env.ctx, ada, "claude", false);
  expect(await w.offer(env.ctx, hostId)).not.toBeNull();
  const audit = await people.auditMember(env.ctx, ada, "bea");
  expect(audit.changes.map((c) => c.change)).toEqual(["added"]);
  expect(audit.suspensions.length).toBe(1);
  const tok = await createSession(env.ctx, ada.memberId, "cli");
  expect((await people.sessions(env.ctx, ada)).length).toBeGreaterThan(0);
  void tok;
});

test("agent creation records the right kind and provides a single-use member CLI setup", async () => {
  const r = await people.invite(env.ctx, env.actor("ada"), { handle: "helper", name: "Helper", kind: "agent" });
  const snap = await active(env.ctx);
  const member = snap.members.get(r.member_id)!;
  expect(member.kind).toBe("agent");
  expect(member.teams).toEqual(["agents"]);
  expect(member.steward).toBe("ada");
  expect(r.cli!.expires_in).toBe("15 minutes");
  expect(r.cli!.skill_url).toBe(`${env.ctx.publicUrl}/install/SKILL.md`);
  expect(r.url).not.toContain("/login?t=");
  const session = await redeem(env.ctx, r.cli!.ticket, ["cli-login"], "cli", "Helper");
  expect((await authenticate(env.ctx, session.token)).actor.memberId).toBe(r.member_id);
  expect(((await redeem(env.ctx, r.cli!.ticket, ["cli-login"], "cli", null).catch((e) => e)) as Problem).code).toBe("ticket_invalid");
});

test("an agent member is its own wrapper: host tickets are for agents, why names what blocks each", async () => {
  const ada = env.actor("ada");
  expect(((await issueTicketAs(env.ctx, ada, "host", "ada").catch((e) => e)) as Problem).code).toBe("not_an_agent");
  await people.invite(env.ctx, ada, { handle: "laptop", name: "Laptop", kind: "agent" });
  const path = "channels/dev/implement/channel.yaml";
  const d = await createDraft(env.ctx, ada.memberId, { [path]: (await active(env.ctx)).files[path]!.replace("work: [member:claude]", "work: [member:claude, member:laptop]") }, "laptop works implement");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "why", body: "" });
  expect((await why(env.ctx, ada, th.id)).reasons.some((r) => r.startsWith("@laptop has no wrapper"))).toBe(true);
  await people.suspend(env.ctx, ada, "laptop", true);
  expect((await why(env.ctx, ada, th.id)).reasons).toContain("@laptop is suspended");
  await w.threadVerb(env.ctx, ada, th.id, "cancel");
});

test("remove deletes the member's file, drops them from grants, hands over stewardship and ends their claims", async () => {
  const ada = env.actor("ada");
  const spare = await people.invite(env.ctx, ada, { handle: "spare", name: "Spare", kind: "agent" });
  const path = "channels/dev/implement/channel.yaml";
  const before = (await active(env.ctx)).files;
  const d = await createDraft(env.ctx, ada.memberId, {
    [path]: before[path]!.replace(/work: \[member:claude[^\]]*\]/, "work: [member:spare, member:claude]"),
    "people/members/sub.yaml": "id: mb_01testsub0000000000000000\nname: Sub\nkind: agent\nrole: member\nteams: [agents]\nsteward: spare\n",
  }, "spare works implement");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  await env.sql`insert into hosts (member_id, adverts) values (${spare.member_id}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 1, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})`;
  const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "spare's", body: "" });
  const o = (await w.offer(env.ctx, spare.member_id))!;
  expect(o.thread.id).toBe(th.id);
  expect(((await people.remove(env.ctx, env.actor("claude"), "spare").catch((e) => e)) as Problem).code).toBe("forbidden");
  expect(((await people.remove(env.ctx, ada, "ada").catch((e) => e)) as Problem).code).toBe("self");
  await people.remove(env.ctx, ada, "spare");
  const snap = await active(env.ctx);
  expect(snap.byHandle.has("spare")).toBe(false);
  expect(snap.files[path]).toContain("work: [member:claude]");
  expect(snap.members.get(snap.byHandle.get("sub")!)!.steward).toBe("ada");
  expect((await w.getClaim(env.sql, o.claim_id))!.status).toBe("ended");
  expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
  const [m] = await env.sql`select disabled_at from members where id = ${spare.member_id}`;
  expect(m!["disabled_at"]).not.toBeNull();
  await w.threadVerb(env.ctx, ada, th.id, "cancel");
});

test("withoutGrant cuts one principal and leaves the file as written", () => {
  const f = (work: string) => `schema: 1\naccess:\n  grants:\n${work}\n    read: [role:member]\nprocess: { run: { adapter: t3code, workspace: x } }\n`;
  expect(people.withoutGrant(f("    work: [member:a, member:b]"), "member:a")).toBe(f("    work: [member:b]"));
  expect(people.withoutGrant(f("    work: [member:b, member:a]"), "member:a")).toBe(f("    work: [member:b]"));
  expect(people.withoutGrant(f("    work: [member:a]"), "member:a")).toBe(f("    work: []"));
  expect(people.withoutGrant(f("    work:\n      - member:b\n      - member:a"), "member:a")).toBe(f("    work:\n      - member:b"));
  expect(people.withoutGrant(f("    work: [team:a]"), "member:a")).toBe(f("    work: [team:a]"));
  // The last line of a block list leaves an empty list: a bare `work:` is null, which the schema refuses.
  expect(people.withoutGrant(f("    work:\n      - member:a\n      - member:a"), "member:a")).toBe(f("    work: []"));
});

test("suspending an agent puts its claimed thread back to ready through setState: the event carries lineage_id", async () => {
  const ada = env.actor("ada");
  const hostId = env.snap.byHandle.get("claude")!;
  await env.sql`insert into hosts (member_id, adverts) values (${hostId}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 2, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)}) on conflict (id) do nothing`;
  await w.postRoot(env.ctx, ada, "dev/implement", { title: "Held when suspended", body: "" });
  const o = (await w.offer(env.ctx, hostId))!;
  await w.claim(env.ctx, { memberId: hostId, sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
  await people.suspend(env.ctx, ada, "claude", true);
  const th = await w.getThread(env.sql, o.thread.id);
  expect(th).toMatchObject({ state: "ready", claim_id: null, resume: { previous_claim: o.claim_id, outcome: "suspended" } });
  const ev = await env.sql`select lineage_id, from_state, to_state, actor_id, payload from events where thread_id = ${th.id} and kind = 'thread.state' order by id desc limit 1`;
  expect(ev[0]).toMatchObject({ lineage_id: th.lineage_id, from_state: "claimed", to_state: "ready", actor_id: ada.memberId, payload: { reason: "suspended" } });
  await people.suspend(env.ctx, ada, "claude", false);
  await w.threadVerb(env.ctx, ada, th.id, "cancel");
});
