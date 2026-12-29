import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, closeDraft, createDraft, getDraft, mergeDraft, proposeDraft, updateDraft } from "../src/server/config.ts";
import { needsMe } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let claude: Actor;
const IMPL = "channels/dev/implement/channel.yaml";

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  claude = env.actor("claude");
});
afterAll(() => env.close());

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof Problem) return e.code;
    throw e;
  }
}

describe("configuration drafts", () => {
  test("an admin merges; threads keep their pin; new roots take the new revision", async () => {
    const before = await w.postRoot(env.ctx, ada, "dev/implement", { title: "pinned", body: "" });
    const snap = await active(env.ctx);
    const text = snap.files[IMPL]!.replace("    give_up:\n", `    wait_ci:
      kind: wait
      until: { resume: true, duration: 1h }
      timeout_exit: give_up_ci
    give_up_ci:
      kind: fail
      reason: { required: false }
    give_up:
`);
    const d = await createDraft(env.ctx, ada.memberId, { [IMPL]: text }, "Add CI waits");
    expect(await code(mergeDraft(env.ctx, ada, d.id, d.version, "wrong"))).toBe("draft_changed");
    const { rev } = await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    expect((await active(env.ctx)).rev).toBe(rev);
    expect((await w.getThread(env.sql, before.id)).config_rev).toBe(snap.rev);
    const after = await w.postRoot(env.ctx, ada, "dev/implement", { title: "new pin", body: "" });
    expect(after.config_rev).toBe(rev);
    // The old pin does not know the new exit.
    expect(await code(w.exitThread(env.ctx, ada, before.id, { exit: "wait_ci" }))).toBe("unknown_exit");

    // Explicit resume wakes the waiting thread; the response says so.
    await w.exitThread(env.ctx, ada, after.id, { exit: "wait_ci", summary: "waiting for CI" });
    expect((await w.getThread(env.sql, after.id)).state).toBe("waiting");
    const r = await w.reply(env.ctx, ada, after.id, "CI green", true);
    expect(r).toMatchObject({ resumed: true, state: "ready" });
    const r2 = await w.reply(env.ctx, ada, after.id, "again", true);
    expect(r2.resumed).toBe(false);

    // A timed wait takes its timeout exit at the deadline.
    await w.exitThread(env.ctx, ada, after.id, { exit: "wait_ci" });
    await env.sql`update questions set deadline = now() - interval '1 second' where thread_id = ${after.id} and answered_at is null`;
    await w.sweep(env.ctx);
    const t = await w.getThread(env.sql, after.id);
    expect(t.state).toBe("failed");
    expect(t.exit).toBe("give_up_ci");
    await w.threadVerb(env.ctx, ada, before.id, "cancel");
  });

  test("a member proposes; the approval appears in an admin's Needs me; conflicts are refused", async () => {
    const snap = await active(env.ctx);
    const path = "channels/general/channel.yaml";
    const d = await createDraft(env.ctx, claude.memberId, { [path]: snap.files[path]!.replace("title: General", "title: Lounge") }, "Rename general");
    expect(await code(mergeDraft(env.ctx, claude, d.id, d.version, d.diff_hash))).toBe("forbidden");
    const { question_id } = await proposeDraft(env.ctx, claude.memberId, d.id);
    const inbox = await needsMe(env.ctx, ada);
    expect(inbox.review.map((q) => q.id)).toContain(question_id);

    // Someone else changes the same file first: the proposal no longer merges cleanly.
    const other = await createDraft(env.ctx, ada.memberId, { [path]: snap.files[path]!.replace("title: General", "title: Hall") }, "");
    await mergeDraft(env.ctx, ada, other.id, other.version, other.diff_hash);
    expect(await code(mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash))).toBe("draft_conflict");
  });

  test("invalid changes are refused at draft time with every problem listed", async () => {
    const snap = await active(env.ctx);
    const p = await createDraft(env.ctx, ada.memberId, { [IMPL]: snap.files[IMPL]!.replace("member:claude", "member:ghost") }, "").catch((e) => e);
    expect(p).toBeInstanceOf(Problem);
    expect((p as Problem).extra.invalid?.[0]?.message).toContain("ghost");
  });

  test("removing a channel with unfinished work is refused", async () => {
    await w.postRoot(env.ctx, ada, "general", { title: "keep me", body: "" });
    const d = await createDraft(env.ctx, ada.memberId, { "channels/general/channel.yaml": null }, "remove general");
    expect(await code(mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash))).toBe("channel_has_work");
  });

  test("a draft is discarded by its author or an admin; its pending approval closes with it", async () => {
    const snap = await active(env.ctx);
    const path = "channels/general/channel.yaml";
    const edit = (t: string) => ({ [path]: snap.files[path]!.replace(/title: .*/, `title: ${t}`) });

    // The author discards their own draft; it leaves the list and can no longer merge or change.
    const mine = await createDraft(env.ctx, claude.memberId, edit("Mine"), "mine");
    expect(await closeDraft(env.ctx, claude, mine.id)).toEqual({ status: "closed" });
    expect((await getDraft(env.ctx, mine.id)).status).toBe("closed");
    expect(await code(closeDraft(env.ctx, claude, mine.id))).toBe("draft_closed");
    expect(await code(mergeDraft(env.ctx, ada, mine.id, mine.version, mine.diff_hash))).toBe("draft_closed");
    expect(await code(updateDraft(env.ctx, claude.memberId, mine.id, mine.version, edit("Again")))).toBe("draft_changed");

    // A member who is neither author nor admin cannot discard someone else's draft.
    const adas = await createDraft(env.ctx, ada.memberId, edit("Ada's"), "ada's");
    expect(await code(closeDraft(env.ctx, claude, adas.id))).toBe("forbidden");
    expect((await getDraft(env.ctx, adas.id)).status).toBe("open");

    // An admin discards a member's proposed draft; the approval leaves Needs me.
    const proposed = await createDraft(env.ctx, claude.memberId, edit("Proposed"), "proposed");
    const { question_id } = await proposeDraft(env.ctx, claude.memberId, proposed.id);
    expect((await needsMe(env.ctx, ada)).review.map((q) => q.id)).toContain(question_id);
    await closeDraft(env.ctx, ada, proposed.id);
    expect((await needsMe(env.ctx, ada)).review.map((q) => q.id)).not.toContain(question_id);
    const [q] = await env.sql<{ answer: string }[]>`select answer from questions where id = ${question_id}`;
    expect(q!.answer).toBe("closed");
    // The close is an event, and so is the approval it closed, so other sessions refresh.
    const evs = await env.sql<{ kind: string; payload: Record<string, string> }[]>`
      select kind, payload from events where payload->>'draft_id' = ${proposed.id} order by id`;
    expect(evs.map((e) => e.kind)).toEqual(["approval.requested", "config.draft_closed", "approval.closed"]);
    expect(evs[2]!.payload["question_id"]).toBe(question_id);

    // A closed draft cannot be proposed again: no new approval, no event.
    const count = async () => (await env.sql<{ n: string }[]>`
      select (select count(*) from questions where action->>'draft_id' = ${proposed.id})
           + (select count(*) from events where payload->>'draft_id' = ${proposed.id}) n`)[0]!.n;
    const before = await count();
    expect(await code(proposeDraft(env.ctx, claude.memberId, proposed.id))).toBe("draft_closed");
    expect(await count()).toBe(before);

    // An applied draft is not reopened by closing it.
    const applied = await createDraft(env.ctx, ada.memberId, edit("Applied"), "applied");
    await mergeDraft(env.ctx, ada, applied.id, applied.version, applied.diff_hash);
    expect(await code(closeDraft(env.ctx, ada, applied.id))).toBe("draft_closed");
    expect(await code(proposeDraft(env.ctx, ada.memberId, applied.id))).toBe("draft_closed");
    expect((await getDraft(env.ctx, applied.id)).status).toBe("applied");
  });

  test("a demoted admin no longer discards someone else's draft, even mid-demotion", async () => {
    const member = "people/members/claude.yaml";
    const role = async (r: string) => {
      const files = (await active(env.ctx)).files;
      return { [member]: files[member]!.replace(/role: \w+/, `role: ${r}`) };
    };
    const up = await createDraft(env.ctx, ada.memberId, await role("admin"), "promote");
    const { rev: promoted } = await mergeDraft(env.ctx, ada, up.id, up.version, up.diff_hash);
    const general = (await active(env.ctx)).files["channels/general/channel.yaml"]!;
    const target = await createDraft(env.ctx, ada.memberId, { "channels/general/channel.yaml": general.replace(/title: .*/, "title: Target") }, "target");
    const down = await createDraft(env.ctx, ada.memberId, await role("member"), "demote");
    const { rev: demoted } = await mergeDraft(env.ctx, ada, down.id, down.version, down.diff_hash);

    // Sequential: after the demotion, the former admin is refused.
    expect(await code(closeDraft(env.ctx, claude, target.id))).toBe("forbidden");

    // Concurrent: the demotion holds config_active while the close starts; the close waits and is refused.
    await env.sql`update config_active set revision_id = ${promoted}`;
    let closing!: Promise<string>;
    await env.sql.begin(async (t) => {
      await t`select revision_id from config_active for update`;
      closing = code(closeDraft(env.ctx, claude, target.id));
      await Bun.sleep(200);
      await t`update config_active set revision_id = ${demoted}`;
    });
    expect(await closing).toBe("forbidden");
    expect((await getDraft(env.ctx, target.id)).status).toBe("open");
  });
});
