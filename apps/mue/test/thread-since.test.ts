// A thread read `since` an earlier one (`sync`) answers only the messages written or edited meanwhile, and the web merges
// them into the page it holds: the result is the page a full read gives. The Needs me badge reads a count.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { needsMe, needsMeCount, threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { mergeAnswer } from "../src/web/message-window.ts";

let env: TestEnv;
let ada: Actor;
let app: ReturnType<typeof buildApp>;
let token: string;
beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  app = buildApp(env.ctx);
  token = await createSession(env.ctx, ada.memberId, "browser");
});
afterAll(() => env.close());

const get = async (path: string) => {
  const r = await app.fetch(new Request(`http://test${path}`, { headers: { authorization: `Bearer ${token}` } }));
  return { status: r.status, json: await r.json() as any };
};
const post = async (title: string) => (await w.postRoot(env.ctx, ada, "general", { title, body: "root" })).id;
/** Moves the thread's messages out of a since read's overlap, as if they had been written an hour ago. */
const age = (id: string) => env.sql`update messages set created_at = created_at - interval '1 hour', edited_at = edited_at - interval '1 hour' where thread_id = ${id}`;
/** `n` messages, an hour old. */
const fill = (id: string, n: number, prefix: string) => env.sql`
  insert into messages (id, thread_id, author_kind, author_id, kind, body, created_at)
  select ${prefix} || lpad(k::text, 6, '0'), ${id}, 'member', ${ada.memberId}, 'post', 'message ' || k, now() - interval '1 hour' from generate_series(1, ${n}::int) k`;
const view = (d: any) => ({ messages: d.messages, range: d.message_range, older: d.older });
const json = (x: unknown) => JSON.parse(JSON.stringify(x));

describe("threads.get since", () => {
  test("a first read is whole and hands out the marker; a since read answers only what changed, the rest whole", async () => {
    const id = await post("since basics");
    const old = (await w.reply(env.ctx, ada, id, "an old message", false, [])).id;
    await w.reply(env.ctx, ada, id, "untouched", false, []);
    await age(id);
    const held = (await get(`/v1/threads/${id}`)).json;
    expect(held).toMatchObject({ partial: false, message_range: { start: 1, end: 3, total: 3 } });

    const idle = (await get(`/v1/threads/${id}?since=${encodeURIComponent(held.sync)}`)).json;
    expect(idle).toMatchObject({ partial: true, messages: [], message_range: { start: 1, end: 3, total: 3 } });
    expect(mergeAnswer(held, idle)!.messages).toEqual(held.messages);

    await w.editMessage(env.ctx, ada, old, "edited since");
    const added = (await w.reply(env.ctx, ada, id, "new since", false, [])).id;
    await w.claim(env.ctx, ada, id);
    const next = (await get(`/v1/threads/${id}?since=${encodeURIComponent(held.sync)}`)).json;
    expect(next.messages.map((m: any) => [m.id, m.body])).toEqual([[old, "edited since"], [added, "new since"]]);
    expect(next.claim.member.handle).toBe("ada");
    expect(next.thread.state).toBe("claimed");
    expect(view(mergeAnswer(held, next))).toEqual(view((await get(`/v1/threads/${id}`)).json));
  });

  test("a message whose transaction started before the marker and committed after it is not missed", async () => {
    const id = await post("late commit");
    await age(id);
    const held = json(await threadDetail(env.ctx, ada, id));
    await env.sql`insert into messages (id, thread_id, author_kind, author_id, kind, body, created_at) values ('ms_0late', ${id}, 'member', ${ada.memberId}, 'post', 'late', now() - interval '20 seconds')`;
    const next = json(await threadDetail(env.ctx, ada, id, undefined, held.sync));
    expect(next.messages.map((m: any) => m.id)).toEqual(["ms_0late"]);
    // Its ID sorts before the root's: merged in ID order, as a full read lists it.
    expect(view(mergeAnswer(held, next))).toEqual(view(json(await threadDetail(env.ctx, ada, id))));
  });

  test("past one page: the window slides, an edit before it stays out, and more changes than a page read whole", async () => {
    const id = await post("long");
    await age(id);
    await fill(id, 230, "ms_1long");
    const held = json(await threadDetail(env.ctx, ada, id));
    expect(held.messages).toHaveLength(200);
    await w.editMessage(env.ctx, ada, "ms_1long000002", "edited before the window");
    await w.editMessage(env.ctx, ada, "ms_1long000200", "edited inside the window");
    for (let i = 0; i < 5; i++) await env.sql`insert into messages (id, thread_id, author_kind, author_id, kind, body) values (${`ms_1long9${i}`}, ${id}, 'member', ${ada.memberId}, 'post', 'more')`;
    const next = json(await threadDetail(env.ctx, ada, id, undefined, held.sync));
    expect(next.messages).toHaveLength(7);
    const whole = json(await threadDetail(env.ctx, ada, id));
    expect(view(mergeAnswer(held, next))).toEqual(view(whole));
    expect(whole.older).not.toBeNull();

    await env.sql`insert into messages (id, thread_id, author_kind, author_id, kind, body) select 'ms_2long' || lpad(k::text, 6, '0'), ${id}, 'member', ${ada.memberId}, 'post', 'burst' from generate_series(1, 201) k`;
    expect(json(await threadDetail(env.ctx, ada, id, undefined, whole.sync))).toMatchObject({ partial: false, message_range: { total: 437 } });
  });

  test("a configuration change reads whole: names and edit rights on old messages follow it", async () => {
    const id = await post("config");
    const held = await threadDetail(env.ctx, ada, id);
    const path = "channels/general/channel.yaml";
    const d = await createDraft(env.ctx, ada.memberId, { [path]: `${(await active(env.ctx)).files[path]!}\n# touched\n` }, "a new revision");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    expect(await threadDetail(env.ctx, ada, id, undefined, held.sync!)).toMatchObject({ partial: false });
  });

  test("a claim always reads whole", async () => {
    const id = await post("claim");
    const held = await threadDetail(env.ctx, ada, id);
    expect(await threadDetail(env.ctx, { ...ada, claimId: "cl_x" } as Actor, id, undefined, held.sync!)).toMatchObject({ partial: false });
  });

  test("a bad marker is a 422, never a database error; the extremes a marker may hold are read", async () => {
    const id = await post("bad markers");
    const { sync } = await threadDetail(env.ctx, ada, id);
    const facts = sync!.slice(sync!.indexOf("."));
    for (const bad of ["x", "1", "-1.a.b", `999999999999999${facts}`, `99999999999999999999${facts}`, `1e3${facts}`, "2026-12-22T00:00:00Z"]) {
      const r = await get(`/v1/threads/${id}?since=${encodeURIComponent(bad)}`);
      expect([bad, r.status, r.json.code]).toEqual([bad, 422, "bad_since"]);
    }
    expect((await get(`/v1/threads/${id}?since=${encodeURIComponent(sync!)}&before=ms_z`)).json.code).toBe("bad_since");
    expect((await get(`/v1/threads/${id}?since=0${facts}`)).json).toMatchObject({ partial: true, messages: [{ body: "root" }] });
    expect((await get(`/v1/threads/${id}?since=99999999999999${facts}`)).json).toMatchObject({ partial: true, messages: [] });
    expect((await get(`/v1/threads/${id}?before=ms_z`)).json).toMatchObject({ partial: false, sync: null });
  });
});

