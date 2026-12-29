// Two throwaway Mue servers for the walk app's end-to-end run (e2e/run.sh): the real Mue app on two ports, each
// with its own database in one throwaway Postgres cluster (apps/mue's testkit), seeded with a project Alice owns
// and a lead that posts. A control port lets the run mint cli-login tickets, make the lead post, stop and start a
// server, and read what reached Mue. Run from apps/mue (its node_modules).
import { writeFileSync } from "node:fs";
import type { Server } from "bun";
import { issueTicket } from "../../mue/src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../../mue/src/server/config.ts";
import * as content from "../../mue/src/server/content.ts";
import { buildApp } from "../../mue/src/server/http.ts";
import * as w from "../../mue/src/server/work.ts";
import { stopTestCluster, testEnv, type TestEnv } from "../../mue/src/testkit.ts";

process.env["MUE_LOG"] = "0";
const out = process.env["MUE_E2E_FILE"];
if (!out) throw new Error("MUE_E2E_FILE is not set");

const TEMPLATE = "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n";
const LEADS = "schema: 1\nid: ch_leads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";

interface Instance { name: string; env: TestEnv; app: ReturnType<typeof buildApp>; server: Server<undefined> | null; port: number; slug: string; leadThread: string }

async function instance(name: string, slug: string, title: string): Promise<Instance> {
  const env = await testEnv("alice");
  const alice = env.actor("alice");
  const snap0 = await active(env.ctx);
  const d = await createDraft(env.ctx, alice.memberId, {
    "channels/leads/channel.yaml": LEADS,
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": TEMPLATE,
  }, "walk e2e");
  await mergeDraft(env.ctx, { memberId: alice.memberId, sessionKind: "cli" }, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
  await content.writeDoc(env.ctx, alice, { path: `projects/${slug}/project.yaml`, text: `title: ${title}\nowner: alice\ngoal: Test the walk app.\nlead: claude\n` });
  const p = await content.getProject(env.ctx, alice, slug);
  const app = buildApp(env.ctx);
  const inst: Instance = { name, env, app, server: null, port: 0, slug, leadThread: p.lead_thread! };
  start(inst);
  return inst;
}

function start(i: Instance) {
  i.server = Bun.serve({ port: i.port, hostname: "127.0.0.1", fetch: (req) => i.app.fetch(req) });
  i.port = i.server.port!;
}

/** The lead (agent `claude`) posts in its lead thread. */
async function leadPost(i: Instance, body: string): Promise<string> {
  const claude = i.env.snap.byHandle.get("claude")!;
  return (await w.reply(i.env.ctx, { memberId: claude, sessionKind: "cli" }, i.leadThread, body)).id;
}

const servers = new Map<string, Instance>();
servers.set("alpha", await instance("alpha", "walk", "Walk app"));
servers.set("beta", await instance("beta", "ops", "Ops"));

const json = (body: unknown, status = 200) => Response.json(body, { status });
const control = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const [, verb, name] = new URL(req.url).pathname.split("/");
    if (verb === "quit") {
      setTimeout(shutdown, 50);
      return json({ ok: true });
    }
    const i = servers.get(name ?? "");
    if (!i) return json({ error: "no such server" }, 404);
    const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
    try {
      switch (`${req.method} ${verb}`) {
        case "GET info":
          return json({ url: `http://127.0.0.1:${i.port}`, slug: i.slug, lead_thread: i.leadThread });
        case "POST ticket":
          return json({ ticket: await issueTicket(i.env.ctx, "cli-login", i.env.snap.byHandle.get("alice")!, null) });
        case "POST post":
          return json({ id: await leadPost(i, String(body["body"])) });
        case "POST stop":
          i.server?.stop(true);
          i.server = null;
          return json({ ok: true });
        case "POST start":
          if (!i.server) start(i);
          return json({ ok: true });
        case "GET messages": {
          const handles = new Map([...i.env.snap.byHandle].map(([h, id]) => [id, h]));
          const rows = await i.env.sql<{ id: string; kind: string; body: string; author_id: string | null }[]>`
            select id, kind, body, author_id from messages where thread_id = ${i.leadThread} order by id`;
          return json(rows.map((m) => ({ id: m.id, kind: m.kind, body: m.body, author: m.author_id ? handles.get(m.author_id) ?? null : null })));
        }
        case "POST revoke": // Alice revokes the phone on this server's Sessions page
          await i.env.sql`update sessions set revoked_at = now() where device = ${String(body["device"])} and revoked_at is null`;
          return json({ ok: true });
        case "GET sessions":
          return json(await i.env.sql`select kind, device from sessions where revoked_at is null order by created_at`);
      }
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
    return json({ error: "no such route" }, 404);
  },
});

async function shutdown() {
  control.stop(true);
  for (const i of servers.values()) {
    i.server?.stop(true);
    await i.env.close();
  }
  stopTestCluster();
  process.exit(0);
}
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void shutdown());

writeFileSync(out, JSON.stringify({ control: `http://127.0.0.1:${control.port}` }));
console.log(`walk e2e servers ready: control on ${control.port}, alpha on ${servers.get("alpha")!.port}, beta on ${servers.get("beta")!.port}`);
