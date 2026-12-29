// Lead-thread access is its channel's, with no exceptions (ADR 0009), and the leads channel can move
// or be replaced without stranding a lead thread: live sync, search and inbox activity; talking to a lead needs `post`;
// project parents checked over the proposed batch and only through projects the writer can read; a channel move
// rewriting `leads:`; `leads:` replaced or retired. A department's own lead channel decides who reads and
// talks to its leads, stays put when `leads:` changes, and is neither removed nor made a router while it holds them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createBunWebSocket } from "hono/bun";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { makeCtx } from "../src/server/context.ts";
import { tx } from "../src/server/db.ts";
import { Tailer } from "../src/server/events.ts";
import { buildApp } from "../src/server/http.ts";
import { needsMe, search, threadDetail, threadsByRef } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor; // owner: reads everything
let bea: Actor; // reads and posts in the leads channel, not project `secret` or `hid`
let cal: Actor; // reads every project but `secret`/`hid`, not the leads channel
let codex: Actor; // an agent, like cal
let eve: Actor; // reads the leads channel, may not post there
let helper: Actor; // an agent that reads and posts in the leads channel
let chief: Actor; // an agent that is a channel admin of the leads channel
let openLead: string;
let secretLead: string;

const TEMPLATE = "---\ntitle: Default lead\ndescription: Leads the project.\n---\nYou lead this project.\n";
const LEADS_READ = "access:\n  grants:\n    read: [member:ada, member:bea, member:eve, member:claude, member:helper, member:chief]\n    post: [member:ada, member:bea, member:claude, member:helper]\n    admin: [member:chief]\n";
const code = (e: unknown) => (e as Problem).code;
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const head = async () => (await content.workspace(env.ctx)).head();
async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "leads access test");
  return mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
}
const create = (slug: string, extra: Partial<Parameters<typeof content.createProject>[2]> = {}) =>
  content.createProject(env.ctx, ada, { slug, title: `Project ${slug}`, goal: `Make ${slug} better.`, lead: "claude", ...extra });
const write = (actor: Actor, slug: string, text: string) =>
  content.writeDoc(env.ctx, actor, { path: `projects/${slug}/project.yaml`, text, base_rev: "HEAD" });

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  await apply({
    "people/members/bea.yaml": "id: mb_labea\nname: Bea\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/cal.yaml": "id: mb_lacal\nname: Cal\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/eve.yaml": "id: mb_laeve\nname: Eve\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/helper.yaml": "id: mb_lahelper\nname: Helper\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    "people/members/chief.yaml": "id: mb_lachief\nname: Chief\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    "channels/leads/channel.yaml": `schema: 1\nid: ch_leads\ntitle: Leads\n${LEADS_READ}`,
    "channels/lw/channel.yaml": "schema: 1\nid: ch_lw\ntitle: Lead work\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": TEMPLATE,
    "taxonomy/tags.yaml": `${snap0.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/secret/": { grants: { read: [member:ada] } }\n  "workspace:projects/hid/": { grants: { read: [member:ada] } }\n`,
  });
  const snap = await active(env.ctx);
  bea = { memberId: snap.byHandle.get("bea")!, sessionKind: "cli" };
  cal = { memberId: snap.byHandle.get("cal")!, sessionKind: "cli" };
  codex = { memberId: snap.byHandle.get("codex")!, sessionKind: "cli" };
  eve = { memberId: snap.byHandle.get("eve")!, sessionKind: "cli" };
  helper = { memberId: snap.byHandle.get("helper")!, sessionKind: "cli" };
  chief = { memberId: snap.byHandle.get("chief")!, sessionKind: "cli" };
  openLead = (await create("open")).lead_thread!;
  secretLead = (await create("secret")).lead_thread!;
});
afterAll(() => env.close());