describe("mergeAnswer", () => {
  const answer = (rows: { id: string; v: number }[], total: number, partial: boolean) => ({
    thread: { id: "th_a" }, messages: rows, partial, sync: "1.x", older: null as string | null,
    message_range: { start: Math.max(1, total - 199), end: total, total },
  });

  test("random writes and edits, read since at random moments, always give the page a full read gives", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let run = 0; run < 40; run++) {
      const db: { id: string; v: number; at: number }[] = [];
      let clock = 0;
      const whole = () => {
        const rows = [...db].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(-200).map(({ id, v }) => ({ id, v }));
        return { ...answer(rows, db.length, false), older: db.length > 200 ? rows[0]!.id : null };
      };
      const write = () => db.push({ id: `ms_${String(db.length).padStart(5, "0")}`, v: 0, at: ++clock });
      for (let i = rnd(230) + 1; i > 0; i--) write();
      let held = whole(), at = clock;
      for (let step = 0; step < 60; step++) {
        for (let i = rnd(6); i > 0; i--) {
          if (rnd(3)) write();
          else { const m = db[rnd(db.length)]!; m.v++; m.at = ++clock; }
        }
        if (rnd(2)) continue; // a refetch that was skipped or failed: the next one reads from the same marker
        const from = at - rnd(4);
        const next = answer(db.filter((m) => m.at > from).map(({ id, v }) => ({ id, v })), db.length, true);
        held = mergeAnswer(held, next)!;
        at = clock;
        expect(held).toEqual(whole());
      }
    }
  });

  test("rows that do not add up to the server's count are refused, so the page reads the thread whole", () => {
    const held = answer([{ id: "ms_1", v: 0 }], 1, false);
    expect(mergeAnswer(held, answer([{ id: "ms_3", v: 0 }], 3, true))).toBeNull();
    expect(mergeAnswer(held, answer([{ id: "ms_2", v: 0 }], 2, true))).toMatchObject({ partial: false, messages: [{ id: "ms_1" }, { id: "ms_2" }] });
  });
});

describe("needs-me count", () => {
  const listed = async (a: Actor) => {
    const n = await needsMe(env.ctx, a);
    return n.decide.length + n.review.length + n.send.length + n.email_follow_ups.length + n.email_reopened.length + n.rolodex.length;
  };
  test("is the badge's number: decide, review and email, as the list has them, without FYI or another's asks", async () => {
    const id = await post("asks");
    const claude = env.actor("claude");
    const ask = (n: number, to: string, pattern: string, blocking: boolean) => env.sql`
      insert into questions (id, thread_id, to_kind, to_id, body, pattern, blocking) values (${`q_cnt${n}`}, ${id}, 'member', ${to}, 'q', ${pattern}, ${blocking})`;
    const before = [await needsMeCount(env.ctx, ada), await needsMeCount(env.ctx, claude)];
    await ask(1, ada.memberId, "question", true);
    await ask(2, ada.memberId, "review", true);
    await ask(3, ada.memberId, "fyi", false);
    await ask(4, claude.memberId, "question", true);
    expect((await needsMeCount(env.ctx, ada)).count).toBe(before[0]!.count + 2);
    expect((await needsMeCount(env.ctx, claude)).count).toBe(before[1]!.count + 1);
    for (const a of [ada, claude]) expect((await needsMeCount(env.ctx, a)).count).toBe(await listed(a));
    expect((await get("/v1/needs-me?count=1")).json).toEqual({ count: before[0]!.count + 2 });
    expect((await get("/v1/needs-me")).json.decide).toBeDefined();
  });
});
