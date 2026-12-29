// The Slack adapter's setup and posting states (ADR 0016), against test/slack-mock.ts: a configuration token stored
// after the config is merged still creates the apps; Slack's request-URL check is answered before an app has its
// signing secret; an app that cannot post (not installed, its token refused) records its posts as failed, with why,
// and never holds the outbox; a refused configuration token is never taken for a refused bot token; a post Slack
// refuses holds or fails that post only, never the other apps; event bodies are capped as they stream.
// These tests share their setup in order: run the whole file.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { SlackAdapter } from "../src/connectors/slack/adapter.ts";
import { signSlack } from "../src/connectors/slack/slack.ts";
import { createDraft, mergeDraft } from "../src/server/config.ts";
import { ConnectorCore, listConnectors } from "../src/server/connectors.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import * as secrets from "../src/server/secrets.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSlackMock, type SlackMock } from "./slack-mock.ts";

let env: TestEnv;
let ada: Actor;
let core: ConnectorCore;
let slack: SlackAdapter;
let mock: SlackMock;
let app: ReturnType<typeof buildApp>;
let server: ReturnType<typeof Bun.serve>;
let base: string;

const claude = () => env.actor("claude");
const secretJson = async (name: string) => JSON.parse((await secrets.serverSecret(env.ctx, name)) ?? "{}");
const connector = async () => (await listConnectors(env.ctx, ada, core)).find((c) => c.name === "slack")!;
const setupOf = async (name: string) => (await connector()).apps.find((a) => a.name === name)!.setup!;
const events = (name: string, body: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/connectors/slack/events/${name}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
/** The outbox's record of a post: its error when it failed. */
const outOf = async (body: string) => (await env.sql<{ error: string | null }[]>`
  select o.error from connector_messages o join messages m on m.id = o.message_id where o.connector = 'slack' and o.direction = 'out' and m.body = ${body}`)[0];
const heldLine = async () => (await env.sql<{ body: string }[]>`
  select m.body from connector_held h join messages m on m.id = h.message_id where h.connector = 'slack' order by h.xid, h.event_id`).map((r) => r.body);
const install = async (name: string) => {
  const r = await fetch((await setupOf(name)).steps[1]!.url!, { redirect: "manual" });
  const back = await fetch(r.headers.get("location")!);
  expect(await back.text()).toContain(`@${name} is installed`);
};

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  mock = startSlackMock();
  core = new ConnectorCore(env.ctx);
  slack = new SlackAdapter(env.ctx, core, { api: mock.api, authorize: mock.authorize, signIn: mock.signInUrl });
  app = buildApp(env.ctx, { connectors: core, slack });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  base = `http://127.0.0.1:${server.port}`;
  env.ctx.publicUrl = base;
  const d = await createDraft(env.ctx, ada.memberId, {
    "channels/build/channel.yaml": "schema: 1\nid: ch_cbuild\ntitle: Build\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\naccess:\n  grants:\n    read: [role:member, kind:agent]\n    post: [member:claude, member:ada]\n",
    "secrets.yaml": "slack-config: { description: config token }\nslack-dev: { description: mue-dev app }\nslack-ops: { description: ops-lead app }\n",
    "ops/connectors.yaml": "slack:\n  config_token: slack-config\n  apps:\n"
      + "    mue-dev:\n      project: mue-dev\n      home_channel: CDEV\n      secret: slack-dev\n"
      + "    ops-lead:\n      project: ops-lead\n      home_channel: COPS\n      secret: slack-ops\n",
  }, "slack setup test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  for (const slug of ["mue-dev", "ops-lead"]) await content.createProject(env.ctx, ada, { slug, goal: `Run ${slug}.`, lead: "claude", lead_channel: "build" });
  // The configuration token is not stored yet: the order docs/integrations.md gives (config first, then `mue secret-set`).
  await slack.start();
});

afterAll(async () => {
  slack.stop();
  server.stop(true);
  mock.stop();
  await env.close();
});