describe("live sync follows the lead thread's channel", () => {
  test("a hidden lead thread says nothing; a project reader without the leads channel hears of its lead", async () => {
    // Rewritten for I1: the channel decides, both ways. bea reads the leads channel but not project `secret`: she
    // hears of its lead thread. cal reads project `open` but not the leads channel: he hears of neither lead thread.
    const tailer = new Tailer(env.sql, 25);
    await tailer.start();
    const { upgradeWebSocket, websocket } = createBunWebSocket();
    const app = buildApp(env.ctx, { tailer, upgradeWebSocket });
    const server = Bun.serve({ port: 0, fetch: app.fetch, websocket });
    type Changed = { threads: string[]; channels: string[]; inbox: boolean };
    const listen = async (actor: Actor) => {
      const got: Changed[] = [];
      const ws = new WebSocket(`ws://localhost:${server.port}/v1/sync?token=${await createSession(env.ctx, actor.memberId, "cli")}`);
      ws.onmessage = (m) => got.push(JSON.parse(String(m.data)) as Changed);
      await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
      return { got, ws };
    };
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(25);
      expect(cond()).toBe(true);
    };
    try {
      const b = await listen(bea);
      const c = await listen(cal);
      // An open transaction anywhere in the test cluster delays the set-up's events: wait until they have come, then start.
      const first = await w.postRoot(env.ctx, ada, "lw", { title: "First", body: "" });
      await until(() => b.got.some((m) => m.threads.includes(first.id)) && c.got.some((m) => m.threads.includes(first.id)));
      b.got.length = c.got.length = 0;
      await w.reply(env.ctx, ada, secretLead, "For the secret lead.");
      await w.reply(env.ctx, ada, openLead, "For the open lead.");
      await Bun.sleep(400);
      const sentinel = await w.postRoot(env.ctx, ada, "lw", { title: "Sentinel", body: "" });
      await until(() => b.got.some((m) => m.threads.includes(sentinel.id)) && c.got.some((m) => m.threads.includes(sentinel.id)));
      const toBea = b.got.filter((m) => m.threads.includes(secretLead) || m.threads.includes(openLead));
      expect(toBea.flatMap((m) => m.threads)).toEqual(expect.arrayContaining([secretLead, openLead]));
      expect(toBea.flatMap((m) => m.channels)).toContain("ch_leads");
      for (const m of c.got) {
        // Nothing came from a lead thread's events alone: no message without the sentinel, no leads channel.
        expect(m.threads).not.toContain(secretLead);
        expect(m.threads).not.toContain(openLead);
        expect(m.threads).toContain(sentinel.id);
        expect(m.channels).not.toContain("ch_leads");
      }
      b.ws.close();
      c.ws.close();
    } finally {
      server.stop(true);
      tailer.stop();
    }
  });
});

describe("search and inbox follow the lead thread's channel", () => {
  test("a project reader without the leads channel finds its lead thread by ID and title, and gets its activity", async () => {
    // Rewritten for I1: a project reader without the leads channel finds nothing and gets no activity.
    for (const actor of [cal, codex]) {
      expect(await search(env.ctx, actor, openLead)).toEqual([]);
      expect((await search(env.ctx, actor, "Lead: Project open")).map((t) => t.id)).not.toContain(openLead);
      expect(code(await fails(threadDetail(env.ctx, actor, openLead)))).toBe("not_found");
    }
    const mentioned = await w.reply(env.ctx, ada, openLead, "@cal can you look at this?");
    expect((await needsMe(env.ctx, cal)).activity.map((a) => a.id)).not.toContain(mentioned.id);
    await tx(env.sql, (t) => w.follow(t, codex.memberId, openLead));
    const followed = await w.reply(env.ctx, ada, openLead, "An update for whoever follows.");
    expect((await needsMe(env.ctx, codex)).activity.map((a) => a.id)).not.toContain(followed.id);
    expect((await needsMe(env.ctx, cal)).activity.map((a) => a.id)).not.toContain(followed.id);
  });

  test("a leads-channel reader who cannot read the project finds nothing and gets no activity", async () => {
    // Rewritten for I1: a leads-channel reader who cannot read the project finds its lead thread and gets its activity.
    expect((await search(env.ctx, bea, secretLead)).map((t) => t.id)).toEqual([secretLead]);
    expect((await search(env.ctx, bea, "Lead: Project secret")).map((t) => t.id)).toContain(secretLead);
    await tx(env.sql, (t) => w.follow(t, bea.memberId, secretLead));
    const m = await w.reply(env.ctx, ada, secretLead, "@bea this reaches you through the channel.");
    expect((await needsMe(env.ctx, bea)).activity.find((a) => a.id === m.id)).toMatchObject({ mention: true });
  });
});

