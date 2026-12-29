// The outbound watcher: when Mue rings Alice during a walk, and when it does not.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sign, SIGNATURE_HEADER } from "../src/auth.ts";
import { HubServer } from "../src/hub.ts";
import { subscribe } from "../src/main.ts";
import { Mue } from "../src/mue.ts";
import { news } from "../src/news.ts";
import { EVENT_GRACE_MS } from "../src/watcher.ts";
import { aliceOnTheLine, MEMBER, MIN, MORNING, type Mueish, type Rig, rig, startMue, WEBHOOK_SECRET } from "./harness.ts";

let mue: Mueish;
let lead: string;

beforeAll(async () => {
  mue = await startMue();
  lead = await mue.project("trail");
});
afterAll(() => mue.stop());

/** A relay whose cursor starts now, with a walk of `hours` set by phone. */
async function walking(hours = 5, at = MORNING, fetcher?: typeof fetch, over: Record<string, string> = {}): Promise<Rig> {
  const r = rig(mue, over, fetcher ? { fetcher } : {});
  r.clock.t = at;
  await r.watcher.prime();
  const s = await aliceOnTheLine(r);
  expect((await r.tool("walk", { mue_session: s, hours }))["ok"]).toBe(true);
  return r;
}

async function at(r: Rig, ms: number) {
  r.clock.t = ms;
  await r.watcher.tick();
}

async function event(r: Rig, type: string, data: Record<string, unknown>) {
  const body = JSON.stringify({ type, data });
  const res = await r.relay.fetch(new Request("http://relay/calls/events", { method: "POST", headers: { [SIGNATURE_HEADER]: sign(body, WEBHOOK_SECRET, Math.floor(r.clock.t / 1000)) }, body }));
  expect(res.status).toBe(200);
}

/** The agent asks for the news in outbound call `n` (after Alice said now is a good time, or not). */
const answer = (r: Rig, n: number) => r.tool("briefing", { mue_session: r.provider.calls[n]!.vars["secret__mue_session"] });

/** Call `n` ends; its post-call webhook carries a transcript in which Alice spoke, or only the agent did. */
const hangUp = (r: Rig, n: number, o: { aliceSpoke?: boolean; voicemail?: boolean } = {}) =>
  event(r, "post_call_transcription", {
    conversation_id: r.provider.calls[n]!.conversationId,
    transcript: [
      { role: "agent", message: r.provider.calls[n]!.vars["greeting"], tool_calls: null },
      ...(o.aliceSpoke ?? true ? [{ role: "user", message: o.voicemail ? "You've reached Alice. Leave a message after the tone." : "Yes, go ahead.", tool_calls: null }] : []),
      ...(o.voicemail ? [{ role: "agent", message: null, tool_calls: [{ tool_name: "voicemail_detection", params_as_json: "{\"reason\":\"greeting\"}" }] }] : []),
    ],
  });

