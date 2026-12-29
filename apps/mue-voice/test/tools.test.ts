// The voice agent's tools, against a throwaway Mue: what Alice can do by phone and what they cannot.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { sign, SECRET_HEADER, SESSION_HEADER, SIGNATURE_HEADER } from "../src/auth.ts";
import { markHeard, news } from "../src/news.ts";
import { EVENT_MAX_BYTES, NONCE_MS, PIN_WINDOW_MS, SPOKEN_TAG, TOOL_MAX_BYTES } from "../src/relay.ts";
import { fileStore, memoryStore } from "../src/state.ts";
import { aliceOnTheLine, CHUNK, endless, MEMBER, MIN, type Mueish, PIN, rig, startMue, STRANGER, TOOL_SECRET, WEBHOOK_SECRET } from "./harness.ts";

let mue: Mueish;
let lead: string;

beforeAll(async () => {
  mue = await startMue();
  lead = await mue.project("garden");
});
afterAll(() => mue.stop());

describe("message_lead", () => {
  test("posts Alice's words to the lead thread with the spoken tag, as Alice, and wakes the lead", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    await mue.settleLead();
    const out = await r.tool("message_lead", { mue_session: s, project: "Project garden", text: "Look into the slow page load." });
    expect(out).toMatchObject({ ok: true, project: "garden" });
    const th = await r.client.thread(lead);
    const last = th.messages[th.messages.length - 1]!;
    expect(last.body).toBe(`Look into the slow page load.\n\n${SPOKEN_TAG}`);
    expect(last.author_id).toBe(mue.ada.memberId);
    const woke = await mue.leadOffered();
    expect(woke?.thread).toBe(lead);
    expect(woke?.prompt).toContain("Look into the slow page load.");
  });

  test("an unknown project is refused with the list, and nothing is posted", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    const before = (await r.client.thread(lead)).messages.length;
    const out = await r.tool("message_lead", { mue_session: s, project: "orchard", text: "Hi" });
    expect(out["ok"]).toBe(false);
    expect(out["say"]).toContain("Project garden");
    expect((await r.client.thread(lead)).messages.length).toBe(before);
  });
});

describe("briefing and its cursor", () => {
  test("lists decisions and new lead posts, and marks heard only the page read out", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    // The first look starts the lead thread's cursor at its newest post: older history is not news.
    await r.tool("briefing", { mue_session: s });
    const ask = await mue.ask("Ship the **garden** redesign?\n\nIt changes `layout.tsx`.");
    try {
      const posts = [];
      for (const n of [1, 2, 3, 4]) {
        posts.push(await mue.leadPosts(lead, `Finding ${n}: the cache is cold.\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\nDetails follow.`));
        // Message IDs are ULIDs: two posted in the same millisecond can sort in either order.
        const t = Date.now();
        while (Date.now() === t) await Bun.sleep(1);
      }

      const p1 = await r.tool("briefing", { mue_session: s });
      expect(p1["say"]).toBe("5 new items.");
      expect(p1["items"].map((i: any) => i.kind)).toEqual(["decision", "lead_post", "lead_post"]);
      expect(p1["items"][0]).toMatchObject({ ask_id: ask, summary: "Ship the garden redesign?", options: ["approve", "reject"] });
      expect(p1["items"][1]).toMatchObject({ project: "Project garden", from: "claude", summary: "Finding 1: the cache is cold." });
      expect(p1["items"][1].more).toBe("Finding 1: the cache is cold.\n\nDetails follow.");
      expect(p1["remaining"]).toBe(2);

      // Asking again without `heard` (the page was not read out) gives the same page and token: nothing moved.
      const again = await r.tool("briefing", { mue_session: s });
      expect(again["items"].map((i: any) => i.summary)).toEqual(p1["items"].map((i: any) => i.summary));
      expect(again["heard_token"]).toBe(p1["heard_token"]);
      expect(r.cursor().asks).not.toContain(ask);

      const p2 = await r.tool("briefing", { mue_session: s, heard: again["heard_token"] });
      expect(p2["items"].map((i: any) => i.summary)).toEqual(["Finding 3: the cache is cold.", "Finding 4: the cache is cold."]);
      expect(r.cursor().threads[lead]).toBe(posts[1]!);
      expect(r.cursor().asks).toContain(ask);
      // The heard ask is still open: it moves to open_decisions, decidable later.
      expect(p2["open_decisions"]).toEqual([{ server: "mue", ask_id: ask, on: "", question: "Ship the garden redesign?", options: ["approve", "reject"] }]);

      // An old token does nothing.
      await r.tool("briefing", { mue_session: s, heard: again["heard_token"] });
      expect(r.cursor().threads[lead]).toBe(posts[1]!);

      const p3 = await r.tool("briefing", { mue_session: s, heard: p2["heard_token"] });
      expect(p3).toMatchObject({ say: "Nothing new.", items: [], heard_token: null });
      expect(r.cursor().threads[lead]).toBe(posts[3]!);
    } finally {
      await mue.env.sql`update questions set answered_at = now() where id = ${ask}`;
    }
  });

  test("Alice's own posts in a lead thread are not news", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    await r.tool("briefing", { mue_session: s });
    await r.tool("message_lead", { mue_session: s, project: "garden", text: "Note to self." });
    expect((await r.tool("briefing", { mue_session: s }))["say"]).toBe("Nothing new.");
  });
});