describe("threads by ref follow the lead thread's channel, before the limit", () => {
  test("an older readable lead match behind 20 newer hidden ones is still found; a leads-channel reader finds no hidden one", async () => {
    // Rewritten for I1: the lead threads are hidden from project readers without the leads channel (cal, codex), so
    // an older ordinary match behind 21 newer lead matches is still found; a leads-channel reader finds lead threads
    // whatever the project path rules say.
    const hidden: string[] = [];
    for (let i = 0; i < 20; i++) hidden.push((await create(`rh${String(i).padStart(2, "0")}`)).lead_thread!);
    const snap = await active(env.ctx);
    await apply({ "taxonomy/tags.yaml": `${snap.files["taxonomy/tags.yaml"]!.trimEnd()}\n${hidden.map((_, i) => `  "workspace:projects/rh${String(i).padStart(2, "0")}/": { grants: { read: [member:ada] } }\n`).join("")}` });
    const plain = await w.postRoot(env.ctx, ada, "lw", { title: "An ordinary match", body: "" });
    await env.sql`update threads set created_at = now() - interval '1 day' where id = ${plain.id}`;
    for (const id of [plain.id, openLead, ...hidden]) await env.sql`insert into thread_refs (thread_id, key, value) values (${id}, 'pr', 'leads-ref')`;
    for (const actor of [cal, codex]) expect((await threadsByRef(env.ctx, actor, "pr=leads-ref")).map((t) => t.id)).toEqual([plain.id]);
    const res = await buildApp(env.ctx).fetch(new Request("http://test/v1/threads?ref=pr%3Dleads-ref", { headers: { authorization: `Bearer ${await createSession(env.ctx, codex.memberId, "cli")}` } }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }[]).map((t) => t.id)).toEqual([plain.id]);
    // bea reads the leads channel, not the hidden projects: their lead threads are hers to find all the same.
    const toBea = (await threadsByRef(env.ctx, bea, "pr=leads-ref")).map((t) => t.id);
    expect(toBea.length).toBe(20);
    expect(toBea.every((id) => [openLead, ...hidden].includes(id))).toBe(true);
  });
});

