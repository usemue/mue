// Roles and teams from People: each change is one applied draft on people/ (and channel grants).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { isAdmin, type Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession, issueTicketAs } from "../src/server/auth.ts";
import { active, createDraft, mayApply, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import * as people from "../src/server/people.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const snap = () => active(env.ctx);
const as = async (handle: string): Promise<Actor> => ({ memberId: (await snap()).byHandle.get(handle)!, sessionKind: "cli" });
const member = (key: string, handle: string, role = "member", teams = "[people]") =>
  `id: mb_01rt${key.padEnd(22, "0")}\nname: ${handle}\nkind: human\nrole: ${role}\nteams: ${teams}\n`;

async function code(p: Promise<unknown>): Promise<string> {
  const e = await p.then(() => null, (x) => x);
  if (!(e instanceof Problem)) throw new Error(`expected a problem, got ${e}`);
  return e.code;
}

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/bob.yaml": member("bob", "bob", "admin"),
    "people/members/cara.yaml": member("cara", "cara"),
    "people/members/dan.yaml": member("dan", "dan", "member", "[]"),
  }, "test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
});
afterAll(() => env.close());

test("admins change roles; owner changes need an owner; a member cannot; the last owner stays", async () => {
  const bob = await as("bob"), cara = await as("cara");
  expect(await code(people.setRole(env.ctx, cara, "dan", "admin"))).toBe("forbidden");
  await people.setRole(env.ctx, bob, "cara", "admin");
  expect(isAdmin(await snap(), cara.memberId)).toBe(true);
  expect((await snap()).files["people/members/cara.yaml"]).toBe(member("cara", "cara", "admin"));
  await people.setRole(env.ctx, cara, "cara", "member");
  expect(isAdmin(await snap(), cara.memberId)).toBe(false);
  // Promoting to owner, or demoting an owner, is an owner change.
  expect(await code(people.setRole(env.ctx, bob, "cara", "owner"))).toBe("forbidden");
  expect(await code(people.setRole(env.ctx, bob, "ada", "admin"))).toBe("forbidden");
  expect(await code(people.setRole(env.ctx, ada, "ada", "admin"))).toBe("last_owner");
  expect(await code(people.setRole(env.ctx, bob, "cara", "boss" as "admin"))).toBe("bad_role");
  // A claim never changes roles.
  expect(await code(people.setRole(env.ctx, { ...bob, sessionKind: "claim" }, "dan", "admin"))).toBe("forbidden");
  await people.setRole(env.ctx, ada, "bob", "owner");
  await people.setRole(env.ctx, ada, "ada", "admin");
  expect((await snap()).members.get(ada.memberId)?.role).toBe("admin");
  await people.setRole(env.ctx, bob, "ada", "owner");
  await people.setRole(env.ctx, ada, "bob", "admin");
});

test("a member is issued only its own CLI login, and an admin nothing for an owner; only an owner changes the remotes", async () => {
  const bob = await as("bob"), cara = await as("cara");
  for (const [purpose, handle] of [["login", "dan"], ["login", "cara"], ["cli-login", "dan"], ["host", "claude"]] as const) {
    expect([purpose, handle, await code(issueTicketAs(env.ctx, cara, purpose, handle))]).toEqual([purpose, handle, "forbidden"]);
    expect((await issueTicketAs(env.ctx, bob, purpose, handle)).ticket).toBeString();
  }
  expect((await issueTicketAs(env.ctx, cara, "cli-login", "cara")).ticket).toBeString();
  for (const purpose of ["login", "cli-login"] as const) expect(await code(issueTicketAs(env.ctx, bob, purpose, "ada"))).toBe("forbidden");
  // A remote sends the repositories' history off the server.
  const s = await snap();
  const may = (who: Actor) => mayApply(s, s, who, { "repos.yaml": "remotes: []\n" }).ok;
  expect([may(cara), may(bob), may(ada)]).toEqual([false, false, true]);
});