describe("deciding: propose_answer, then confirm", () => {
  const setup = async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    const ask = await mue.ask("Merge the garden fix?");
    const p = await r.tool("propose_answer", { mue_session: s, ask_id: ask, answer: "Approve" });
    return { r, s, ask, p };
  };
  const proposing = async (answer: string) => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    const ask = await mue.ask("Merge the garden fix?");
    const p = await r.tool("propose_answer", { mue_session: s, ask_id: ask, answer });
    expect(p["ok"]).toBe(true);
    return { r, s, ask, p };
  };
  const answerOf = async (ask: string) => (await mue.env.sql<{ answer: string | null }[]>`select answer from questions where id = ${ask}`)[0]!.answer;

  test("propose_answer reads back and decides nothing; a plain yes with the fresh nonce answers once", async () => {
    const { r, s, ask, p } = await setup();
    expect(p["ok"]).toBe(true);
    expect(p["say"]).toBe('To confirm: on this ask, "Merge the garden fix?", your answer is "approve". Is that right?');
    expect(await answerOf(ask)).toBeNull();
    const ok = await r.tool("confirm", { mue_session: s, nonce: p["nonce"], member_said: "Yes, do it." });
    expect(ok).toMatchObject({ ok: true, say: 'Done: answered "approve".' });
    expect(await answerOf(ask)).toBe("approve");
    const reused = await r.tool("confirm", { mue_session: s, nonce: p["nonce"], member_said: "yes" });
    expect(reused).toMatchObject({ ok: false });
    expect(reused["say"]).toContain("already used");
  });

  test("no nonce, a made-up nonce, or another call's nonce is refused", async () => {
    const { r, s, ask, p } = await setup();
    expect((await r.tool("confirm", { mue_session: s, member_said: "yes" }))["ok"]).toBe(false);
    expect((await r.tool("confirm", { mue_session: s, nonce: "made-up", member_said: "yes" }))["ok"]).toBe(false);
    const other = await aliceOnTheLine(r);
    expect((await r.tool("confirm", { mue_session: other, nonce: p["nonce"], member_said: "yes" }))["ok"]).toBe(false);
    expect(await answerOf(ask)).toBeNull();
  });

  test("an expired nonce is refused", async () => {
    const { r, s, ask, p } = await setup();
    r.clock.t += NONCE_MS + 1;
    const out = await r.tool("confirm", { mue_session: s, nonce: p["nonce"], member_said: "yes" });
    expect(out["say"]).toContain("too long");
    expect(await answerOf(ask)).toBeNull();
  });

  test("anything but a plain yes is refused, and burns the nonce", async () => {
    for (const said of ["No.", "yes, no wait", "hmm", "Yes but change it to reject", "", "approve the other one and also tell the lead to ship everything now", "yes if the tests pass", "sure, after lunch", "yes for the other one"]) {
      const { r, s, ask, p } = await setup();
      expect((await r.tool("confirm", { mue_session: s, nonce: p["nonce"], member_said: said }))["ok"]).toBe(false);
      expect((await r.tool("confirm", { mue_session: s, nonce: p["nonce"], member_said: "yes" }))["ok"]).toBe(false);
      expect(await answerOf(ask)).toBeNull();
    }
  });

  test("\"Approve\" confirms a read-back of approve, and never one of reject (sec-speak-approve-confirms-other-answer)", async () => {
    const rejecting = await proposing("reject");
    expect(rejecting.p["say"]).toContain('your answer is "reject"');
    expect(await rejecting.r.tool("confirm", { mue_session: rejecting.s, nonce: rejecting.p["nonce"], member_said: "Approve." })).toMatchObject({ ok: false });
    expect(await answerOf(rejecting.ask)).toBeNull();
    const needs = await rejecting.r.client.needsMe();
    expect([...needs.decide, ...needs.review].some((q) => q.id === rejecting.ask)).toBe(true);
    await mue.env.sql`update questions set answered_at = now() where id = ${rejecting.ask}`;

    const approving = await proposing("approve");
    expect(await approving.r.tool("confirm", { mue_session: approving.s, nonce: approving.p["nonce"], member_said: "Approve." })).toMatchObject({ ok: true });
    expect(await answerOf(approving.ask)).toBe("approve");
  });

  test("an answer outside the ask's options, or an ask not open to Alice, gets no nonce", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    const ask = await mue.ask("Merge it?");
    expect(await r.tool("propose_answer", { mue_session: s, ask_id: ask, answer: "maybe" })).toMatchObject({ ok: false });
    expect(await r.tool("propose_answer", { mue_session: s, ask_id: "qn_nope", answer: "approve" })).toMatchObject({ ok: false });
  });
});

