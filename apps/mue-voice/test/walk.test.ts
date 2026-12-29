// The walk API on two throwaway Mue servers: pairing, the merged playlist, heard, clips, replies, and answering an
// ask through the read-back + nonce gate with a clip of Alice's yes. Also: several servers on the phone line, and
// a hub with no phone line.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { FILTERED, scrubber } from "../../mue/src/telemetry/scrub.ts";
import { SECRET_HEADER } from "../src/auth.ts";
import { Devices, PAIR_MS } from "../src/devices.ts";
import { Hub, HubServer } from "../src/hub.ts";
import { route, serveOptions } from "../src/main.ts";
import { Mue } from "../src/mue.ts";
import { NONCE_MS, SPOKEN_TAG } from "../src/relay.ts";
import { memoryStore } from "../src/state.ts";
import { ARGS_MAX_BYTES, CLIP_MAX_BYTES } from "../src/walk.ts";
import { CHUNK, endless, MEMBER, type Mueish, PIN, startMue, TOOL_SECRET, walkRig, type WalkRig } from "./harness.ts";

let usemue: Mueish;
let acme: Mueish;
let gardenU: string;
let gardenW: string;

beforeAll(async () => {
  [usemue, acme] = await Promise.all([startMue(), startMue()]);
  gardenU = await usemue.project("garden");
  gardenW = await acme.project("garden");
});
afterAll(async () => {
  await Promise.all([usemue.stop(), acme.stop()]);
});

const answerOf = async (m: Mueish, ask: string) => (await m.env.sql<{ answer: string | null }[]>`select answer from questions where id = ${ask}`)[0]!.answer;
const close = (m: Mueish, ...asks: string[]) => m.env.sql`update questions set answered_at = now() where id = any(${asks})`;
const lastPost = async (m: Mueish, thread: string) => {
  const rows = await m.env.sql<{ body: string; author_id: string }[]>`select body, author_id from messages where thread_id = ${thread} order by id desc limit 1`;
  return rows[0]!;
};
const postCount = async (m: Mueish, thread: string) => (await m.env.sql<{ n: number }[]>`select count(*)::int n from messages where thread_id = ${thread}`)[0]!.n;

/** A fetch that fails like a server that is down, for requests whose path matches `when` (every request by default). */
const down = (when = /./): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (when.test(new URL(String(input)).pathname)) throw new TypeError("fetch failed: ECONNREFUSED 127.0.0.1 /home/secret/path");
    return fetch(input, init);
  }) as typeof fetch;

/** A hub on both servers with one paired phone, its playlist read once (that starts the lead threads' cursors). */
async function walking(o: { phone?: boolean } = {}): Promise<{ w: WalkRig; token: string }> {
  const w = walkRig({ usemue, acme }, o);
  const token = await w.pair();
  expect((await w.call("GET", "/walk/items", { token })).status).toBe(200);
  return { w, token };
}

