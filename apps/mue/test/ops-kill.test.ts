// Who may set a kill switch, and what a refused or hidden target says: people, operators and admins stop work; an
// untrusted claim never does; a channel or host the actor cannot see answers as one that does not exist.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { kill, lift } from "../src/server/ops.ts";
import { invite } from "../src/server/people.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const as = (handle: string, extra: Partial<Actor> = {}): Actor => ({ memberId: env.snap.byHandle.get(handle)!, sessionKind: "cli", ...extra });
const outcome = (p: Promise<{ id: string }>) => p.then(async (k) => { await lift(env.ctx, ada, k.id); return "ok"; }, (e: Problem) => `${e.code}: ${e.message}`);
const stop = (actor: Actor, input: Partial<Parameters<typeof kill>[2]> = {}) => outcome(kill(env.ctx, actor, { scope: "installation", mode: "drain", reason: "kill test", ...input }));

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await invite(env.ctx, ada, { handle: "bea", name: "Bea" });
  const d = await createDraft(env.ctx, ada.memberId, {
    "channels/hush/channel.yaml": "schema: 1\nid: ch_hush\ntitle: Hush\naccess:\n  grants:\n    read: [member:ada]\n",
    "people/members/foreman.yaml": "id: mb_killforeman\nname: Foreman\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
  }, "a hidden channel");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
});
afterAll(() => env.close());

test("people, operator agents and admins set a kill switch; plain agents, capped claims and untrusted claims do not", async () => {
  expect(await stop(ada)).toBe("ok");
  expect(await stop(as("bea"))).toBe("ok");
  expect(await stop(as("bea", { sessionKind: "browser" }))).toBe("ok");
  expect(await stop(as("codex"))).toBe("ok"); // operator
  expect(await stop(as("codex", { sessionKind: "claim", claimId: "cl_x", claimChannel: "ch_x" }))).toBe("ok");
  expect(await stop(as("foreman"))).toBe("ok"); // an admin agent's own session
  expect(await stop(as("claude"))).toMatch(/^forbidden: kill switches are set by people, operators and admins/);
  // An admin agent's claim outside a restricted channel acts as a member (ADR 0013).
  expect(await stop(as("foreman", { sessionKind: "claim", claimId: "cl_y", claimChannel: env.snap.byPath.get("general")! }))).toBe("forbidden: admin rights apply only in restricted channels; #general is not restricted");
  expect(await stop(as("foreman", { leadSession: true }))).toMatch(/^forbidden: /);
  // Untrusted: refused whoever the member is, before any target is looked up.
  for (const who of ["codex", "foreman", "claude"]) {
    expect(await stop(as(who, { sessionKind: "claim", claimId: "cl_z", untrusted: true }), { scope: "channel_tree", target: "hush" })).toBe("forbidden: an untrusted claim cannot set a kill switch");
  }
  expect((await env.sql`select count(*)::int n from kill_switches where lifted_at is null`)[0]!["n"]).toBe(0);
});

test("a channel the actor cannot read, or a host handle that is no agent, answers as one that does not exist", async () => {
  const missing = await stop(as("bea"), { scope: "channel_tree", target: "nowhere" });
  expect(missing).toMatch(/^not_found: /);
  expect(await stop(as("bea"), { scope: "channel_tree", target: "hush" })).toBe(missing);
  expect(await stop(as("bea"), { scope: "channel_tree", target: "ch_hush" })).toBe(missing);
  expect(await stop(ada, { scope: "channel_tree", target: "hush" })).toBe("ok");
  expect(await stop(as("bea"), { scope: "channel_tree", target: "general" })).toBe("ok");
  const nobody = await stop(as("bea"), { scope: "host", target: "nobody" });
  expect(nobody).toMatch(/^not_found: /);
  expect(await stop(as("bea"), { scope: "host", target: "ada" })).toBe(nobody);
  expect(await stop(as("bea"), { scope: "host", target: "claude" })).toBe("ok");
});