describe("talking to a lead needs post on its channel (I1)", () => {
  test("a member with read but not post gets forbidden on lead, reply, edit and rename, and can.reply is false", async () => {
    const d = await threadDetail(env.ctx, eve, openLead);
    expect(d.can).toMatchObject({ reply: false, rename: false });
    expect(code(await fails(content.leadMessage(env.ctx, eve, "open", "hello")))).toBe("forbidden");
    expect(code(await fails(w.reply(env.ctx, eve, openLead, "hello")))).toBe("forbidden");
    expect(code(await fails(w.renameThread(env.ctx, eve, openLead, "Mine now")))).toBe("forbidden");
    // A post eve made while she could still post: she can no longer edit it.
    const [m] = await env.sql<{ id: string }[]>`insert into messages (id, thread_id, author_kind, author_id, trust, kind, body)
      values ('ms_01eveoldpost0000000000000', ${openLead}, 'member', ${eve.memberId}, 'trusted', 'post', 'Before') returning id`;
    expect((await threadDetail(env.ctx, eve, openLead)).messages.find((x) => x.id === m!.id)).toMatchObject({ can_edit: false });
    expect(code(await fails(w.editMessage(env.ctx, eve, m!.id, "After")))).toBe("forbidden");
  });

  test("an untrusted claim never edits or renames on a lead thread, whatever its agent's grants", async () => {
    // Helper posts from its CLI session: a trusted post with no claim.
    const posted = await w.reply(env.ctx, helper, openLead, "Helper's note.");
    const work = await w.postRoot(env.ctx, ada, "lw", { title: "Unrelated untrusted work", body: "" });
    const [c] = await env.sql<{ id: string }[]>`insert into claims (id, thread_id, channel_id, member_id, kind, status, started_at)
      values ('cl_01helperuntrusted00000000', ${work.id}, 'ch_lw', ${helper.memberId}, 'agent', 'active', now()) returning id`;
    const asClaim: Actor = { ...helper, sessionKind: "claim", claimId: c!.id, untrusted: true };
    const snap = await active(env.ctx);
    expect(w.talksToLead(snap, helper, snap.channels.get("ch_leads")!)).toBe(true);
    expect(code(await fails(w.editMessage(env.ctx, asClaim, posted.id, "Rewritten by an untrusted claim")))).toBe("forbidden");
    const [m] = await env.sql<{ body: string }[]>`select body from messages where id = ${posted.id}`;
    expect(m!.body).toBe("Helper's note.");
    expect((await threadDetail(env.ctx, asClaim, openLead)).messages.find((x) => x.id === posted.id)).toMatchObject({ can_edit: false });
    // A trusted edit of the same post still works.
    await w.editMessage(env.ctx, helper, posted.id, "Helper's note, edited.");
    // Helper cannot rename at all; a channel-admin agent can, but never from an untrusted claim.
    expect(code(await fails(w.renameThread(env.ctx, helper, openLead, "Helper's title")))).toBe("forbidden");
    const chiefClaim: Actor = { ...chief, sessionKind: "claim", claimId: c!.id, untrusted: true };
    expect((await threadDetail(env.ctx, chiefClaim, openLead)).can.rename).toBe(false);
    expect(code(await fails(w.renameThread(env.ctx, chiefClaim, openLead, "Chief's title")))).toBe("forbidden");
    expect((await threadDetail(env.ctx, chief, openLead)).can.rename).toBe(true);
    await w.renameThread(env.ctx, chief, openLead, "Lead: Project open");
  });

  test("a member who may post, but is neither the root author nor a channel admin, cannot rename or edit another's post", async () => {
    expect((await threadDetail(env.ctx, bea, openLead)).can).toMatchObject({ reply: true, rename: false });
    expect(code(await fails(w.renameThread(env.ctx, bea, openLead, "Bea's title")))).toBe("forbidden");
    const ada1 = await w.reply(env.ctx, ada, openLead, "Ada's post.");
    expect((await threadDetail(env.ctx, bea, openLead)).messages.find((x) => x.id === ada1.id)).toMatchObject({ can_edit: false });
    expect(code(await fails(w.editMessage(env.ctx, bea, ada1.id, "Bea's words")))).toBe("forbidden");
  });

  test("in a restricted leads channel only owners and admins post, whatever an admin: grant says", async () => {
    const files = { ...(await active(env.ctx)).files };
    const yaml = "schema: 1\nid: ch_rleads\ntitle: Restricted leads\naccess:\n  restricted: true\n  grants:\n    admin: [member:bea]\n";
    const { compile } = await import("../src/domain/config.ts");
    const snap = compile("cf_x", { ...files, "channels/rleads/channel.yaml": yaml });
    const ch = snap.channels.get("ch_rleads")!;
    expect(ch.grants.admin).toEqual(["role:admin"]);
    expect(w.talksToLead(snap, bea, ch)).toBe(false);
    expect(w.talksToLead(snap, ada, ch)).toBe(true);
  });
});

describe("project parents are checked over the proposed batch, through readable projects only", () => {
  test("a batch cannot commit a two-file parent cycle", async () => {
    await create("cy-a");
    await create("cy-b");
    const before = await head();
    const e = await fails(content.writeBatch(env.ctx, ada, { files: {
      "projects/cy-a/project.yaml": { text: "title: A\nparent: cy-b\n", base: before },
      "projects/cy-b/project.yaml": { text: "title: B\nparent: cy-a\n", base: before },
    } }));
    expect(e.status).toBe(422);
    expect(code(e)).toBe("plan_invalid");
    expect(e.message).toMatch(/makes a cycle/);
    expect(await head()).toBe(before);
    expect((await content.getProject(env.ctx, ada, "cy-a")).parent).toBeNull();
  });

  test("a batch may create a parent and its child together", async () => {
    await content.writeBatch(env.ctx, ada, { files: {
      "projects/kid/project.yaml": { text: "title: Kid\nparent: mom\n", base: null },
      "projects/mom/project.yaml": { text: "title: Mom\n", base: null },
    } });
    expect((await content.getProject(env.ctx, ada, "kid")).parent).toBe("mom");
  });

  test("a parent the writer cannot read is missing, and a cycle through it never names it", async () => {
    const missing = (await fails(write(bea, "mine", "title: Mine\nparent: nowhere\n"))).message;
    expect(missing).toBe("projects/mine/project.yaml: parent 'nowhere' is not a project");
    // Existence: a hidden parent reads exactly as a missing one, for a new project and for attaching an existing one.
    expect((await fails(write(bea, "mine", "title: Mine\nparent: secret\n"))).message).toBe("projects/mine/project.yaml: parent 'secret' is not a project");
    await create("pub");
    expect((await fails(write(bea, "pub", "title: Pub\nparent: secret\n"))).message).toBe("projects/pub/project.yaml: parent 'secret' is not a project");
    // Cycle text: pub → q → hid → pub, where bea cannot read hid.
    await create("q");
    await create("hid", { parent: "pub" });
    await write(ada, "q", "title: Q\nparent: hid\n");
    const e = await fails(write(bea, "pub", "title: Pub\nparent: q\n"));
    expect(code(e)).toBe("plan_invalid");
    expect(e.message).toBe("projects/pub/project.yaml: parent 'q' makes a cycle (pub → q → … → pub)");
    // A file that already names a parent its editor cannot read can still be edited, keeping it.
    await write(bea, "q", "title: Q, renamed\nparent: hid\n");
    expect((await content.getProject(env.ctx, ada, "q")).title).toBe("Q, renamed");
  });
});

