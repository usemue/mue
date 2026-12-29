// The last enabled owner: removing or demoting an owner is checked in the merge's transaction (configuration
// held exclusively, enabled owner rows locked); a suspension checks in its own transaction against the configuration
// read under the shared guard, with the same rows locked. Whichever commits second sees the first, so concurrent
// removals, demotions and suspensions never leave no enabled owner.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as people from "../src/server/people.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const member = (key: string, handle: string, role: string) =>
  `id: mb_01lo${key.padEnd(22, "0")}\nname: ${handle}\nkind: human\nrole: ${role}\nteams: [people]\n`;
const as = async (handle: string): Promise<Actor> => ({ memberId: (await active(env.ctx)).byHandle.get(handle)!, sessionKind: "cli" });
const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof Problem ? e.code : String(e)));
const revisions = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from config_revisions`)[0]!.n;
const enabledOwners = async () => {
  const owners = [...(await active(env.ctx)).members.values()].filter((m) => m.role === "owner").map((m) => m.id);
  return (await env.sql<{ n: number }[]>`select count(*)::int n from members where id = any(${owners}) and disabled_at is null`)[0]!.n;
};
const disabled = async (a: Actor) => (await env.sql<{ d: Date | null }[]>`select disabled_at d from members where id = ${a.memberId}`)[0]!.d !== null;

async function until(cond: () => Promise<boolean>) {
  for (let i = 0; i < 1000; i++) {
    if (await cond()) return;
    await Bun.sleep(5);
  }
  throw new Error("timed out");
}

/**
 * Hold config_drafts exclusively in a side connection, start `first` (it stops at its draft, past its early check),
 * run `second` to the end, then release: `first` meets what `second` committed.
 */
async function interleave(first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<[string, string]> {
  let release!: () => void;
  let locked!: () => void;
  const held = new Promise<void>((r) => (locked = r));
  const side = env.sql.begin(async (t) => {
    await t`lock table config_drafts in access exclusive mode`;
    locked();
    await new Promise<void>((r) => (release = r));
  });
  await held;
  const waiting = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock' and query ilike '%config_drafts%'`)[0]!.n;
  const a = outcome(first());
  await until(async () => (await waiting()) > 0);
  const b = await outcome(second());
  release();
  await side;
  return [await a, b];
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/oli.yaml": member("oli", "oli", "owner"),
    "people/members/ora.yaml": member("ora", "ora", "owner"),
  }, "owners");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
});
afterAll(() => env.close());

test("sequential: an owner whose removal would leave no enabled owner is refused, and nothing changes", async () => {
  const oli = await as("oli"), ora = await as("ora");
  await people.suspend(env.ctx, ada, "ora", true);
  await people.suspend(env.ctx, oli, "ada", true);
  // Only Oli is enabled; Ada (configured owner, suspended) tries to remove him.
  const before = await revisions();
  expect(await outcome(people.remove(env.ctx, ada, "oli"))).toBe("last_owner");
  expect(await outcome(people.setRole(env.ctx, ada, "oli", "admin"))).toBe("last_owner");
  expect(await revisions()).toBe(before);
  const snap = await active(env.ctx);
  expect([snap.byHandle.has("oli"), snap.members.get(oli.memberId)?.role, await disabled(oli)]).toEqual([true, "owner", false]);
  await people.suspend(env.ctx, oli, "ada", false);
  await people.suspend(env.ctx, oli, "ora", false);
  expect(await disabled(ora)).toBe(false);
});

test("concurrent: removing an owner while the remover is suspended leaves an enabled owner", async () => {
  const oli = await as("oli");
  await people.suspend(env.ctx, ada, "ora", true);
  // Ada and Oli are the enabled owners. Ada removes Oli while Oli suspends Ada.
  const [removed, suspended] = await interleave(() => people.remove(env.ctx, ada, "oli"), () => people.suspend(env.ctx, oli, "ada", true));
  expect([removed, suspended].sort()).toEqual(["last_owner", "ok"]);
  expect(await enabledOwners()).toBeGreaterThanOrEqual(1);
  // The suspension won: Oli is still configured and enabled, no removal applied.
  expect((await active(env.ctx)).byHandle.has("oli")).toBe(true);
  expect(await disabled(oli)).toBe(false);
  expect((await env.sql`select 1 from config_drafts where title = 'Remove @oli' and status = 'applied'`).length).toBe(0);
  await people.suspend(env.ctx, oli, "ada", false);
});

test("concurrent: demoting an owner while the demoter is suspended leaves an enabled owner", async () => {
  const oli = await as("oli");
  // Ada and Oli are the enabled owners (Ora still suspended). Ada demotes Oli while Oli suspends Ada.
  const [demoted, suspended] = await interleave(() => people.setRole(env.ctx, ada, "oli", "admin"), () => people.suspend(env.ctx, oli, "ada", true));
  expect([demoted, suspended].sort()).toEqual(["last_owner", "ok"]);
  expect(await enabledOwners()).toBeGreaterThanOrEqual(1);
  expect((await active(env.ctx)).members.get(oli.memberId)?.role).toBe("owner");
});

test("concurrent: a suspension whose actor was demoted after its early check is refused, and an owner stays enabled", async () => {
  const oli = await as("oli");
  await people.suspend(env.ctx, oli, "ada", false);
  // Ada and Oli are the enabled owners (Ora still suspended). Ada suspends Oli; her early check passes, then Oli's
  // demotion of Ada commits before her suspension's transaction begins.
  let demoted = "";
  const sql = env.ctx.sql;
  const gated = new Proxy(sql, {
    get(target, p) {
      if (p !== "begin") return (target as never)[p];
      return async (...args: unknown[]) => {
        if (!demoted) demoted = await outcome(people.setRole(env.ctx, oli, "ada", "admin"));
        return (target.begin as (...a: unknown[]) => unknown)(...args);
      };
    },
  });
  const suspended = await outcome(people.suspend({ ...env.ctx, sql: gated }, ada, "oli", true));
  expect([demoted, suspended]).toEqual(["ok", "forbidden"]);
  expect(await disabled(oli)).toBe(false);
  expect(await enabledOwners()).toBeGreaterThanOrEqual(1);
});
