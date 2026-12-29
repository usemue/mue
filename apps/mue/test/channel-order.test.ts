// ops.order lists a channel's threads (pile: latest activity first, queue: oldest first) and pages them by a keyset
// cursor. Offer keeps oldest lineage first whatever the listing order, ties on the order threads were made (`seq`), and
// leaves full capped channels out before ranking.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { channelThreads } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { loadPages } from "../src/web/channel-pages.ts";

let env: TestEnv;
let ada: Actor;
const agentId = (handle: string) => env.snap.byHandle.get(handle)!;
const RUN = "run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }";
const channel = (key: string, ops: string, run = false) =>
  `schema: 1\nid: ch_ord${key}\ntitle: Order ${key}\n${run ? `process:\n  ${RUN}\n` : ""}ops:\n  priority: 100\n${ops}access:\n  grants:\n    work: [member:claude]\n`;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, {
    "channels/ordpile/channel.yaml": channel("pile", ""),
    "channels/ordqueue/channel.yaml": channel("queue", "  order: queue\n"),
    "channels/ordfifo/channel.yaml": channel("fifo", "", true),
    "channels/ordcapa/channel.yaml": channel("capa", "  max_concurrent: 1\n", true),
    "channels/ordcapb/channel.yaml": channel("capb", "  max_concurrent: 1\n", true),
    "channels/ordcapc/channel.yaml": channel("capc", "  max_concurrent: 1\n", true),
    "channels/ordhidden/channel.yaml": "schema: 1\nid: ch_ordhidden\ntitle: Order hidden\naccess:\n  grants:\n    read: [member:ada]\n",
  }, "channel order test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  await env.sql`insert into hosts (member_id, adverts) values (${agentId("claude")}, ${env.sql.json({
    workspaces: ["monorepo"], capacity: 25, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
  } as never)})`;
});
afterAll(() => env.close());

/** Minutes added to every `post`: each offer test starts later than all earlier threads. */
let epoch = 0;

/** Post `title` in `path`, created (and last touched) `minute` minutes into the day; lineage age likewise unless given. */
async function post(path: string, title: string, minute: number, lineageMinute = minute) {
  const id = (await w.postRoot(env.ctx, ada, path, { title, body: "" })).id;
  const at = (m: number) => new Date(Date.UTC(2026, 10, 1, 0, m + epoch));
  await env.sql`update threads set created_at = ${at(minute)}, updated_at = ${at(minute)}, lineage_created_at = ${at(lineageMinute)} where id = ${id}`;
  return id;
}

/** Every page of a channel's open list, `limit` rows at a time. */
async function pages(path: string, limit: number) {
  const seen: string[][] = [];
  let before: string | undefined;
  do {
    const r = await channelThreads(env.ctx, ada, path, { state: "open", limit, ...(before ? { before } : {}) });
    seen.push(r.threads.map((t) => t.id));
    before = r.next ?? undefined;
  } while (before);
  return seen;
}

describe("ops.order lists a channel's threads", () => {
  const ids: Record<string, string[]> = {};
  beforeAll(async () => {
    for (const path of ["ordpile", "ordqueue"]) {
      // Minutes 1..5, and two at minute 3 (equal sort keys break ties on the id).
      ids[path] = [await post(path, "one", 1), await post(path, "two", 2), await post(path, "three", 3), await post(path, "three b", 3), await post(path, "four", 4)];
    }
    // Activity on the oldest thread (a claim and a reply): it moves up a pile, not a queue.
    for (const path of ["ordpile", "ordqueue"]) {
      await w.claim(env.ctx, ada, ids[path]![0]!);
      await w.reply(env.ctx, ada, ids[path]![0]!, "A reply.");
    }
  });

  test("the channel carries its order", async () => {
    const r = await channelThreads(env.ctx, ada, "ordqueue", { state: "open" });
    expect(r.channel).toMatchObject({ order: "queue" });
    expect((await channelThreads(env.ctx, ada, "ordpile", { state: "open" })).channel).toMatchObject({ order: "pile" });
  });

  test("a pile lists the latest activity first; a queue the oldest thread first, even after a reply", async () => {
    const [one, two, three, threeB, four] = ids["ordpile"] as [string, string, string, string, string];
    const sameMinute = [three, threeB].sort().reverse();
    expect((await channelThreads(env.ctx, ada, "ordpile", { state: "open" })).threads.map((t) => t.id)).toEqual([one, four, ...sameMinute, two]);
    const q = ids["ordqueue"] as [string, string, string, string, string];
    expect((await channelThreads(env.ctx, ada, "ordqueue", { state: "open" })).threads.map((t) => t.id)).toEqual([q[0], q[1], ...[q[2], q[3]].sort(), q[4]]);
  });

  test("pages continue in either direction, every row once, ending with no next", async () => {
    for (const path of ["ordpile", "ordqueue"]) {
      const all = (await channelThreads(env.ctx, ada, path, { state: "open" })).threads.map((t) => t.id);
      for (const limit of [1, 2, 3]) {
        const seen = await pages(path, limit);
        expect(seen.flat()).toEqual(all);
        expect(seen.every((p) => p.length > 0 && p.length <= limit)).toBe(true);
      }
      // A page that holds the rest has no next.
      expect((await channelThreads(env.ctx, ada, path, { state: "open", limit: 5 })).next).toBeNull();
    }
  });

  test("the web's page loader reads the same rows as the pages", async () => {
    for (const path of ["ordpile", "ordqueue"]) {
      const all = (await channelThreads(env.ctx, ada, path, { state: "open" })).threads.map((t) => t.id);
      const read = (before: string | undefined) => channelThreads(env.ctx, ada, path, { state: "open", limit: 2, ...(before ? { before } : {}) });
      expect((await loadPages(read, 1)).threads.map((t) => t.id)).toEqual(all.slice(0, 2));
      expect((await loadPages(read, 2)).threads.map((t) => t.id)).toEqual(all.slice(0, 4));
      const rest = await loadPages(read, 9);
      expect(rest.threads.map((t) => t.id)).toEqual(all);
      expect(rest.next).toBeNull();
    }
  });

  test("a cursor that is not a page's next is refused", async () => {
    for (const before of ["th_x", "12.34", "abc.th_1", "1.th_1;drop"]) {
      const e = await channelThreads(env.ctx, ada, "ordqueue", { state: "open", before }).catch((x) => x);
      expect(e).toBeInstanceOf(Problem);
      expect((e as Problem).code).toBe("bad_cursor");
    }
  });

  test("a cursor key outside bigint is a 422 bad_cursor over HTTP, in a pile and a queue; the bounds are read", async () => {
    const app = buildApp(env.ctx);
    const as = async (handle: string) => ({ authorization: `Bearer ${await createSession(env.ctx, agentId(handle), "cli")}` });
    const get = async (path: string, before: string, handle = "ada") => app.request(`/v1/channels/${path}/threads?state=open&before=${encodeURIComponent(before)}`, { headers: await as(handle) });
    for (const path of ["ordpile", "ordqueue"]) {
      for (const key of ["9223372036854775808", "-9223372036854775809", "99999999999999999999", "-99999999999999999999"]) {
        const r = await get(path, `${key}.th_x`);
        expect([path, key, r.status]).toEqual([path, key, 422]);
        expect((await r.json()).code).toBe("bad_cursor");
      }
      for (const key of ["9223372036854775807", "-9223372036854775808"]) expect([path, key, (await get(path, `${key}.th_x`)).status]).toEqual([path, key, 200]);
    }
    // A channel the caller cannot read is not found, whatever the cursor.
    expect((await get("ordhidden", "99999999999999999999.th_x", "claude")).status).toBe(404);
  });

  test("mue threads --before an overflowing cursor exits 3", async () => {
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      const token = await createSession(env.ctx, ada.memberId, "cli");
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, "threads", "ordqueue", "--before", "9223372036854775808.th_x"], {
        env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdout: "pipe", stderr: "pipe",
      });
      const [err, exit] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      expect([exit, err]).toEqual([3, expect.stringContaining("bad_cursor")]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("offer", () => {
  beforeEach(() => {
    epoch += 1000;
  });
  /** Offer claude work until none is left: the order threads were offered in. */
  async function drain() {
    const order: string[] = [];
    for (let o = await w.offer(env.ctx, agentId("claude")); o; o = await w.offer(env.ctx, agentId("claude"))) order.push(o.thread.id);
    return order;
  }
  const cancelAll = async (ids: string[]) => {
    for (const id of ids) await w.threadVerb(env.ctx, ada, id, "cancel", {});
  };

  test("offers the oldest lineage first, in a pile or a queue alike", async () => {
    const [old, fresh, successor] = [await post("ordfifo", "f old", 1), await post("ordfifo", "f new", 2), await post("ordfifo", "f successor", 3, 0)];
    expect(await drain()).toEqual([successor, old, fresh]);
    await cancelAll([old, fresh, successor]);
  });

  test("threads made together are offered in the order they were made (seq), however often they are updated", async () => {
    // Equal created_at (one exit's successors): the tie breaks on `seq`, not on where the row sits on disk.
    const pair = [await post("ordfifo", "twin a", 7), await post("ordfifo", "twin b", 7)];
    for (let i = 0; i < 8; i++) await w.renameThread(env.ctx, ada, pair[(i + 1) % 2]!, `twin ${i}`);
    expect(await drain()).toEqual(pair);
    // The tie is read from seq: with the two numbers swapped, the second goes first.
    const swapped = [await post("ordfifo", "twin c", 8), await post("ordfifo", "twin d", 8)] as [string, string];
    await env.sql`update threads t set seq = o.seq from threads o where (t.id, o.id) in ((${swapped[0]}, ${swapped[1]}), (${swapped[1]}, ${swapped[0]}))`;
    expect(await drain()).toEqual([swapped[1], swapped[0]]);
    await cancelAll([...pair, ...swapped]);
  });

  test("full capped channels never hide runnable work elsewhere, however much they hold", async () => {
    // Three max_concurrent 1 channels, eight ready threads each (a and b interleaved, c after them), every slot taken;
    // an uncapped channel holds one newer thread. It is the next offer, though each probe's window fills with capped work.
    const a: string[] = [], b: string[] = [], c: string[] = [];
    for (let i = 0; i < 8; i++) {
      a.push(await post("ordcapa", `cap a${i}`, 20 + 2 * i));
      b.push(await post("ordcapb", `cap b${i}`, 21 + 2 * i));
    }
    for (let i = 0; i < 8; i++) c.push(await post("ordcapc", `cap c${i}`, 50 + i));
    const held = [];
    for (let i = 0; i < 3; i++) held.push((await w.offer(env.ctx, agentId("claude")))!.thread.id);
    expect(held).toEqual([a[0]!, b[0]!, c[0]!]);
    const free = await post("ordfifo", "uncapped", 100);
    expect((await w.offer(env.ctx, agentId("claude")))?.thread.id).toBe(free);
    await cancelAll([...a, ...b, ...c, free]);
  });
});