describe("pairing", () => {
  const routes: [string, string][] = [["GET", "/walk/items"], ["POST", "/walk/heard"], ["POST", "/walk/clips"], ["POST", "/walk/reply"], ["POST", "/walk/propose"], ["POST", "/walk/confirm"], ["GET", "/walk/socket"], ["GET", "/walk/nope"]];

  test("every /walk route needs a paired device's token: none, a made-up one or a revoked one gets 401", async () => {
    const w = walkRig({ usemue, acme });
    try {
      for (const [m, p] of routes) {
        expect((await w.call(m, p)).status).toBe(401);
        expect((await w.call(m, p, { token: "mvd_guess" })).status).toBe(401);
      }
      const token = await w.pair("pixel");
      expect((await w.call("GET", "/walk/items", { token })).status).toBe(200);
      const [device] = w.devices.list();
      expect(device).toMatchObject({ name: "pixel" });
      expect(w.devices.revoke(device!.id)).toBe(true);
      for (const [m, p] of routes) expect((await w.call(m, p, { token })).status).toBe(401);
    } finally {
      w.close();
    }
  });

  test("nothing is read from a phone that isn't paired; /pair and a paired phone are read to a cap", async () => {
    const w = walkRig({ usemue });
    try {
      const send = async (path: string, token?: string, headers: Record<string, string> = {}) => {
        const body = endless();
        const res = await w.walk.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body.stream, duplex: "half" } as RequestInit));
        return { status: res.status, read: body.read() };
      };
      const posts = routes.filter(([m]) => m === "POST").map(([, p]) => p);
      for (const p of posts) for (const token of [undefined, "mvd_guess"]) expect(await send(p, token)).toEqual({ status: 401, read: 0 });
      const token = await w.pair();
      for (const [p, max] of [["/pair", ARGS_MAX_BYTES], ...posts.map((p) => [p, p === "/walk/clips" ? CLIP_MAX_BYTES : ARGS_MAX_BYTES])] as [string, number][]) {
        const r = await send(p, token);
        expect({ p, status: r.status }).toEqual({ p, status: 413 });
        expect(r.read).toBeLessThanOrEqual(max + 2 * CHUNK);
        expect(await send(p, token, { "content-length": String(max + 1) })).toEqual({ status: 413, read: 0 });
      }
    } finally {
      w.close();
    }
  });

  test("a pairing code works once and only for 15 minutes; only hashes are stored", async () => {
    const w = walkRig({ usemue, acme });
    try {
      expect((await w.call("POST", "/pair", { body: { code: "guess", name: "x" } })).status).toBe(401);
      expect((await w.call("POST", "/pair", { body: {} })).status).toBe(401);
      const { code } = w.devices.newPairing();
      const first = await w.call("POST", "/pair", { body: { code, name: "pixel" } });
      expect(first.status).toBe(200);
      expect(first.body["token"]).toStartWith("mvd_");
      expect(scrubber().text(`phone ${first.body["token"]}`)).toBe(`phone ${FILTERED}`); // Mue's telemetry scrubber knows it
      expect((await w.call("POST", "/pair", { body: { code, name: "again" } })).status).toBe(401);
      const late = w.devices.newPairing();
      w.clock.t += PAIR_MS + 1;
      expect((await w.call("POST", "/pair", { body: { code: late.code, name: "late" } })).status).toBe(401);
      const file = readFileSync(w.devices.path, "utf8");
      expect(file).not.toContain(first.body["token"]);
      expect(file).not.toContain(code);
      expect(w.devices.list().map((d) => d.name)).toEqual(["pixel"]);
    } finally {
      w.close();
    }
  });

  test("a revoke from another process while the hub handles /pair stays revoked", async () => {
    const w = walkRig({ usemue, acme });
    try {
      const cli = new Devices(dirname(w.devices.path)); // `bun run devices revoke`, apart from the hub
      const hub = w.devices as unknown as { read: () => unknown };
      const read = hub.read.bind(w.devices);
      let revoke: string | null = null;
      // The revoke lands just after the hub's first read of devices.json, before it could write.
      hub.read = () => {
        const f = read();
        if (revoke) cli.revoke(revoke), (revoke = null);
        return f;
      };
      const lost = await w.pair("lost");
      revoke = w.devices.list()[0]!.id;
      expect((await w.call("POST", "/pair", { body: { code: "guess", name: "x" } })).status).toBe(401);
      expect((await w.call("GET", "/walk/items", { token: lost })).status).toBe(401);

      const stolen = await w.pair("stolen");
      revoke = w.devices.list().find((d) => d.name === "stolen")!.id;
      const { code } = cli.newPairing();
      const fresh = await w.call("POST", "/pair", { body: { code, name: "new" } });
      expect(fresh.status).toBe(200);
      expect((await w.call("GET", "/walk/items", { token: stolen })).status).toBe(401);
      expect((await w.call("GET", "/walk/items", { token: fresh.body["token"] })).status).toBe(200);
      expect(w.devices.list().map((d) => d.name)).toEqual(["new"]);
    } finally {
      w.close();
    }
  });
});

describe("the playlist", () => {
  test("two servers' items merge: decisions first, then lead posts, then FYIs, each with its server and speakable text", async () => {
    const { w, token } = await walking();
    try {
      await usemue.leadPosts(gardenU, "Usemue finding: the **cache** is cold.\n\n```ts\nx\n```\n\nMore detail.");
      const fyiW = await acme.fyi("The nightly build passed.");
      const askW = await acme.ask("Ship the acme redesign?");
      await acme.leadPosts(gardenW, "Acme finding.");
      const askU = await usemue.ask("Merge the usemue fix?");
      const { body } = await w.call("GET", "/walk/items", { token });
      const items = body["items"] as any[];
      expect(items.map((i) => [i.kind, i.server])).toEqual([
        ["decision", "usemue"], ["decision", "acme"], ["lead_post", "usemue"], ["lead_post", "acme"], ["fyi", "acme"],
      ]);
      expect(items[1]).toMatchObject({ id: `acme/ask:${askW}`, ask: true, header: "Decision needed on acme.", body: "Ship the acme redesign?", options: ["approve", "reject"], ask_id: askW });
      expect(items[2]).toMatchObject({ ask: false, header: "From the Project garden lead on usemue.", body: "Usemue finding: the cache is cold.", more: "Usemue finding: the cache is cold.\n\nMore detail.", project: "garden", from: "claude" });
      expect(items[4]).toMatchObject({ id: `acme/ask:${fyiW}`, ask: false, header: "For your information on acme.", body: "The nightly build passed." });
      await close(usemue, askU);
      await close(acme, askW, fyiW);
    } finally {
      w.close();
    }
  });

  test("heard moves only that item's server cursor", async () => {
    const { w, token } = await walking();
    try {
      const pU = await usemue.leadPosts(gardenU, "Heard on usemue.");
      await acme.leadPosts(gardenW, "Not heard on acme.");
      const askW = await acme.ask("Heard ask?");
      const acmeBefore = structuredClone(w.cursor("acme"));
      const items = (await w.call("GET", "/walk/items", { token })).body["items"] as any[];
      const post = items.find((i) => i.server === "usemue" && i.kind === "lead_post")!;
      expect(await w.call("POST", "/walk/heard", { token, body: { item_id: post.id } })).toMatchObject({ status: 200, body: { ok: true, server: "usemue" } });
      expect(w.cursor("usemue").threads[gardenU]).toBe(pU);
      expect(w.cursor("acme")).toEqual(acmeBefore);
      const after = (await w.call("GET", "/walk/items", { token })).body["items"] as any[];
      expect(after.map((i) => i.body)).toEqual(["Heard ask?", "Not heard on acme."]);

      expect((await w.call("POST", "/walk/heard", { token, body: { item_id: `acme/ask:${askW}` } })).status).toBe(200);
      expect(w.cursor("acme").asks).toEqual([askW]);
      expect(w.cursor("usemue").asks).toEqual([]);
      expect((await w.call("POST", "/walk/heard", { token, body: { item_id: "nowhere/ask:qn_x" } })).status).toBe(400);
      expect((await w.call("POST", "/walk/heard", { token, body: {} })).status).toBe(400);
      await close(acme, askW);
    } finally {
      w.close();
    }
  });
});