describe("batching", () => {
  test("five lead posts within ten minutes make one call, to Alice's number only, ten minutes after the first", async () => {
    const r = await walking();
    const t0 = r.clock.t;
    for (const m of [0, 2, 4, 6, 8]) {
      await mue.leadPosts(lead, `Update at minute ${m}.`);
      await at(r, t0 + m * MIN);
    }
    await at(r, t0 + 9 * MIN);
    expect(r.provider.calls).toHaveLength(0);
    await at(r, t0 + 10 * MIN);
    await at(r, t0 + 11 * MIN);
    expect(r.provider.calls).toHaveLength(1);
    expect(r.provider.calls[0]!.to).toBe(MEMBER);
    expect(r.provider.calls[0]!.vars).toMatchObject({ call_direction: "outbound", caller_known: "yes", greeting: "Hi, it's Mue. I have 5 things for you. Is now a good time?" });
    // The call's session is trusted from the start: no PIN on a call Mue placed itself.
    const page = await answer(r, 0);
    expect(page["items"]).toHaveLength(3);
    // A tool request alone doesn't make the call answered: only Alice speaking in it does.
    expect(r.relay.store.state.watcher.ringing).not.toBeNull();
    await hangUp(r, 0);
    expect(r.relay.store.state.watcher).toMatchObject({ ringing: null, lastCallAt: t0 + 10 * MIN, missed: 0 });
  });

  test("after a call, news waits for the 30-minute gap before the next one", async () => {
    const r = await walking();
    const t0 = r.clock.t;
    await mue.leadPosts(lead, "First.");
    await at(r, t0);
    await at(r, t0 + 10 * MIN);
    expect(r.provider.calls).toHaveLength(1);
    const p = await answer(r, 0);
    await r.tool("briefing", { mue_session: r.provider.calls[0]!.vars["secret__mue_session"], heard: p["heard_token"] });
    await hangUp(r, 0);
    await mue.leadPosts(lead, "Second.");
    await at(r, t0 + 12 * MIN);
    await at(r, t0 + 25 * MIN);
    await at(r, t0 + 39 * MIN);
    expect(r.provider.calls).toHaveLength(1);
    await at(r, t0 + 40 * MIN);
    expect(r.provider.calls).toHaveLength(2);
  });

  test("an FYI alone rings nobody; a decision does", async () => {
    const r = await walking();
    const t0 = r.clock.t;
    const id = `qn_${crypto.randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await mue.env.sql`insert into questions (id, blocking, to_kind, to_id, body, pattern) values (${id}, false, 'member', ${mue.ada.memberId}, 'For your information.', 'fyi')`;
    await at(r, t0);
    await at(r, t0 + 20 * MIN);
    expect(r.provider.calls).toHaveLength(0);
    const ask = await mue.ask("Approve the trail map?");
    await at(r, t0 + 21 * MIN);
    await at(r, t0 + 31 * MIN);
    expect(r.provider.calls).toHaveLength(1);
    await mue.env.sql`update questions set answered_at = now() where id in (${id}, ${ask})`;
  });
});

describe("windows and quiet hours", () => {
  test("no walk window, no call; a window that ended, no call", async () => {
    const r = rig(mue);
    await r.watcher.prime();
    const t0 = r.clock.t;
    await mue.leadPosts(lead, "Nobody is walking.");
    await at(r, t0);
    await at(r, t0 + 60 * MIN);
    expect(r.provider.calls).toHaveLength(0);

    const w = await walking(1);
    await at(w, w.clock.t + 61 * MIN);
    await mue.leadPosts(lead, "After the walk.");
    await at(w, w.clock.t + 30 * MIN);
    expect(w.provider.calls).toHaveLength(0);
    expect(w.relay.store.state.walkUntil).toBeNull();
  });

  test("walk(0) ends the window at once", async () => {
    const r = await walking();
    const s = await aliceOnTheLine(r);
    expect((await r.tool("walk", { mue_session: s, hours: 0 }))["say"]).toContain("Walk over");
    await mue.leadPosts(lead, "Too late.");
    await at(r, r.clock.t + 30 * MIN);
    expect(r.provider.calls).toHaveLength(0);
  });

  test("news at night waits for the calling hours, then rings", async () => {
    const night = Date.parse("2026-11-22T03:00:00Z"); // 22:00 in Toronto
    const r = await walking(12, night);
    await mue.leadPosts(lead, "Late finding.");
    for (let t = night; t < Date.parse("2026-11-22T14:00:00Z"); t += 30 * MIN) await at(r, t); // until 09:00
    expect(r.provider.calls).toHaveLength(0);
    await at(r, Date.parse("2026-11-22T14:00:00Z"));
    expect(r.provider.calls).toHaveLength(1);
  });
});

describe("missed calls", () => {
  test("a missed call is retried three times, 15 minutes apart, then Mue waits for Alice", async () => {
    const r = await walking();
    const t0 = r.clock.t;
    await mue.leadPosts(lead, "Please call back.");
    await at(r, t0);
    await at(r, t0 + 10 * MIN);
    expect(r.provider.calls).toHaveLength(1);
    let t = t0 + 10 * MIN;
    for (const n of [1, 2, 3]) {
      await event(r, "call_initiation_failure", { conversation_id: r.provider.calls[n - 1]!.conversationId, failure_reason: "no-answer" });
      await at(r, t + 14 * MIN);
      expect(r.provider.calls).toHaveLength(n);
      t += 15 * MIN;
      await at(r, t);
      expect(r.provider.calls).toHaveLength(n + 1);
    }
    await event(r, "call_initiation_failure", { conversation_id: r.provider.calls[3]!.conversationId, failure_reason: "busy" });
    for (let k = 1; k <= 8; k++) await at(r, t + k * 15 * MIN);
    expect(r.provider.calls).toHaveLength(4);
    expect(r.relay.store.state.watcher.gaveUp).toBe(true);

    // Alice calls in: the watcher is back on for the next news.
    await aliceOnTheLine(r);
    expect(r.relay.store.state.watcher.gaveUp).toBe(false);
  });

  test("a call whose post-call webhook never comes counts as missed after the call cap; so does a provider error", async () => {
    const r = await walking();
    const t0 = r.clock.t;
    await mue.leadPosts(lead, "Anyone there?");
    await at(r, t0);
    await at(r, t0 + 10 * MIN);
    expect(r.provider.calls).toHaveLength(1);
    const deadline = t0 + 10 * MIN + 30 * MIN + EVENT_GRACE_MS;
    await at(r, deadline);
    expect(r.relay.store.state.watcher).toMatchObject({ missed: 0 });
    expect(r.relay.store.state.watcher.ringing).not.toBeNull();
    await at(r, deadline + 1);
    expect(r.relay.store.state.watcher).toMatchObject({ missed: 1, ringing: null });
    r.provider.fail = true;
    await at(r, deadline + 1 + 15 * MIN);
    expect(r.relay.store.state.watcher.missed).toBe(2);
    // A call that ended with nobody speaking in it is missed too.
    r.provider.fail = false;
    await at(r, r.clock.t + 15 * MIN);
    expect(r.provider.calls).toHaveLength(2);
    await hangUp(r, 1, { aliceSpoke: false });
    expect(r.relay.store.state.watcher.missed).toBe(3);
  });

  test("the agent briefing voicemail: the call is missed, retried, and nothing read to it is heard (bug-watcher-voicemail-tools-answer)", async () => {
    for (const how of [{ voicemail: true }, { aliceSpoke: false }]) {
      const r = await walking();
      const t0 = r.clock.t;
      const before = r.cursor().threads[lead];
      await mue.leadPosts(lead, `Read to a machine (${JSON.stringify(how)}).`);
      await at(r, t0);
      await at(r, t0 + 10 * MIN);
      expect(r.provider.calls).toHaveLength(1);
      // The outbound session runs briefing and acks the page with no word from Alice.
      const session = r.provider.calls[0]!.vars["secret__mue_session"];
      const page = await r.tool("briefing", { mue_session: session });
      expect(page["items"]).toHaveLength(1);
      const next = await r.tool("briefing", { mue_session: session, heard: page["heard_token"] });
      expect(next["items"]).toHaveLength(0); // within the call, a page read out is not read again
      expect(r.cursor().threads[lead]).toBe(before!);
      expect(r.relay.store.state.watcher.ringing).not.toBeNull();
      await hangUp(r, 0, how);
      expect(r.relay.store.state.watcher).toMatchObject({ missed: 1, ringing: null, lastCallAt: null, retryAt: t0 + 25 * MIN });
      expect(r.cursor().threads[lead]).toBe(before!);
      // The call's session is over: its tools no longer run.
      expect(await r.tool("briefing", { mue_session: session })).toMatchObject({ ok: false, end_call: true });
      await at(r, t0 + 25 * MIN);
      expect(r.provider.calls).toHaveLength(2);
      const again = await answer(r, 1);
      expect(again["items"].map((i: any) => i.summary)).toEqual([`Read to a machine (${JSON.stringify(how)}).`]);
      // Alice answers this one: what was read out in it is heard once the call ends.
      await r.tool("briefing", { mue_session: r.provider.calls[1]!.vars["secret__mue_session"], heard: again["heard_token"] });
      await hangUp(r, 1);
      expect(r.relay.store.state.watcher).toMatchObject({ missed: 0, ringing: null, retryAt: null, lastCallAt: t0 + 25 * MIN });
      expect(r.cursor().threads[lead]).not.toBe(before!);
      expect((await news(r.hub.servers[0]!, await r.relay.me(), r.relay.store.state)).unread.filter((i) => i.kind === "lead_post")).toEqual([]);
    }
  });

  test("a call dropped mid-briefing keeps what was not read out unread for the next call", async () => {
    const r = await walking();
    const t0 = r.clock.t;
    const before = r.cursor().threads[lead];
    await mue.leadPosts(lead, "Dropped one.");
    await mue.leadPosts(lead, "Dropped two.");
    await at(r, t0);
    await at(r, t0 + 10 * MIN);
    const page = await answer(r, 0);
    expect(page["items"].map((i: any) => i.summary)).toEqual(["Dropped one.", "Dropped two."]);
    // The line drops here: no `heard`.
    await hangUp(r, 0);
    expect(r.cursor().threads[lead]).toBe(before!);
    await at(r, t0 + 40 * MIN);
    expect(r.provider.calls).toHaveLength(2);
    const again = await answer(r, 1);
    expect(again["items"].map((i: any) => i.summary)).toEqual(["Dropped one.", "Dropped two."]);
  });
});

describe("live sync", () => {
  test("a lead post reaches the watcher through /v1/sync", async () => {
    let pokes = 0;
    const stop = subscribe(rig(mue).hub.servers[0]!, () => pokes++, () => {});
    try {
      for (let i = 0; i < 200 && pokes === 0; i++) await Bun.sleep(25); // the open itself pokes once
      const opened = pokes;
      await mue.leadPosts(lead, "Live.");
      for (let i = 0; i < 200 && pokes === opened; i++) await Bun.sleep(25);
      expect(pokes).toBeGreaterThan(opened);
    } finally {
      stop();
    }
  });
});

describe("live sync's session", () => {
  test("is sent as the web client's is, never in the URL, and asked for again when Mue refuses it", async () => {
    const asked: { url: string; cookie: string | null; origin: string | null }[] = [];
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(req, s) {
        asked.push({ url: req.url, cookie: req.headers.get("cookie"), origin: req.headers.get("origin") });
        return s.upgrade(req) ? undefined : new Response("no", { status: 400 });
      },
      websocket: { open: (ws) => ws.close(4401, "unauthenticated"), message() {} },
    });
    const url = `http://127.0.0.1:${server.port}`;
    const logs: string[] = [];
    const stop = subscribe(new HubServer("mue", new Mue(url, "tok-1")), () => {}, (l) => logs.push(l));
    try {
      for (let i = 0; i < 200 && !logs.length; i++) await Bun.sleep(10);
      expect(asked).toEqual([{ url: `${url}/v1/sync`, cookie: "mue_session=tok-1", origin: url }]);
      expect(logs).toEqual([expect.stringContaining("log in again")]);
    } finally {
      stop();
      server.stop(true);
    }
  });
});