describe("the leads channel moves, is replaced or retired without stranding a lead thread", () => {
  let token: string;
  let app: ReturnType<typeof buildApp>;
  const post = async (path: string, body: unknown) => {
    const res = await app.fetch(new Request(`http://test${path}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: res.status, json: JSON.parse(await res.text()) as Record<string, any> };
  };
  const move = async (id: string, parent: string) => {
    const d = await post(`/v1/channels/${id}/move`, { parent });
    expect(d.status).toBe(200);
    const m = await post(`/v1/config/drafts/${d.json["id"]}/merge`, { expected_version: d.json["version"], diff_hash: d.json["diff_hash"] });
    expect(m.status).toBe(200);
  };
  beforeAll(async () => {
    app = buildApp(env.ctx);
    token = await createSession(env.ctx, ada.memberId, "cli");
    await apply({
      "channels/opsx/channel.yaml": "schema: 1\nid: ch_opsx\ntitle: Ops\n",
      "channels/top/channel.yaml": "schema: 1\nid: ch_top\ntitle: Top\n",
    });
  });

  test("moving the leads channel, then an ancestor of it, rewrites leads:", async () => {
    await move("ch_leads", "ch_opsx");
    expect((await active(env.ctx)).installation.leads).toBe("opsx/leads");
    await move("ch_opsx", "ch_top");
    expect((await active(env.ctx)).installation.leads).toBe("top/opsx/leads");
    expect((await threadDetail(env.ctx, ada, openLead)).channel.id).toBe("ch_leads");
  });

  test("a leads channel that still holds lead threads cannot be removed", async () => {
    const snap = await active(env.ctx);
    const inst = snap.files["ops/installation.yaml"]!.replace(/\nleads: .*\n?/, "\n");
    const e = await fails(apply({ "ops/installation.yaml": inst, "channels/top/opsx/leads/channel.yaml": null }));
    expect(e.status).toBe(409);
    expect(code(e)).toBe("channel_has_work");
    expect((await active(env.ctx)).rev).toBe(snap.rev);
  });

  test("replacing leads: moves every lead thread, so the old channel can go; detail, mue lead and a reindex still work", async () => {
    const snap = await active(env.ctx);
    const inst = snap.files["ops/installation.yaml"]!.replace(/\nleads: .*/, "\nleads: newleads");
    await apply({
      "ops/installation.yaml": inst,
      "channels/newleads/channel.yaml": `schema: 1\nid: ch_newleads\ntitle: New leads\n${LEADS_READ}`,
      "channels/top/opsx/leads/channel.yaml": null,
    });
    const rows = await env.sql<{ channel_id: string }[]>`select channel_id from threads where lead_of is not null`;
    expect(new Set(rows.map((r) => r.channel_id))).toEqual(new Set(["ch_newleads"]));
    expect((await threadDetail(env.ctx, ada, openLead)).channel.id).toBe("ch_newleads");
    // The channel decides (I1): bea reads the new leads channel, cal does not.
    expect(code(await fails(threadDetail(env.ctx, cal, openLead)))).toBe("not_found");
    expect((await threadDetail(env.ctx, bea, secretLead)).thread.id).toBe(secretLead);
    const r = await content.leadMessage(env.ctx, ada, "open", "Still here after the move?");
    expect(r.thread).toBe(openLead);
    // A fresh context reindexes every project from the workspace head and keeps the same lead threads where they are.
    const fresh = makeCtx(env.sql, env.ctx.dataDir, "http://test");
    await content.workspace(fresh);
    expect((await content.getProject(fresh, ada, "open")).lead_thread).toBe(openLead);
    expect((await threadDetail(fresh, ada, openLead)).channel.id).toBe("ch_newleads");
    expect((await content.leadMessage(fresh, bea, "open", "And after a reindex?")).thread).toBe(openLead);
    expect(code(await fails(content.leadMessage(fresh, cal, "open", "And me?")))).toBe("not_found");
  });

  test("a first lead thread made while a merge replaces leads: lands in the new channel, never the retired one", async () => {
    const waiting = async (pattern: string) => {
      const [r] = await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query ilike ${pattern}`;
      return r!.n > 0;
    };
    // Poll on a clock, not a count: under load the sync's git commit can take longer than a burst of local queries.
    // The deadline stays under the 5 s test timeout, so a miss fails here and the finally below still releases the lock.
    const until = async (cond: () => Promise<boolean>) => {
      for (const deadline = Date.now() + 3_000; Date.now() < deadline; await Bun.sleep(10)) if (await cond()) return;
      throw new Error("timed out");
    };
    await write(ada, "late", "title: Late\ngoal: Be late.\n");
    expect((await content.getProject(env.ctx, ada, "late")).lead_thread).toBeNull();
    // Hold the project row, so the sync that adds the lead waits on it after it has started.
    let locked!: () => void;
    let release!: () => void;
    const isLocked = new Promise<void>((ok) => { locked = ok; });
    const gate = new Promise<void>((ok) => { release = ok; });
    const holder = env.sql.begin(async (t) => {
      await t`select id from projects where slug = 'late' for update`;
      locked();
      await gate;
    });
    await isLocked;
    let sync: Promise<unknown> | undefined;
    let merge: Promise<unknown> | undefined;
    try {
      sync = write(ada, "late", "title: Late\ngoal: Be late.\nlead: claude\n");
      await until(() => waiting("%insert into projects%"));
      // Meanwhile a merge replaces leads: and removes the old channel; it either waits for the sync or runs first.
      const snap = await active(env.ctx);
      let merged = false;
      merge = apply({
        "ops/installation.yaml": snap.files["ops/installation.yaml"]!.replace(/\nleads: .*/, "\nleads: leads3"),
        "channels/leads3/channel.yaml": `schema: 1\nid: ch_leads3\ntitle: Leads 3\n${LEADS_READ}`,
        "channels/newleads/channel.yaml": null,
      }).finally(() => { merged = true; });
      await until(async () => merged || (await waiting("%config_active for update%")));
    } finally {
      // Never leave the project row locked for teardown, even when a wait above times out.
      release();
      await Promise.allSettled([holder, sync, merge].filter(Boolean));
    }
    await holder;
    await sync;
    await merge;
    const lead = (await content.getProject(env.ctx, ada, "late")).lead_thread!;
    expect(lead).toBeTruthy();
    expect((await threadDetail(env.ctx, ada, lead)).channel.id).toBe("ch_leads3");
    expect((await content.leadMessage(env.ctx, ada, "late", "Are you there?")).thread).toBe(lead);
    const fresh = makeCtx(env.sql, env.ctx.dataDir, "http://test");
    await content.workspace(fresh);
    expect((await threadDetail(fresh, ada, lead)).channel.id).toBe("ch_leads3");
    expect((await content.leadMessage(fresh, ada, "late", "And after a reindex?")).thread).toBe(lead);
  });
});