describe("before the configuration token", () => {
  test("the apps wait for it, and say so", async () => {
    for (const name of ["mue-dev", "ops-lead"]) expect((await setupOf(name)).state).toBe("needs_app");
    expect(mock.calls.filter((c) => c.method === "apps.manifest.create")).toHaveLength(0);
    expect(core.has("slack")).toBe(true);
  });

  test("an app with no signing secret yet answers Slack's unsigned request-URL check, and nothing else", async () => {
    const check = await events("mue-dev", JSON.stringify({ type: "url_verification", challenge: "ch4ll" }));
    expect(check.status).toBe(200);
    expect(await check.json()).toEqual({ challenge: "ch4ll" });
    const event = await events("mue-dev", JSON.stringify({ type: "event_callback", team_id: mock.team, event: { type: "message", channel: "CDEV", user: "U1", text: "hi", ts: "1.1" } }));
    expect(event.status).toBe(401);
    const command = await events("mue-dev", "command=%2Fmue&text=link", { "content-type": "application/x-www-form-urlencoded" });
    expect(command.status).toBe(401);
    // An app Mue does not have answers nothing.
    expect((await events("nope", JSON.stringify({ type: "url_verification", challenge: "x" }))).status).toBe(401);
  });
});

describe("the configuration token, stored after the config", () => {
  test("the next sync creates every app waiting for it", async () => {
    await secrets.setSecret(env.ctx, ada, "slack-config", mock.configRefreshToken());
    await slack.sync();
    const created = mock.calls.filter((c) => c.method === "apps.manifest.create").map((c) => JSON.parse(c.args["manifest"]!).features.bot_user.display_name);
    expect(created.sort()).toEqual(["mue-dev", "ops-lead"]);
    for (const name of ["mue-dev", "ops-lead"]) expect((await setupOf(name)).state).toBe("needs_install");
    expect(await secretJson("slack-dev")).toMatchObject({ client_id: mock.app("mue-dev")!.client_id, signing_secret: mock.app("mue-dev")!.signing_secret });
    // Once it has its secret, an unsigned check is refused like anything else.
    expect((await events("mue-dev", JSON.stringify({ type: "url_verification", challenge: "x" }))).status).toBe(401);
    // Another sync creates nothing more.
    await slack.sync();
    expect(mock.calls.filter((c) => c.method === "apps.manifest.create")).toHaveLength(2);
  });
});