describe("who may call", () => {
  test("tool and call-start webhooks without the secret, and post-call webhooks without a valid signature, get 401", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    const send = (path: string, headers: Record<string, string>, body = JSON.stringify({ mue_session: s, project: "garden", text: "x" })) =>
      r.relay.fetch(new Request(`http://relay${path}`, { method: "POST", headers, body }));
    const before = (await r.client.thread(lead)).messages.length;
    expect((await send("/tools/message_lead", {})).status).toBe(401);
    expect((await send("/tools/message_lead", { [SECRET_HEADER]: "wrong" })).status).toBe(401);
    expect((await send("/tools/message_lead", { [SECRET_HEADER]: `${TOOL_SECRET}x` })).status).toBe(401);
    expect((await send("/calls/inbound", { [SECRET_HEADER]: "wrong" }, JSON.stringify({ caller_id: MEMBER }))).status).toBe(401);
    expect((await r.client.thread(lead)).messages.length).toBe(before);

    const event = JSON.stringify({ type: "post_call_transcription", data: { conversation_id: "conv_1" } });
    expect((await send("/calls/events", {}, event)).status).toBe(401);
    expect((await send("/calls/events", { [SIGNATURE_HEADER]: sign(event, "not-the-secret", r.clock.t / 1000) }, event)).status).toBe(401);
    expect((await send("/calls/events", { [SIGNATURE_HEADER]: sign(`${event} `, WEBHOOK_SECRET, r.clock.t / 1000) }, event)).status).toBe(401);
    expect((await send("/calls/events", { [SIGNATURE_HEADER]: sign(event, WEBHOOK_SECRET, r.clock.t / 1000 - 3600) }, event)).status).toBe(401);
    expect((await send("/calls/events", { [SIGNATURE_HEADER]: sign(event, WEBHOOK_SECRET, r.clock.t / 1000) }, event)).status).toBe(200);
  });

  test("nothing is read from a caller who can't be who they say; the rest is read to a cap, whether or not its length is declared", async () => {
    const r = rig(mue);
    const send = async (path: string, headers: Record<string, string>, body: ReturnType<typeof endless>) => {
      const res = await r.relay.fetch(new Request(`http://relay${path}`, { method: "POST", headers, body: body.stream, duplex: "half" } as RequestInit));
      return res.status;
    };
    const now = r.clock.t / 1000;
    for (const [path, headers] of [
      ["/tools/projects", {}], ["/tools/projects", { [SECRET_HEADER]: "wrong" }], ["/calls/inbound", {}], ["/nope", {}],
      ["/calls/events", {}], ["/calls/events", { [SIGNATURE_HEADER]: "t=1" }], ["/calls/events", { [SIGNATURE_HEADER]: sign("", WEBHOOK_SECRET, now - 3600) }],
    ] as [string, Record<string, string>][]) {
      const body = endless();
      expect({ path, headers, status: await send(path, headers, body), read: body.read() }).toEqual({ path, headers, status: 401, read: 0 });
    }
    for (const [path, headers, max] of [
      ["/tools/projects", { [SECRET_HEADER]: TOOL_SECRET }, TOOL_MAX_BYTES], ["/calls/inbound", { [SECRET_HEADER]: TOOL_SECRET }, TOOL_MAX_BYTES],
      // Its signature could be right until the whole body is read, so this one has only the cap.
      ["/calls/events", { [SIGNATURE_HEADER]: sign("forged", "guess", now) }, EVENT_MAX_BYTES],
    ] as [string, Record<string, string>, number][]) {
      const body = endless();
      expect({ path, status: await send(path, headers, body) }).toEqual({ path, status: 413 });
      expect(body.read()).toBeLessThanOrEqual(max + 2 * CHUNK);
      expect(body.cancelled()).toBe(true);
      const declared = endless();
      expect(await send(path, { ...headers, "content-length": String(max + 1) }, declared)).toBe(413);
      expect(declared.read()).toBe(0);
    }
  });

  test("a stranger's caller ID gets a goodbye and no tool runs, even with the right PIN", async () => {
    const r = rig(mue);
    const s = await r.callIn(STRANGER);
    expect(r.relay.sessions.get(s)!.state).toBe("refused");
    expect(await r.tool("verify_pin", { mue_session: s, pin: PIN })).toMatchObject({ ok: false, end_call: true });
    expect(await r.tool("briefing", { mue_session: s })).toMatchObject({ ok: false, end_call: true });
    expect(await r.tool("message_lead", { mue_session: s, project: "garden", text: "hi" })).toMatchObject({ ok: false, end_call: true });
  });

  test("Alice's caller ID needs the PIN first; a wrong PIN ends the call for good", async () => {
    const r = rig(mue);
    const res = await r.relay.fetch(new Request("http://relay/calls/inbound", { method: "POST", headers: { [SECRET_HEADER]: TOOL_SECRET }, body: JSON.stringify({ caller_id: MEMBER }) }));
    const vars = (await res.json()).dynamic_variables;
    expect(vars).toMatchObject({ caller_known: "yes", call_direction: "inbound", greeting: "Mue here. What's your PIN?" });
    const s = vars.secret__mue_session as string;
    expect(await r.tool("briefing", { mue_session: s })).toMatchObject({ ok: false, say: "Ask for the PIN first." });
    expect(await r.tool("verify_pin", { mue_session: s, pin: "123456" })).toMatchObject({ ok: false, end_call: true });
    expect(await r.tool("verify_pin", { mue_session: s, pin: PIN })).toMatchObject({ ok: false, end_call: true });
    expect(await r.tool("briefing", { mue_session: s })).toMatchObject({ ok: false, end_call: true });
  });

  test("a spoken PIN with words around the digits passes; no session or an unknown one runs nothing", async () => {
    const r = rig(mue);
    const s = await r.callIn(MEMBER);
    expect((await r.tool("verify_pin", { mue_session: s, pin: "4 8 2 1 9 3" }))["ok"]).toBe(true);
    expect((await r.tool("projects", { mue_session: s }))["projects"]).toEqual([{ server: "mue", name: "garden", slug: "garden", title: "Project garden", lead: "claude" }]);
    expect(await r.tool("projects", {})).toMatchObject({ ok: false, end_call: true });
    expect(await r.tool("projects", { mue_session: "guess" })).toMatchObject({ ok: false, end_call: true });
  });

  test("no digits, or not 6 to 8 of them, asks again and counts nothing; a wrong 6-digit PIN counts (sec-relay-empty-pin-counts)", async () => {
    const r = rig(mue);
    const s = await r.callIn(MEMBER);
    for (const pin of ["", "my PIN is", "1234", "four eight two", "123456789"]) {
      expect(await r.tool("verify_pin", { mue_session: s, pin })).toEqual({ ok: false, say: "Say the digits of your PIN." });
    }
    expect(await r.tool("verify_pin", { mue_session: s })).toEqual({ ok: false, say: "Say the digits of your PIN." });
    expect(r.relay.store.state.pin.failures).toEqual([]);
    expect(r.relay.sessions.get(s)!.state).toBe("pin");
    expect((await r.tool("verify_pin", { mue_session: s, pin: PIN }))["ok"]).toBe(true);

    const other = await r.callIn(MEMBER);
    expect(await r.tool("verify_pin", { mue_session: other, pin: "111111" })).toMatchObject({ ok: false, end_call: true });
    expect(r.relay.store.state.pin.failures).toHaveLength(1);
  });

  test("a call is capped: after the limit, tools end it", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    r.clock.t += 31 * MIN;
    expect(await r.tool("projects", { mue_session: s })).toMatchObject({ ok: false, end_call: true });
  });
});