test("admins create, rename and fill a team; members are added and taken out of their files", async () => {
  const bob = await as("bob");
  expect(await code(people.createTeam(env.ctx, await as("cara"), "ops"))).toBe("forbidden");
  expect(await code(people.createTeam(env.ctx, bob, "Ops!"))).toBe("bad_team");
  expect(await code(people.createTeam(env.ctx, bob, "people"))).toBe("team_taken");
  await people.createTeam(env.ctx, bob, "ops", "Operations");
  expect((await snap()).teams.get("ops")).toEqual({ title: "Operations" });
  await people.renameTeam(env.ctx, bob, "ops", "Ops crew");
  expect((await snap()).teams.get("ops")?.title).toBe("Ops crew");
  await people.setTeamMembers(env.ctx, bob, "ops", { add: ["cara", "@dan"] });
  let s = await snap();
  expect(s.members.get(s.byHandle.get("cara")!)?.teams).toEqual(["people", "ops"]);
  expect(s.files["people/members/dan.yaml"]).toContain("teams: [ops]");
  await people.setTeamMembers(env.ctx, bob, "ops", { remove: ["cara"], add: ["bob"] });
  s = await snap();
  expect(s.files["people/members/cara.yaml"]).toBe(member("cara", "cara"));
  expect(s.members.get(s.byHandle.get("bob")!)?.teams).toEqual(["people", "ops"]);
  expect(await code(people.setTeamMembers(env.ctx, bob, "ops", { add: ["nobody"] }))).toBe("unknown_member");
  expect(await code(people.setTeamMembers(env.ctx, bob, "nope", { add: ["cara"] }))).toBe("not_found");
  // Nothing to do is no revision.
  const rev = s.rev;
  expect((await people.setTeamMembers(env.ctx, bob, "ops", { add: ["bob"], remove: ["cara"] })).rev).toBe(rev);
});

test("deleting a team takes it out of member files and channel grants; refused while secrets name it", async () => {
  const bob = await as("bob");
  const d = await createDraft(env.ctx, ada.memberId, {
    "channels/ops/channel.yaml": "schema: 1\nid: ch_01rtops00000000000000000000\ntitle: Ops\naccess:\n  grants:\n    read: [team:ops, member:cara]\n    post:\n      - team:ops\n",
    "secrets.yaml": "deploy-key:\n  grants:\n    reveal: [team:ops]\n",
  }, "test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  expect(await code(people.deleteTeam(env.ctx, bob, "ops"))).toBe("team_in_use");
  const d2 = await createDraft(env.ctx, ada.memberId, { "secrets.yaml": "deploy-key:\n  grants:\n    reveal: [team:ops-two]\n" }, "test");
  await mergeDraft(env.ctx, ada, d2.id, d2.version, d2.diff_hash);
  await people.deleteTeam(env.ctx, bob, "ops");
  const s = await snap();
  expect(s.teams.has("ops")).toBe(false);
  expect(s.members.get(s.byHandle.get("bob")!)?.teams).toEqual(["people"]);
  expect(s.files["people/members/dan.yaml"]).toContain("teams: []");
  expect(s.files["channels/ops/channel.yaml"]).toBe("schema: 1\nid: ch_01rtops00000000000000000000\ntitle: Ops\naccess:\n  grants:\n    read: [member:cara]\n    post: []\n");
});

test("the HTTP routes create, rename, fill, delete teams and change roles", async () => {
  const app = buildApp(env.ctx);
  const token = await createSession(env.ctx, (await snap()).byHandle.get("bob")!, "cli");
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.fetch(new Request(`http://test${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  expect((await call("POST", "/v1/teams", { name: "qa", title: "QA" })).json).toMatchObject({ team: "qa" });
  expect((await call("POST", "/v1/teams/qa", { title: "Quality" })).status).toBe(200);
  expect((await call("POST", "/v1/teams/qa/members", { add: ["cara"] })).status).toBe(200);
  expect((await call("POST", "/v1/people/cara/role", { role: "admin" })).json).toMatchObject({ handle: "cara", role: "admin" });
  let s = await snap();
  expect(s.teams.get("qa")?.title).toBe("Quality");
  expect(s.members.get(s.byHandle.get("cara")!)).toMatchObject({ role: "admin", teams: ["people", "qa"] });
  expect((await call("DELETE", "/v1/teams/qa")).status).toBe(200);
  s = await snap();
  expect(s.teams.has("qa")).toBe(false);
  expect((await call("POST", "/v1/people/ada/role", { role: "member" })).status).toBe(403);
});