describe("an app that cannot post", () => {
  test("not installed: its posts are recorded as failed, with why, and never hold the cursor or another app's posts", async () => {
    await install("mue-dev");
    await core.drain("slack");
    await content.leadMessage(env.ctx, claude(), "ops-lead", "to an app nobody installed");
    await content.leadMessage(env.ctx, claude(), "mue-dev", "to an installed app");
    await core.drain("slack");
    expect(mock.thread("CDEV").map((m) => m.text)).toEqual(["to an installed app"]);
    expect((await outOf("to an app nobody installed"))!.error).toContain("@ops-lead is not installed in Slack yet");
    expect((await connector()).last_send_error).toMatchObject({ error: expect.stringContaining("@ops-lead is not installed") });
    expect(await env.sql`select 1 from connector_held where connector = 'slack'`).toHaveLength(0);
    const [cur] = await env.sql<{ behind: number }[]>`
      select count(*)::int behind from events e, connectors c where c.name = 'slack' and (e.xid, e.id) > (c.cursor_xid, c.cursor_id)`;
    expect(cur!.behind).toBe(0);
  });

  test("its token refused at start (revoked, uninstalled): the same, and Ops shows it with a new install link", async () => {
    await secrets.setSecret(env.ctx, ada, "slack-dev", JSON.stringify({ ...(await secretJson("slack-dev")), bot_token: "xoxb-revoked" }));
    await slack.sync();
    const s = await setupOf("mue-dev");
    expect(s).toMatchObject({ state: "needs_install", error: "Slack refused its bot token (invalid_auth): install it again" });
    expect(s.steps[1]).toMatchObject({ step: "install", done: false, detail: expect.stringContaining("refused its bot token (invalid_auth)"), url: expect.stringContaining(mock.authorize) });
    // Not retried: a refused token is a state of the app, not a failure that passes.
    const tests = () => mock.calls.filter((c) => c.method === "auth.test").length;
    const before = tests();
    await slack.sync();
    expect(tests()).toBe(before);
    await content.leadMessage(env.ctx, claude(), "mue-dev", "after the revoke");
    await core.drain("slack");
    expect((await outOf("after the revoke"))!.error).toContain("Slack refused its bot token (invalid_auth)");
    expect(await env.sql`select 1 from connector_held where connector = 'slack'`).toHaveLength(0);
    // Installed again: it posts again.
    await install("mue-dev");
    await content.leadMessage(env.ctx, claude(), "mue-dev", "installed again");
    await core.drain("slack");
    expect(mock.thread("CDEV").at(-1)!.text).toBe("installed again");
  });

  test("its token refused on a post (revoked while running): that post fails with Slack's answer, and the app shows it", async () => {
    mock.app("mue-dev")!.bot_token = "xoxb-rotated-elsewhere";
    await content.leadMessage(env.ctx, claude(), "mue-dev", "revoked while running");
    await content.leadMessage(env.ctx, claude(), "mue-dev", "and the next one");
    await core.drain("slack");
    expect((await outOf("revoked while running"))!.error).toBe("invalid_auth");
    expect((await outOf("and the next one"))!.error).toContain("Slack refused its bot token (invalid_auth)");
    expect(await setupOf("mue-dev")).toMatchObject({ state: "needs_install", error: expect.stringContaining("invalid_auth") });
    // Only the first asked Slack: the next was failed by the app's state.
    expect(mock.calls.filter((c) => c.method === "chat.postMessage" && c.args["text"] === "and the next one")).toHaveLength(0);
    expect(await env.sql`select 1 from connector_held where connector = 'slack'`).toHaveLength(0);
  });
});

describe("a refused configuration token is the configuration token's, never the bot's", () => {
  test("refused at apps.manifest.create: the app waits for a new token, saying so; storing one creates it", async () => {
    mock.revokeConfigTokens();
    const d = await createDraft(env.ctx, ada.memberId, {
      "secrets.yaml": "slack-config: { description: config token }\nslack-dev: { description: mue-dev app }\nslack-ops: { description: ops-lead app }\nslack-late: { description: late app }\n",
      "ops/connectors.yaml": "slack:\n  config_token: slack-config\n  apps:\n"
        + "    mue-dev:\n      project: mue-dev\n      home_channel: CDEV\n      secret: slack-dev\n"
        + "    ops-lead:\n      project: ops-lead\n      home_channel: COPS\n      secret: slack-ops\n"
        + "    late:\n      project: late\n      home_channel: CLATE\n      secret: slack-late\n",
    }, "a late app");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    await content.createProject(env.ctx, ada, { slug: "late", goal: "Run late.", lead: "claude", lead_channel: "build" });
    await slack.sync();
    const s = await setupOf("late");
    expect(s).toMatchObject({ state: "needs_app", error: "Slack refused the configuration token (invalid_auth): store a new one" });
    expect(mock.app("late")).toBeUndefined();
    await content.leadMessage(env.ctx, claude(), "late", "before the new token");
    await core.drain("slack");
    expect((await outOf("before the new token"))!.error).toContain("refused the configuration token");
    // Not retried with the same token; a new one creates it.
    const creates = () => mock.calls.filter((c) => c.method === "apps.manifest.create").length;
    const before = creates();
    await slack.sync();
    expect(creates()).toBe(before);
    await secrets.setSecret(env.ctx, ada, "slack-config", mock.configRefreshToken());
    await slack.sync();
    expect(mock.app("late")).toBeDefined();
    expect(await setupOf("late")).toMatchObject({ state: "needs_install" });
    expect((await setupOf("late")).error).toBeUndefined();
  });

  test("refused at apps.manifest.update: an installed app goes on posting with its bot token, Ops shows why, a new token updates it", async () => {
    await install("mue-dev");
    expect((await setupOf("mue-dev")).state).toBe("ready");
    mock.revokeConfigTokens();
    // An app-level token added: its manifest changes (Socket Mode), so Mue updates it, with the refused token.
    await secrets.setSecret(env.ctx, ada, "slack-dev", JSON.stringify({ ...(await secretJson("slack-dev")), app_token: mock.makeAppToken("mue-dev") }));
    await slack.sync();
    const s = await setupOf("mue-dev");
    expect(s.state).not.toBe("needs_install");
    expect(s.error).toBe("Slack refused the configuration token (invalid_auth): store a new one");
    await content.leadMessage(env.ctx, claude(), "mue-dev", "with the bot token still");
    await core.drain("slack");
    expect(mock.thread("CDEV").at(-1)!.text).toBe("with the bot token still");
    expect(await outOf("with the bot token still")).toMatchObject({ error: null });
    // A new configuration token: the update is made in place, and the error goes.
    const updates = () => mock.calls.filter((c) => c.method === "apps.manifest.update").length;
    const before = updates();
    await secrets.setSecret(env.ctx, ada, "slack-config", mock.configRefreshToken());
    await slack.sync();
    expect(updates()).toBe(before + 1);
    expect(mock.app("mue-dev")!.socket_mode).toBe(true);
    expect((await setupOf("mue-dev")).error).toBeUndefined();
  });
});