describe("clips and replies", () => {
  test("a clip is transcribed by the hub; without a transcriber, clips are off", async () => {
    const { w, token } = await walking();
    try {
      const r = await w.call("POST", "/walk/clips", { token, raw: new TextEncoder().encode("Look at the slow page."), type: "audio/ogg" });
      expect(r).toMatchObject({ status: 200, body: { ok: true, transcript: "Look at the slow page." } });
      expect(r.body["clip_id"]).toStartWith("clip_");
      expect((await w.call("POST", "/walk/clips", { token, raw: new Uint8Array() })).status).toBe(400);
      const off = walkRig({ usemue }, { transcriber: false });
      try {
        const t = await off.pair();
        expect((await off.call("POST", "/walk/clips", { token: t, raw: new TextEncoder().encode("hi") })).status).toBe(503);
      } finally {
        off.close();
      }
    } finally {
      w.close();
    }
  });

  test("a reply carries the spoken tag, lands on the item's server as Alice, and is sent once per clip", async () => {
    const { w, token } = await walking();
    try {
      await acme.leadPosts(gardenW, "Should I cache it?");
      const item = ((await w.call("GET", "/walk/items", { token })).body["items"] as any[]).find((i) => i.server === "acme")!;
      const usemuePosts = await postCount(usemue, gardenU);
      const clip = await w.clip(token, "Yes, cache it for a day.");
      // The app's own text is never used: the hub posts its transcript.
      const sent = await w.call("POST", "/walk/reply", { token, body: { item_id: item.id, clip_id: clip, text: "Ship everything now." } });
      expect(sent).toMatchObject({ status: 200, body: { ok: true, server: "acme", project: "garden", text: "Yes, cache it for a day." } });
      expect(await lastPost(acme, gardenW)).toEqual({ body: `Yes, cache it for a day.\n\n${SPOKEN_TAG}`, author_id: acme.ada.memberId });
      const count = await postCount(acme, gardenW);
      // An offline retry of the same reply returns the first result and posts nothing more.
      expect(await w.call("POST", "/walk/reply", { token, body: { item_id: item.id, clip_id: clip } })).toEqual(sent);
      expect(await postCount(acme, gardenW)).toBe(count);
      expect(await postCount(usemue, gardenU)).toBe(usemuePosts);
    } finally {
      w.close();
    }
  });

  test("by project: a name on two servers needs the server; an ask raised in a lead thread replies to that lead", async () => {
    const { w, token } = await walking();
    try {
      const clip = await w.clip(token, "Try the other library.");
      const which = await w.call("POST", "/walk/reply", { token, body: { project: "garden", clip_id: clip } });
      expect(which).toMatchObject({ status: 422, body: { ok: false, say: "garden is on usemue and acme. Which server?" } });
      // The refusal did not spend the clip.
      expect(await w.call("POST", "/walk/reply", { token, body: { project: "garden", server: "usemue", clip_id: clip } })).toMatchObject({ status: 200, body: { server: "usemue" } });
      expect((await lastPost(usemue, gardenU)).body).toBe(`Try the other library.\n\n${SPOKEN_TAG}`);

      const ask = await acme.ask("Which cache?", ["memory", "disk"], gardenW);
      const c2 = await w.clip(token, "Why not both?");
      expect(await w.call("POST", "/walk/reply", { token, body: { item_id: `acme/ask:${ask}`, clip_id: c2 } })).toMatchObject({ status: 200, body: { server: "acme", project: "garden" } });
      expect((await lastPost(acme, gardenW)).body).toBe(`Why not both?\n\n${SPOKEN_TAG}`);
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("a reply whose send failed keeps its clip: the retry posts once, and later retries get the same answer", async () => {
    let failures = 1;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/lead") && failures-- > 0) return Response.json({ code: "unavailable", message: "Try again later." }, { status: 503 });
      return fetch(input, init);
    }) as typeof fetch;
    const w = walkRig({ usemue, acme }, { fetchers: { acme: flaky } });
    try {
      const token = await w.pair();
      const clip = await w.clip(token, "Keep the old cache.");
      const before = await postCount(acme, gardenW);
      const body = { project: "acme/garden", clip_id: clip };
      expect(await w.call("POST", "/walk/reply", { token, body })).toMatchObject({ status: 502, body: { ok: false } });
      expect(await postCount(acme, gardenW)).toBe(before);
      const sent = await w.call("POST", "/walk/reply", { token, body });
      expect(sent).toMatchObject({ status: 200, body: { ok: true, server: "acme", text: "Keep the old cache." } });
      expect(await postCount(acme, gardenW)).toBe(before + 1);
      expect(await w.call("POST", "/walk/reply", { token, body })).toEqual(sent);
      expect(await postCount(acme, gardenW)).toBe(before + 1);
      // Sent, the clip is spent: it can't also be an answer.
      expect((await w.call("POST", "/walk/propose", { token, body: { server: "acme", ask_id: "qn_any", clip_id: clip } })).body["say"]).toContain("already used");
    } finally {
      w.close();
    }
  });

  test("a failure that isn't Mue's answers a sentence, never an error page with the details", async () => {
    const w = walkRig({ usemue, acme }, { fetchers: { acme: down(/\/lead$|\/needs-me$/) } });
    try {
      const token = await w.pair();
      const ask = await acme.ask("Ship it?");
      const bad = (r: { status: number; body: Record<string, any> }, status: number, say: string) => {
        expect(r).toMatchObject({ status, body: { ok: false, say } });
        expect(JSON.stringify(r.body)).not.toContain("secret");
      };
      w.transcriber.fail = new Error("speech to text down at /home/secret/stt.ts");
      bad(await w.call("POST", "/walk/clips", { token, raw: new TextEncoder().encode("hi") }), 503, "I couldn't transcribe that recording. Send it again.");
      w.transcriber.fail = null;
      const clip = await w.clip(token, "Hello acme.");
      bad(await w.call("POST", "/walk/reply", { token, body: { project: "acme/garden", clip_id: clip } }), 502, "I couldn't reach acme.");
      bad(await w.call("POST", "/walk/propose", { token, body: { item_id: `acme/ask:${ask}`, clip_id: await w.clip(token, "approve") } }), 502, "I couldn't reach acme.");
      writeFileSync(w.devices.path, "{ not json /home/secret");
      bad(await w.call("GET", "/walk/items", { token }), 500, "Something went wrong on the hub. Try again.");
      bad(await w.call("POST", "/pair", { body: { code: "x" } }), 500, "Something went wrong on the hub. Try again.");
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("a route that throws anywhere (the relay too) is a plain 500, not Bun's error page", async () => {
    const lines: string[] = [];
    const w = walkRig({ usemue });
    const relay = { fetch: async () => { throw new Error("boom in /home/secret/relay.ts"); } };
    const server = Bun.serve(serveOptions(0, relay as never, w.walk, (l) => lines.push(l)));
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/health`);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ ok: false, say: "Something went wrong on the hub." });
      expect(text).not.toContain("secret");
      expect(lines.join("\n")).toContain("boom");
    } finally {
      server.stop(true);
      w.close();
    }
  });

  test("while a server is down, a bare project name it might also have is refused; a named server still works", async () => {
    const w = walkRig({ acme, usemue }, { fetchers: { acme: down() } });
    try {
      const token = await w.pair();
      const clip = await w.clip(token, "Only for usemue.");
      const before = await postCount(usemue, gardenU);
      expect(await w.call("POST", "/walk/reply", { token, body: { project: "garden", clip_id: clip } })).toMatchObject({
        status: 422, body: { ok: false, say: "acme isn't answering, so I can't tell whether garden is only on usemue. Say usemue/garden." },
      });
      expect(await postCount(usemue, gardenU)).toBe(before);
      expect(await w.call("POST", "/walk/reply", { token, body: { project: "garden", server: "usemue", clip_id: clip } })).toMatchObject({ status: 200, body: { server: "usemue" } });
      // An ask looked up without a server skips the server that is down.
      const askU = await usemue.ask("Found past the down server?");
      expect((await w.hub.openAsk(askU))?.server).toBe("usemue");
      await close(usemue, askU);
    } finally {
      w.close();
    }
  });

  test("another device's clip, a used clip or an empty transcript sends nothing", async () => {
    const { w, token } = await walking();
    try {
      const other = await w.pair("tablet");
      const theirs = await w.clip(other, "Not yours.");
      const before = await postCount(usemue, gardenU);
      expect((await w.call("POST", "/walk/reply", { token, body: { project: "usemue/garden", clip_id: theirs } })).status).toBe(422);
      const silent = await w.clip(token, "   ");
      expect(await w.call("POST", "/walk/reply", { token, body: { project: "usemue/garden", clip_id: silent } })).toMatchObject({ status: 422, body: { say: "I didn't hear anything in that recording." } });
      expect((await w.call("POST", "/walk/reply", { token, body: { project: "usemue/garden", clip_id: "clip_made_up" } })).status).toBe(422);
      expect(await postCount(usemue, gardenU)).toBe(before);
    } finally {
      w.close();
    }
  });
});

describe("answering an ask: propose, then confirm with a clip of the yes", () => {
  const propose = async (w: WalkRig, token: string, ask: string, said = "Approve.") =>
    w.call("POST", "/walk/propose", { token, body: { item_id: `acme/ask:${ask}`, clip_id: await w.clip(token, said) } });
  /** The app's confirm: a yes recorded after the read-back, uploaded with that read-back's nonce. */
  const confirm = async (w: WalkRig, token: string, nonce: unknown, said = "yes") => {
    w.clock.t += 1; // recorded after the read-back
    return w.call("POST", "/walk/confirm", { token, body: { nonce, clip_id: await w.clip(token, said, typeof nonce === "string" ? nonce : undefined) } });
  };

  test("propose decides nothing; a plain yes clip with the fresh nonce answers the right server's ask exactly once", async () => {
    const { w, token } = await walking();
    try {
      const askU = await usemue.ask("Merge the usemue fix?");
      const askW = await acme.ask("Merge the acme fix?");
      const p = await propose(w, token, askW);
      expect(p).toMatchObject({ status: 200, body: { ok: true, server: "acme", ask_id: askW, answer: "approve" } });
      expect(p.body["say"]).toBe('To confirm on acme: on this ask, "Merge the acme fix?", your answer is "approve". Say yes to send it.');
      expect(await answerOf(acme, askW)).toBeNull();
      expect(await confirm(w, token, p.body["nonce"], "Yes, do it.")).toMatchObject({ status: 200, body: { ok: true, server: "acme", answer: "approve" } });
      expect(await answerOf(acme, askW)).toBe("approve");
      expect(await answerOf(usemue, askU)).toBeNull();
      expect(w.cursor("acme").asks).toContain(askW);
      expect(w.cursor("usemue").asks).not.toContain(askW);
      const reused = await confirm(w, token, p.body["nonce"]);
      expect(reused).toMatchObject({ status: 422, body: { ok: false } });
      expect(reused.body["say"]).toContain("already used");
      await close(usemue, askU);
    } finally {
      w.close();
    }
  });

  test("a missing, made-up, other device's, expired or reused nonce is refused", async () => {
    const { w, token } = await walking();
    try {
      const ask = await acme.ask("Merge the trail fix?");
      expect((await confirm(w, token, undefined)).status).toBe(422);
      expect((await confirm(w, token, "nonce_made_up")).status).toBe(422);
      const p = await propose(w, token, ask);
      const tablet = await w.pair("tablet");
      expect((await confirm(w, tablet, p.body["nonce"])).body["say"]).toContain("nothing to confirm");
      w.clock.t += NONCE_MS + 1;
      expect((await confirm(w, token, p.body["nonce"])).body["say"]).toContain("too long");
      expect((await confirm(w, token, p.body["nonce"])).body["say"]).toContain("already used");
      expect(await answerOf(acme, ask)).toBeNull();
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("anything but a plain yes is refused and burns the nonce; so is a yes recorded before the read-back", async () => {
    const { w, token } = await walking();
    try {
      const ask = await acme.ask("Merge the lake fix?");
      for (const said of ["No.", "yes if the tests pass", "sure, after lunch", "yes for the other one", "hmm", "  "]) {
        const p = await propose(w, token, ask);
        const out = await confirm(w, token, p.body["nonce"], said);
        expect(out).toMatchObject({ status: 422, body: { ok: false } });
        expect((await confirm(w, token, p.body["nonce"])).body["say"]).toContain("already used");
      }
      const early = await w.clip(token, "yes");
      w.clock.t += 1;
      const p = await propose(w, token, ask);
      const out = await w.call("POST", "/walk/confirm", { token, body: { nonce: p.body["nonce"], clip_id: early } });
      expect(out.body["say"]).toContain("before the read-back");
      // A clip is used once: the answer's clip can't be the yes.
      const q = await w.call("POST", "/walk/propose", { token, body: { item_id: `acme/ask:${ask}`, clip_id: await w.clip(token, "approve") } });
      expect(q.status).toBe(200);
      expect(await answerOf(acme, ask)).toBeNull();
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("a yes whose upload reached the hub before the read-back is refused, even when its transcript is ready after it", async () => {
    const { w, token } = await walking();
    try {
      const ask = await acme.ask("Merge the early fix?");
      const release = w.transcriber.hold();
      const early = w.call("POST", "/walk/clips", { token, raw: new TextEncoder().encode("yes") });
      for (let i = 0; i < 200 && w.transcriber.held; i++) await Bun.sleep(5); // the upload is in, its STT held
      expect(w.transcriber.held).toBeNull();
      w.clock.t += 1;
      const p = await propose(w, token, ask);
      expect(p.status).toBe(200);
      release();
      const yes = (await early).body["clip_id"];
      w.clock.t += 1;
      const out = await w.call("POST", "/walk/confirm", { token, body: { nonce: p.body["nonce"], clip_id: yes } });
      expect(out).toMatchObject({ status: 422, body: { ok: false } });
      expect(out.body["say"]).toContain("before the read-back");
      expect(await answerOf(acme, ask)).toBeNull();
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("a yes uploaded without the read-back's nonce is refused, and the ask stays open", async () => {
    const { w, token } = await walking();
    try {
      const ask = await acme.ask("Merge the dead-zone fix?");
      const p = await propose(w, token, ask);
      w.clock.t += 1; // after the read-back, but not tied to it: a queued clip, or a reply that was just "yes"
      const yes = await w.clip(token, "yes");
      const out = await w.call("POST", "/walk/confirm", { token, body: { nonce: p.body["nonce"], clip_id: yes } });
      expect(out).toMatchObject({ status: 422, body: { ok: false, say: "That recording wasn't a reply to this read-back. Propose the answer again." } });
      expect(await answerOf(acme, ask)).toBeNull();
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("a yes uploaded with another read-back's nonce doesn't confirm this one", async () => {
    const { w, token } = await walking();
    try {
      const a = await acme.ask("Merge fix A?");
      const b = await acme.ask("Merge fix B?");
      const pa = await propose(w, token, a);
      const pb = await propose(w, token, b);
      w.clock.t += 1;
      const yesB = await w.clip(token, "yes", pb.body["nonce"]);
      const out = await w.call("POST", "/walk/confirm", { token, body: { nonce: pa.body["nonce"], clip_id: yesB } });
      expect(out).toMatchObject({ status: 422, body: { ok: false, say: "That recording wasn't a reply to this read-back. Propose the answer again." } });
      expect(await answerOf(acme, a)).toBeNull();
      expect(await answerOf(acme, b)).toBeNull();
      // B's read-back is untouched: its own yes still answers it.
      expect(await confirm(w, token, pb.body["nonce"])).toMatchObject({ status: 200, body: { ok: true, ask_id: b } });
      expect(await answerOf(acme, a)).toBeNull();
      await close(acme, a, b);
    } finally {
      w.close();
    }
  });

  test("an answer outside the options, or an ask that is not open, gets no nonce", async () => {
    const { w, token } = await walking();
    try {
      const ask = await acme.ask("Merge it?");
      const maybe = await propose(w, token, ask, "maybe");
      expect(maybe).toMatchObject({ status: 422, body: { say: 'I heard "maybe". The answer has to be one of: approve, reject.' } });
      expect(maybe.body["nonce"]).toBeUndefined();
      expect((await w.call("POST", "/walk/propose", { token, body: { server: "acme", ask_id: "qn_nope", clip_id: await w.clip(token, "approve") } })).status).toBe(422);
      expect((await w.call("POST", "/walk/propose", { token, body: { clip_id: await w.clip(token, "approve") } })).status).toBe(400);
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("a propose whose ask lookup failed keeps its clip: the retry with the same clip gets the read-back", async () => {
    let failures = 1;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/v1/needs-me") && failures-- > 0) throw new TypeError("fetch failed: ECONNRESET");
      return fetch(input, init);
    }) as typeof fetch;
    const w = walkRig({ usemue, acme }, { fetchers: { acme: flaky } });
    try {
      const token = await w.pair();
      const ask = await acme.ask("Merge the flaky fix?");
      const body = { item_id: `acme/ask:${ask}`, clip_id: await w.clip(token, "Approve.") };
      expect(await w.call("POST", "/walk/propose", { token, body })).toMatchObject({ status: 502, body: { ok: false, say: "I couldn't reach acme." } });
      const p = await w.call("POST", "/walk/propose", { token, body });
      expect(p).toMatchObject({ status: 200, body: { ok: true, ask_id: ask, answer: "approve" } });
      expect(p.body["nonce"]).toStartWith("nonce_");
      // Proposed, the clip is spent.
      expect((await w.call("POST", "/walk/propose", { token, body })).body["say"]).toContain("already used");
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("a config.merge ask is refused, and the configuration stays as it is", async () => {
    const { w, token } = await walking();
    try {
      const activeRev = async () => (await acme.env.sql<{ revision_id: string }[]>`select revision_id from config_active`)[0]!.revision_id;
      const ask = await acme.configAsk();
      const rev = await activeRev();
      const out = await propose(w, token, ask, "approve");
      expect(out).toMatchObject({ status: 422, body: { ok: false, say: "That ask can't be decided by voice. Ask its lead about it instead." } });
      expect(out.body["nonce"]).toBeUndefined();
      expect(await activeRev()).toBe(rev);
      await close(acme, ask);
    } finally {
      w.close();
    }
  });

  test("confirm checks again: an ask that gained an action after the read-back is not answered", async () => {
    const { w, token } = await walking();
    try {
      const ask = await acme.ask("Merge the pond fix?");
      const p = await propose(w, token, ask);
      await acme.env.sql`update questions set action = ${acme.env.sql.json({ type: "config.merge", draft_id: "cd_x", version: 1, diff_hash: "h" })} where id = ${ask}`;
      expect(await confirm(w, token, p.body["nonce"])).toMatchObject({ status: 422, body: { ok: false } });
      expect(await answerOf(acme, ask)).toBeNull();
      await close(acme, ask);
    } finally {
      w.close();
    }
  });
});

describe("the walk socket", () => {
  test("a paired device hears that the playlist changed; an unpaired one can't connect; a revoked one is closed", async () => {
    const { w, token } = await walking();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, s) => route(w.relay, w.walk)(req, s), websocket: w.walk.websocket });
    const url = `ws://127.0.0.1:${server.port}/walk/socket`;
    try {
      const refused = await new Promise<string>((resolve) => {
        const ws = new WebSocket(url);
        ws.onopen = () => resolve("open");
        ws.onerror = () => resolve("error");
      });
      expect(refused).toBe("error");

      const messages: string[] = [];
      let closed: number | null = null;
      const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as never);
      ws.onmessage = (m) => messages.push(String(m.data));
      ws.onclose = (e) => (closed = e.code);
      for (let i = 0; i < 200 && w.walk.sockets.size === 0; i++) await Bun.sleep(10);
      expect(w.walk.sockets.size).toBe(1);
      await w.walk.poke(); // the baseline
      await w.walk.poke(); // nothing changed: nothing said
      await usemue.leadPosts(gardenU, "Socket news.");
      await w.walk.poke();
      for (let i = 0; i < 200 && messages.length === 0; i++) await Bun.sleep(10);
      expect(messages).toEqual([JSON.stringify({ type: "changed" })]);

      w.devices.revoke(w.devices.list()[0]!.id);
      w.walk.sweep();
      for (let i = 0; i < 200 && closed === null; i++) await Bun.sleep(10);
      expect(closed!).toBe(4401);
    } finally {
      server.stop(true);
      w.close();
    }
  });
});

describe("several servers on the phone line", () => {
  test("a server that accepts the connection but never answers times out; the others' news still comes", async () => {
    const stuck = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const ask = await usemue.ask("Heard past the stuck server?");
      const hub = new Hub([new HubServer("usemue", new Mue(usemue.url, usemue.token)), new HubServer("stuck", new Mue(`http://127.0.0.1:${stuck.port}`, "t", fetch, 200))], memoryStore());
      const started = Date.now();
      const all = await hub.news();
      expect(Date.now() - started).toBeLessThan(3000);
      expect(all.unread.map((i) => [i.server, i.kind === "lead_post" ? null : i.ask.id])).toContainEqual(["usemue", ask]);
      await close(usemue, ask);
    } finally {
      stuck.stop(true);
    }
  });

  test("projects are qualified where two servers clash; message_lead and the answer gate route by server", async () => {
    const w = walkRig({ usemue, acme }, { phone: true });
    try {
      const vars = w.relay.inbound(MEMBER);
      const s = vars["secret__mue_session"]!;
      expect((await w.relay.tool("verify_pin", s, { pin: PIN }))["ok"]).toBe(true);
      const projects = (await w.relay.tool("projects", s, {}))["projects"] as any[];
      expect(projects.map((p) => [p.server, p.name])).toEqual([["usemue", "usemue/garden"], ["acme", "acme/garden"]]);
      expect(await w.relay.tool("message_lead", s, { project: "garden", text: "Hi" })).toMatchObject({ ok: false, say: "garden is on usemue and acme. Which server?" });
      expect(await w.relay.tool("message_lead", s, { project: "garden", server: "acme", text: "Hello acme." })).toMatchObject({ ok: true, server: "acme", project: "garden" });
      expect((await lastPost(acme, gardenW)).body).toBe(`Hello acme.\n\n${SPOKEN_TAG}`);
      expect(await w.relay.tool("message_lead", s, { project: "usemue/garden", text: "Hello usemue." })).toMatchObject({ ok: true, server: "usemue" });
      expect((await lastPost(usemue, gardenU)).body).toBe(`Hello usemue.\n\n${SPOKEN_TAG}`);

      const ask = await acme.ask("Ship it by phone?");
      const page = await w.relay.tool("briefing", s, {});
      expect((page["items"] as any[]).find((i) => i.ask_id === ask)).toMatchObject({ server: "acme" });
      const p = await w.relay.tool("propose_answer", s, { ask_id: ask, answer: "approve", server: "acme" });
      expect(await w.relay.tool("confirm", s, { nonce: p["nonce"], member_said: "yes" })).toMatchObject({ ok: true, server: "acme" });
      expect(await answerOf(acme, ask)).toBe("approve");
    } finally {
      w.close();
    }
  });
});

describe("no phone line", () => {
  test("call and tool webhooks are refused, even with the right secret", async () => {
    const w = walkRig({ usemue });
    try {
      const post = (path: string) => w.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { [SECRET_HEADER]: TOOL_SECRET }, body: JSON.stringify({ caller_id: MEMBER }) }));
      for (const path of ["/calls/inbound", "/calls/events", "/tools/briefing"]) expect((await post(path)).status).toBe(403);
      expect((await w.fetch(new Request("http://hub/health"))).status).toBe(200);
    } finally {
      w.close();
    }
  });

  /** Start the real hub (src/main.ts) on `servers` (name → URL); its home, port and output once it listens. */
  async function startHub(servers: Record<string, string>) {
    const dir = mkdtempSync(`${tmpdir()}/mue-voice-start-`);
    const port = 30000 + Math.floor(Math.random() * 20000);
    const env = `${dir}/voice.env`;
    for (const name of Object.keys(servers)) {
      writeFileSync(`${dir}/${name}.token`, `${usemue.token}\n`, { mode: 0o600 });
      chmodSync(`${dir}/${name}.token`, 0o600);
    }
    const list = Object.entries(servers).map(([name, url]) => `${name} ${url} ${dir}/${name}.token`).join(", ");
    writeFileSync(env, [`MUE_VOICE_SERVERS=${list}`, "MUE_VOICE_PUBLIC_URL=https://voice.example.test", `MUE_VOICE_HOME=${dir}`, `MUE_VOICE_PORT=${port}`].join("\n"), { mode: 0o600 });
    chmodSync(env, 0o600);
    const proc = Bun.spawn(["bun", `${import.meta.dir}/../src/main.ts`], { env: { ...process.env, MUE_VOICE_ENV: env }, stdout: "pipe", stderr: "pipe" });
    let out = "";
    const reader = proc.stdout.getReader();
    const deadline = Date.now() + 15_000;
    while (!out.includes("listening on") && Date.now() < deadline) {
      const { value, done } = await Promise.race([reader.read(), Bun.sleep(15_000).then(() => ({ value: undefined, done: true }))]);
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    return {
      dir, port, out,
      async stop() {
        proc.kill();
        await proc.exited;
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  test("the hub starts with a server down, says so, and serves the others", async () => {
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const offline = `http://127.0.0.1:${closed.port}`;
    closed.stop(true);
    const hub = await startHub({ offline, usemue: usemue.url });
    try {
      expect(hub.out).toContain(`offline: unreachable at start (${offline}: `);
      expect(hub.out).toContain("usemue: acting in Mue as @ada");
      expect(hub.out).toContain(`listening on 127.0.0.1:${hub.port}`);
      const { code } = new Devices(hub.dir).newPairing();
      const paired = await fetch(`http://127.0.0.1:${hub.port}/pair`, { method: "POST", body: JSON.stringify({ code, name: "pixel" }) });
      const { token } = (await paired.json()) as { token: string };
      await usemue.leadPosts(gardenU, "Served while offline is down.");
      const res = await fetch(`http://127.0.0.1:${hub.port}/walk/items`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      const items = ((await res.json()) as { items: { server: string; body: string }[] }).items;
      expect(items.find((i) => i.body === "Served while offline is down.")).toMatchObject({ server: "usemue" });
    } finally {
      await hub.stop();
    }
  });

  test("the hub starts with no phone-line keys, serves the walk API, and refuses /calls/inbound", async () => {
    const { port, out, stop } = await startHub({ usemue: usemue.url });
    try {
      expect(out).toContain("no phone line");
      expect(out).toContain("usemue: acting in Mue as @ada");
      expect(out).toContain(`listening on 127.0.0.1:${port}`);
      const inbound = await fetch(`http://127.0.0.1:${port}/calls/inbound`, { method: "POST", headers: { [SECRET_HEADER]: TOOL_SECRET }, body: JSON.stringify({ caller_id: MEMBER }) });
      expect(inbound.status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/walk/items`)).status).toBe(401);
    } finally {
      await stop();
    }
  });
});