describe("a failing or slow Mue", () => {
  test("walk answers even when the watcher's read of Mue fails; the failure is logged, and the next tick works", async () => {
    let failing = false;
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) =>
      failing && !String(url).endsWith("/v1/me") ? Response.json({ code: "unavailable", message: "down" }, { status: 503 }) : fetch(url, init)) as typeof fetch;
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const r = await walking(5, MORNING, fetcher);
      const logs: string[] = [];
      r.watcher.log = (l) => logs.push(l);
      const s = await aliceOnTheLine(r);
      failing = true;
      expect(await r.tool("walk", { mue_session: s, hours: 3 })).toMatchObject({ ok: true });
      for (let i = 0; i < 100 && !logs.length; i++) await Bun.sleep(10);
      expect(logs.some((l) => l.startsWith("watcher:") && l.includes("down"))).toBe(true);
      expect(unhandled).toEqual([]);
      failing = false;
      const t0 = r.clock.t;
      await mue.leadPosts(lead, "Back up.");
      await at(r, t0);
      await at(r, t0 + 10 * MIN);
      expect(r.provider.calls).toHaveLength(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("walk(0) while the watcher is reading Mue wins: no call is placed after the read", async () => {
    let hold: Promise<void> | null = null;
    let release = () => {};
    let held = false;
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      if (hold && String(url).endsWith("/v1/needs-me")) {
        held = true;
        await hold;
      }
      return fetch(url, init);
    }) as typeof fetch;
    // No batching: the pass that reads the news rings right after, unless something changed during the read.
    const r = await walking(5, MORNING, fetcher, { MUE_VOICE_BATCH_MINUTES: "0" });
    await r.watcher.tick(); // the pass the walk started has settled
    await mue.leadPosts(lead, "Held back.");
    hold = new Promise((res) => (release = res));
    const pass = r.watcher.tick();
    for (let i = 0; i < 200 && !held; i++) await Bun.sleep(5);
    expect(held).toBe(true);
    const s = await aliceOnTheLine(r);
    expect((await r.tool("walk", { mue_session: s, hours: 0 }))["ok"]).toBe(true);
    hold = null;
    release();
    await pass;
    expect(r.provider.calls).toHaveLength(0);
    expect(r.relay.store.state.walkUntil).toBeNull();
  });
});