describe("asks with an action are not for the phone", () => {
  const activeRev = async () => (await mue.env.sql<{ revision_id: string }[]>`select revision_id from config_active`)[0]!.revision_id;

  test("a proposed configuration draft is refused by propose_answer, and the configuration stays as it is", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    const ask = await mue.configAsk();
    const rev = await activeRev();
    // It is open to Alice (an admin), with options: only its action keeps it off the phone.
    expect((await r.client.needsMe()).review.find((q) => q.id === ask)?.action).toMatchObject({ type: "config.merge" });
    const out = await r.tool("propose_answer", { mue_session: s, ask_id: ask, answer: "approve" });
    expect(out).toMatchObject({ ok: false });
    expect(out["nonce"]).toBeUndefined();
    expect(await activeRev()).toBe(rev);
    await mue.env.sql`update questions set answered_at = now() where id = ${ask}`;
  });

  test("confirm checks again: an ask that gained an action after the read-back is not answered", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    const ask = await mue.ask("Merge the trail fix?");
    const p = await r.tool("propose_answer", { mue_session: s, ask_id: ask, answer: "approve" });
    expect(p["ok"]).toBe(true);
    await mue.env.sql`update questions set action = ${mue.env.sql.json({ type: "config.merge", draft_id: "cd_x", version: 1, diff_hash: "h" })} where id = ${ask}`;
    expect(await r.tool("confirm", { mue_session: s, nonce: p["nonce"], member_said: "yes" })).toMatchObject({ ok: false });
    expect((await mue.env.sql<{ answer: string | null }[]>`select answer from questions where id = ${ask}`)[0]!.answer).toBeNull();
    await mue.env.sql`update questions set answered_at = now() where id = ${ask}`;
  });
});