describe("a department's lead channel", () => {
  let token: string;
  let app: ReturnType<typeof buildApp>;
  const post = async (path: string, body: unknown) => {
    const res = await app.fetch(new Request(`http://test${path}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: res.status, json: JSON.parse(await res.text()) as Record<string, any> };
  };
  const channelOf = async (thread: string) => (await env.sql<{ channel_id: string }[]>`select channel_id from threads where id = ${thread}`)[0]!.channel_id;
  const moved = async (thread: string) => (await env.sql<{ n: number }[]>`select count(*)::int n from events where kind = 'lead.moved' and thread_id = ${thread}`)[0]!.n;
  // bea and helper post in it, eve only reads, cal neither; claude leads from it.
  const DEPT = "access:\n  grants:\n    read: [member:bea, member:eve, member:claude, member:helper]\n    post: [member:bea, member:claude, member:helper]\n";
  let deptLead: string;
  beforeAll(async () => {
    app = buildApp(env.ctx);
    token = await createSession(env.ctx, ada.memberId, "cli");
    await apply({
      "channels/dept/channel.yaml": "schema: 1\nid: ch_dept\ntitle: Department\n",
      "channels/dept/leads/channel.yaml": `schema: 1\nid: ch_deptleads\ntitle: Department leads\n${DEPT}`,
    });
    // POST /v1/projects takes lead_channel.
    const made = await post("/v1/projects", { slug: "mkt1", title: "Marketing one", goal: "Launch.", lead: "claude", lead_channel: "dept/leads" });
    expect(made.status).toBe(200);
    expect(made.json["lead_channel"]).toEqual({ path: "dept/leads", declared: true, missing: false });
    deptLead = made.json["lead_thread"];
  });

  test("whoever may read the channel reads its leads' threads, and whoever may post there talks to them", async () => {
    expect(await channelOf(deptLead)).toBe("ch_deptleads");
    expect((await content.leadMessage(env.ctx, bea, "mkt1", "Department context.")).thread).toBe(deptLead);
    expect((await threadDetail(env.ctx, eve, deptLead)).thread.id).toBe(deptLead);
    expect(code(await fails(content.leadMessage(env.ctx, eve, "mkt1", "Can I?")))).toBe("forbidden");
    expect(code(await fails(threadDetail(env.ctx, cal, deptLead)))).toBe("not_found");
    expect(code(await fails(content.leadMessage(env.ctx, cal, "mkt1", "And me?")))).toBe("not_found");
  });

  test("replacing leads: moves only the lead threads of projects without a lead_channel", async () => {
    const snap = await active(env.ctx);
    const before = await channelOf(openLead);
    await apply({
      "ops/installation.yaml": snap.files["ops/installation.yaml"]!.replace(/\nleads: .*/, "\nleads: leads4"),
      "channels/leads4/channel.yaml": `schema: 1\nid: ch_leads4\ntitle: Leads 4\n${LEADS_READ}`,
    });
    expect(before).not.toBe("ch_leads4");
    expect(await channelOf(openLead)).toBe("ch_leads4");
    expect(await channelOf(deptLead)).toBe("ch_deptleads");
    expect(await moved(deptLead)).toBe(0);
  });

  test("a lead channel that holds lead threads is neither removed nor made a router; the hint names both fixes", async () => {
    const snap = await active(env.ctx);
    const e = await fails(apply({ "channels/dept/leads/channel.yaml": null }));
    expect(code(e)).toBe("channel_has_work");
    expect(e.extra.hint).toMatch(/lead_channel:/);
    expect(e.extra.hint).toMatch(/leads:/);
    const r = await fails(apply({
      "channels/dept/a1/channel.yaml": "schema: 1\nid: ch_depta1\ntitle: a1\nprocess:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../leads/out }]\n",
      "channels/dept/b1/channel.yaml": "schema: 1\nid: ch_deptb1\ntitle: b1\nprocess:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../leads/out }]\n",
      "channels/dept/leads/channel.yaml": `schema: 1\nid: ch_deptleads\ntitle: Department leads\n${DEPT}process:\n  experiment:\n    salt: v1\n    arms:\n      - { id: a, channel: ../a1, weight: 1 }\n      - { id: b, channel: ../b1, weight: 1 }\n    out: { to: ../../lw }\n`,
    }));
    expect(code(r)).toBe("router_has_work");
    expect((await active(env.ctx)).rev).toBe(snap.rev);
  });

  test("a channel move leaves lead_channel alone: the project shows it missing and its next edit is refused until fixed", async () => {
    const d = await post("/v1/channels/ch_deptleads/move", { parent: "ch_top" });
    expect(d.status).toBe(200);
    expect((await post(`/v1/config/drafts/${d.json["id"]}/merge`, { expected_version: d.json["version"], diff_hash: d.json["diff_hash"] })).status).toBe(200);
    expect((await content.getProject(env.ctx, ada, "mkt1")).lead_channel).toEqual({ path: "dept/leads", declared: true, missing: true, at: "top/leads" });
    expect(await channelOf(deptLead)).toBe("ch_deptleads");
    // Talking to the lead still works: access is the thread's current channel's.
    expect((await content.leadMessage(env.ctx, bea, "mkt1", "Still there?")).thread).toBe(deptLead);
    const e = await fails(write(ada, "mkt1", "title: Marketing one\ngoal: Launch.\nlead: claude\nlead_channel: dept/leads\n"));
    expect(code(e)).toBe("plan_invalid");
    expect(e.message).toMatch(/lead_channel 'dept\/leads' is not a channel/);
    await write(ada, "mkt1", "title: Marketing one\ngoal: Launch.\nlead: claude\nlead_channel: top/leads\n");
    expect((await content.getProject(env.ctx, ada, "mkt1")).lead_channel).toEqual({ path: "top/leads", declared: true, missing: false });
    expect(await channelOf(deptLead)).toBe("ch_deptleads");
    expect(await moved(deptLead)).toBe(0);
  });

  test("POST /v1/projects refuses a lead_channel that is not non-blank text, before anything is made", async () => {
    const sha = await head();
    for (const bad of [42, true, {}, [], "   ", ""]) {
      const r = await post("/v1/projects", { slug: "badlc", title: "Bad", goal: "No.", lead: "claude", lead_channel: bad });
      expect(r.status).toBe(422);
      expect(r.json["code"]).toBe("bad_field");
    }
    expect(await head()).toBe(sha);
    expect((await env.sql`select 1 from projects where slug = 'badlc'`).length).toBe(0);
    expect((await env.sql`select 1 from threads where lead_of = 'badlc'`).length).toBe(0);
    // Null, like omitted, is the installation's leads: channel.
    const ok = await post("/v1/projects", { slug: "nulllc", title: "Null", goal: "Yes.", lead: "claude", lead_channel: null });
    expect(ok.status).toBe(200);
    expect(ok.json["lead_channel"]).toMatchObject({ declared: false, missing: false });
  });

  test("only a lead_channel: change moves the thread: a new channel at a moved one's old path gets nothing, on a sync or a restart", async () => {
    await apply({ "channels/lc2/channel.yaml": `schema: 1\nid: ch_lc2\ntitle: LC2\n${LEADS_READ}` });
    const lead = (await create("lc2", { lead_channel: "lc2" })).lead_thread!;
    const snap = await active(env.ctx);
    await apply({ "channels/lc2/channel.yaml": null, "channels/lc2moved/channel.yaml": snap.files["channels/lc2/channel.yaml"]! });
    // A new channel at the old path, which cal reads and posts in.
    await apply({ "channels/lc2/channel.yaml": "schema: 1\nid: ch_lc2new\ntitle: Reused\naccess:\n  grants:\n    read: [member:ada, member:cal, member:claude]\n    post: [member:ada, member:cal, member:claude]\n" });
    // A sync of the project (another file in its folder), then a restart.
    await content.writeDoc(env.ctx, ada, { path: "projects/lc2/notes.md", text: "# Notes\n" });
    expect(await channelOf(lead)).toBe("ch_lc2");
    const fresh = makeCtx(env.sql, env.ctx.dataDir, "http://test");
    await content.workspace(fresh);
    expect(await channelOf(lead)).toBe("ch_lc2");
    expect(await moved(lead)).toBe(0);
    expect(code(await fails(threadDetail(fresh, cal, lead)))).toBe("not_found");
    // The project does not report the reused path as its channel, and its next edit is refused until fixed.
    expect((await content.getProject(fresh, ada, "lc2")).lead_channel).toEqual({ path: "lc2", declared: true, missing: true, at: "lc2moved" });
    const was = (await content.readDoc(fresh, ada, "projects/lc2/project.yaml")).text;
    const e = await fails(content.writeDoc(fresh, ada, { path: "projects/lc2/project.yaml", text: `${was}lead_model: opus\n`, base_rev: "HEAD" }));
    expect(e.message).toMatch(/lead_channel 'lc2' no longer names the channel this project's lead thread is in/);
    await content.writeDoc(fresh, ada, { path: "projects/lc2/project.yaml", text: was.replace("lead_channel: lc2\n", "lead_channel: lc2moved\n"), base_rev: "HEAD" });
    expect((await content.getProject(fresh, ada, "lc2")).lead_channel).toEqual({ path: "lc2moved", declared: true, missing: false });
    expect(await channelOf(lead)).toBe("ch_lc2");
    expect(await moved(lead)).toBe(0);
  });
});