describe("a post Slack refuses holds or fails that post only", () => {
  test("a permanent refusal (a locked thread): that post is recorded as failed, and another app's later post goes out", async () => {
    await install("ops-lead");
    await core.drain("slack");
    mock.refusePosts("COPS", "restricted_action_thread_locked");
    await content.leadMessage(env.ctx, claude(), "ops-lead", "into a locked thread");
    await content.leadMessage(env.ctx, claude(), "mue-dev", "past the locked one");
    await core.drain("slack");
    expect((await outOf("into a locked thread"))!.error).toBe("restricted_action_thread_locked");
    expect(mock.thread("CDEV").at(-1)!.text).toBe("past the locked one");
    expect(await heldLine()).toEqual([]);
  });

  test("an answer not known here: another app's post goes out, and the stuck post's line waits, backing off, named in Ops", async () => {
    mock.refusePosts("COPS", "some_new_error");
    await content.leadMessage(env.ctx, claude(), "ops-lead", "stuck post");
    await content.leadMessage(env.ctx, claude(), "mue-dev", "past the stuck one");
    await core.drain("slack");
    expect(mock.thread("CDEV").at(-1)!.text).toBe("past the stuck one");
    expect(await outOf("stuck post")).toBeUndefined();
    expect(await heldLine()).toEqual(["stuck post"]);
    const [stuck] = await env.sql<{ id: string }[]>`select id from messages where body = 'stuck post'`;
    expect((await connector()).last_send_error).toMatchObject({ error: expect.stringContaining("some_new_error"), message_id: stuck!.id, held: true });
    // Backing off: the next drain does not ask Slack again; the channel's next post joins the line behind it.
    await content.leadMessage(env.ctx, claude(), "ops-lead", "behind the stuck one");
    await core.drain("slack");
    expect(mock.calls.filter((c) => c.method === "chat.postMessage" && c.args["text"] === "stuck post")).toHaveLength(1);
    expect(await heldLine()).toEqual(["stuck post", "behind the stuck one"]);
    mock.refusePosts("COPS", null);
  });
});

describe("event bodies", () => {
  test("a chunked body with no declared length is refused at 1 MB as it streams, before its signature is checked", async () => {
    let pulled = 0;
    // Endless: had the server read it whole before refusing, it would never answer.
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(64 * 1024).fill(97));
      },
    });
    const r = await app.fetch(new Request(`${base}/connectors/slack/events/mue-dev`, { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" } as RequestInit));
    expect(r.status).toBe(413);
    expect(pulled).toBeLessThan(40);
    // Under the cap it is read and checked as before.
    const ok = JSON.stringify({ type: "url_verification", challenge: "small" });
    expect((await events("mue-dev", ok, signSlack(mock.app("mue-dev")!.signing_secret, ok))).status).toBe(200);
  });
});