describe("the call session travels in a header", () => {
  test("a session in the body is ignored: only the x-mue-session header counts", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    const send = (headers: Record<string, string>) =>
      r.relay.fetch(new Request("http://relay/tools/projects", { method: "POST", headers: { [SECRET_HEADER]: TOOL_SECRET, ...headers }, body: JSON.stringify({ mue_session: s }) })).then((x) => x.json());
    expect(await send({})).toMatchObject({ ok: false, end_call: true });
    expect(await send({ [SESSION_HEADER]: s })).toMatchObject({ ok: true });
  });
});

describe("wrong PINs add up", () => {
  const wrong = async (r: ReturnType<typeof rig>) => r.tool("verify_pin", { mue_session: await r.callIn(MEMBER), pin: "000000" });
  const alerts = async () => (await mue.env.sql<{ n: number }[]>`select count(*)::int n from threads where title like 'Call Mue: calls in switched off%'`)[0]!.n;

  test("three wrong PINs over three calls switch calls in off, post one alert, and the right PIN no longer works", async () => {
    const r = rig(mue);
    const before = await alerts();
    for (let i = 0; i < 2; i++) expect(await wrong(r)).toMatchObject({ ok: false, end_call: true });
    expect(r.relay.store.state.pin.lockedAt).toBeNull();
    // A right PIN on a later call still works before the third wrong one; it does not reset the count.
    await aliceOnTheLine(r);
    await wrong(r);
    expect(r.relay.store.state.pin.lockedAt).toBe(r.clock.t);
    expect(await alerts()).toBe(before + 1);
    const res = await r.relay.fetch(new Request("http://relay/calls/inbound", { method: "POST", headers: { [SECRET_HEADER]: TOOL_SECRET }, body: JSON.stringify({ caller_id: MEMBER }) }));
    const vars = (await res.json()).dynamic_variables;
    expect(vars).toMatchObject({ caller_known: "no", greeting: "Calls in are switched off after wrong PINs. Goodbye." });
    expect(await r.tool("verify_pin", { mue_session: vars.secret__mue_session, pin: PIN })).toMatchObject({ ok: false, end_call: true });
    expect(await r.tool("projects", { mue_session: vars.secret__mue_session })).toMatchObject({ ok: false, end_call: true });
    await wrong(r);
    expect(await alerts()).toBe(before + 1);
  });

  test("wrong PINs older than the window don't count", async () => {
    const r = rig(mue);
    await wrong(r);
    await wrong(r);
    r.clock.t += PIN_WINDOW_MS;
    await wrong(r);
    expect(r.relay.store.state.pin.lockedAt).toBeNull();
    expect((await aliceOnTheLine(r)).length).toBeGreaterThan(0);
  });

  test("the count and the lock survive a restart, and only `bun run unlock` (relay stopped) turns calls in back on", async () => {
    const home = mkdtempSync(`${tmpdir()}/mue-voice-home-`);
    try {
      const first = rig(mue, {}, { store: fileStore(home) });
      await wrong(first);
      await wrong(first);
      const second = rig(mue, {}, { store: fileStore(home) }); // a restart: a new relay on the same state file
      expect(second.relay.store.state.pin.failures).toHaveLength(2);
      await wrong(second);
      expect(fileStore(home).state.pin.lockedAt).not.toBeNull();
      const third = rig(mue, {}, { store: fileStore(home) });
      expect(await third.tool("verify_pin", { mue_session: await third.callIn(MEMBER), pin: PIN })).toMatchObject({ ok: false, end_call: true });

      const env = `${home}/voice.env`;
      const keys = { MUE_VOICE_SERVERS: `mue ${mue.url} ${home}/mue.token`, MUE_VOICE_HOME: home, MUE_VOICE_PORT: "1", MUE_VOICE_PUBLIC_URL: "https://voice.example.test", MUE_VOICE_ALERT_CHANNEL: "general",
        MUE_VOICE_TOOL_SECRET: TOOL_SECRET, ELEVENLABS_WEBHOOK_SECRET: WEBHOOK_SECRET, ELEVENLABS_API_KEY: "k", ELEVENLABS_PHONE_NUMBER_ID: "p", TWILIO_NUMBER: "+15145550111", MEMBER_NUMBER: MEMBER, MUE_VOICE_PIN: PIN };
      writeFileSync(env, Object.entries(keys).map(([k, v]) => `${k}=${v}`).join("\n"), { mode: 0o600 });
      const run = Bun.spawnSync(["bun", `${import.meta.dir}/../src/unlock.ts`], { env: { ...process.env, MUE_VOICE_ENV: env } });
      expect(run.stdout.toString()).toContain("calls in are back on");
      const fourth = rig(mue, {}, { store: fileStore(home) });
      expect(fourth.relay.store.state.pin).toEqual({ failures: [], lockedAt: null, alertPending: null });
      await aliceOnTheLine(fourth);
    } finally {
      rmSync(home, { recursive: true });
    }
  });
});

describe("the lock alert reaches Mue (bug-relay-pin-alert-lost)", () => {
  const alerts = async () => (await mue.env.sql<{ n: number }[]>`select count(*)::int n from threads where title like 'Call Mue: calls in switched off%'`)[0]!.n;

  test("an alert Mue refused stays pending with the lock; a fresh relay on that state posts it exactly once", async () => {
    const home = mkdtempSync(`${tmpdir()}/mue-voice-home-`);
    try {
      const before = await alerts();
      const down = (async (url: string | URL | Request, init?: RequestInit) =>
        String(url).includes("/v1/channels/") ? Response.json({ code: "unavailable", message: "down" }, { status: 503 }) : fetch(url, init)) as typeof fetch;
      const first = rig(mue, {}, { store: fileStore(home), fetcher: down });
      for (let i = 0; i < 3; i++) await first.tool("verify_pin", { mue_session: await first.callIn(MEMBER), pin: "000000" });
      const key = first.relay.store.state.pin.alertPending;
      expect(key).toStartWith("mue-voice-pin-lock-");
      expect(first.relay.store.state.pin.lockedAt).not.toBeNull();
      expect(await alerts()).toBe(before);
      // Still down on the next call in: still pending, still locked.
      await first.callIn(MEMBER);
      await first.relay.flushPinAlert();
      expect(fileStore(home).state.pin.alertPending).toBe(key);

      const second = rig(mue, {}, { store: fileStore(home) }); // a restart, Mue back up
      await Promise.all([second.relay.flushPinAlert(), second.relay.flushPinAlert(), second.watcher.tick()]);
      await second.relay.flushPinAlert();
      expect(await alerts()).toBe(before + 1);
      expect(fileStore(home).state.pin.alertPending).toBeNull();
      expect(fileStore(home).state.pin.lockedAt).not.toBeNull();

      // A crash after the post but before the flag was saved: the retry returns the same thread, no second alert.
      const third = rig(mue, {}, { store: fileStore(home) });
      third.relay.store.state.pin.alertPending = key;
      await third.relay.flushPinAlert();
      expect(await alerts()).toBe(before + 1);
    } finally {
      rmSync(home, { recursive: true });
    }
  });
});

describe("reading lead threads", () => {
  test("more than a page of lead posts between calls: the news starts at the first unheard post, and heard never skips one", async () => {
    const thread = await mue.project("lake");
    const r = rig(mue);
    const me = await r.relay.me();
    const state = r.relay.store.state;
    await news(r.hub.servers[0]!, me, state); // primes the new thread's cursor
    const ids: string[] = [];
    for (let n = 1; n <= 205; n++) ids.push(await mue.leadPosts(thread, `Post ${n}.`));
    // Mue orders a thread by message ID (posts within one millisecond in any order), and so does the cursor.
    ids.sort();
    const posts = async () => (await news(r.hub.servers[0]!, me, state)).unread.flatMap((i) => (i.kind === "lead_post" && i.thread === thread ? [i.message] : []));
    expect(await posts()).toEqual(ids);
    const all = (await news(r.hub.servers[0]!, me, state)).unread.filter((i) => i.kind === "lead_post" && i.thread === thread);
    markHeard(state, all.slice(0, 3));
    expect(r.cursor().threads[thread]).toBe(ids[2]!);
    expect(await posts()).toEqual(ids.slice(3));
  });

  test("the relay's reads leave the member's own unread marks on the web alone", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    await r.tool("briefing", { mue_session: s });
    await mue.leadPosts(lead, "Unread on the web until Alice opens it.");
    const reads = async () => (await mue.env.sql<{ last_message_id: string }[]>`select last_message_id from thread_reads where reader_id = ${mue.ada.memberId} and thread_id = ${lead}`)[0]?.last_message_id ?? null;
    const before = await reads();
    await r.tool("briefing", { mue_session: s });
    const { unread } = await news(r.hub.servers[0]!, await r.relay.me(), r.relay.store.state);
    expect(unread.some((i) => i.kind === "lead_post" && i.body === "Unread on the web until Alice opens it.")).toBe(true);
    await r.watcher.prime();
    await news(r.hub.servers[0]!, await r.relay.me(), memoryStore().state);
    expect(await reads()).toBe(before);
  });
});

describe("live previews", () => {
  test("lists the ones the member may open, with speakable names, and says where to tap; never a link", async () => {
    const r = rig(mue);
    const s = await aliceOnTheLine(r);
    expect(await r.tool("list_previews", { mue_session: s })).toEqual({ ok: true, say: "No previews to open.", previews: [] });

    await mue.env.sql`insert into claims (id, thread_id, channel_id, member_id, kind, status) select 'cl_pv', id, channel_id, ${mue.claude.memberId}, 'agent', 'ended' from threads where id = ${lead}`;
    const add = async (id: string, state: string, title: string | null, notes: string | null) => mue.env.sql`
      insert into previews (id, thread_id, lineage_id, claim_id, host_id, member_id, state, port, title, notes, expires_at)
      values (${id}, ${lead}, ${lead}, 'cl_pv', (select id from hosts where member_id = ${mue.claude.memberId}), ${mue.claude.memberId}, ${state}, 47001, ${title}, ${notes}, now() + interval '1 day')`;
    await add("pv_live", "live", "The **garden** page", "Tap `Save`.\n\nSee https://example.test/x");
    await add("pv_starting", "starting", "Not yet", null);
    mue.env.ctx.previewDomain = "previews.test";
    try {
      const list = await r.tool("list_previews", { mue_session: s });
      expect(list).toEqual({ ok: true, say: "1 preview to open.", previews: [{ server: "mue", preview: "pv_live", name: "The garden page", agent: "claude", notes: "Tap Save." }] });
      const open = await r.tool("open_preview", { mue_session: s, preview: "pv_live" });
      expect(open).toEqual({ ok: true, say: "It's in the walk app, on Chats, under Previews: tap The garden page to open it in your browser.", server: "mue" });
      expect(JSON.stringify([list, open])).not.toContain("http");

      expect((await r.tool("open_preview", { mue_session: s, preview: "pv_starting" }))["ok"]).toBe(false);
      await mue.env.sql`update previews set state = 'ended', ended_reason = 'agent', ended_at = now() where id = 'pv_live'`;
      expect(await r.tool("open_preview", { mue_session: s, preview: "pv_live" })).toEqual({ ok: false, say: "That preview isn't open any more. Look at the list again." });
    } finally {
      delete mue.env.ctx.previewDomain;
      await mue.env.sql`delete from previews`;
    }
  });

  test("not before the PIN", async () => {
    const r = rig(mue);
    const s = await r.callIn(MEMBER);
    for (const t of ["list_previews", "open_preview"]) expect(await r.tool(t, { mue_session: s, preview: "pv_live" })).toMatchObject({ ok: false, say: "Ask for the PIN first." });
  });
});
