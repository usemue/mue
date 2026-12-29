// The Slack adapter (ADR 0016) end to end, in this process, against test/slack-mock.ts: a Mue server listening for real
// (Slack posts its events to it), apps created from their manifests and installed through OAuth, a person linked with
// "Sign in with Slack", a standing lead's home channel (#mue-dev) and its mentions elsewhere, a kind's instances one
// per Slack thread (#mue-temp) over Socket Mode, echo suppression, a rate limit that holds one channel only, and a DM
// assistant (ADR 0026): each person's direct messages to a `dm` app, their own instance.
// These tests share their setup in order: run the whole file.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { SlackAdapter } from "../src/connectors/slack/adapter.ts";
import { signSlack } from "../src/connectors/slack/slack.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { ConnectorCore, listConnectors } from "../src/server/connectors.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { setupPrompt } from "../src/server/install.ts";
import * as secrets from "../src/server/secrets.ts";
import { systemNotice } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSlackMock, type SlackMock } from "./slack-mock.ts";

let env: TestEnv;
let ada: Actor;
let bea: Actor;
let core: ConnectorCore;
let slack: SlackAdapter;
let mock: SlackMock;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let refresh: string;

const until = async <T>(what: string, fn: () => Promise<T> | T, ms = 8_000): Promise<NonNullable<T>> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};
const settle = () => Bun.sleep(400);
const leadPosts = async (slug: string) => env.sql<{ body: string; author_id: string | null; via: string | null; trust: string }[]>`
  select m.body, m.author_id, m.via, m.trust from messages m join projects p on p.lead_thread_id = m.thread_id
  where p.slug = ${slug} and m.kind = 'post' order by m.created_at, m.id`;
const bot = (app: string) => mock.app(app)!.bot_user;
const secretJson = async (name: string) => JSON.parse((await secrets.serverSecret(env.ctx, name)) ?? "{}");
const setupOf = async (app: string) => (await listConnectors(env.ctx, ada, core)).find((c) => c.name === "slack")!.apps.find((a) => a.name === app)!.setup!;
const claude = () => env.actor("claude");

/** A browser signed in to Mue as `who`, with its cookies, following redirects between Mue and Slack by hand. */
function browser(token: string) {
  const jar = new Map<string, string>();
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    for (let hop = 0; ; hop++) {
      const mue = url.startsWith(base);
      const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
      const r = await fetch(url, {
        ...init, redirect: "manual",
        headers: mue ? { authorization: `Bearer ${token}`, "content-type": "application/json", origin: base, ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) } : {},
      });
      if (mue) for (const c of r.headers.getSetCookie()) {
        const [k, v] = c.split(";")[0]!.split("=");
        if (v) jar.set(k!, v);
        else jar.delete(k!);
      }
      const to = r.headers.get("location");
      if (!to || hop > 5 || to.startsWith("/link?")) return r;
      url = new URL(to, url).toString();
      init = {};
    }
  };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  mock = startSlackMock();
  mock.users.set("UBEA", "Bea");
  mock.users.set("UDAN", "Dan");
  core = new ConnectorCore(env.ctx);
  slack = new SlackAdapter(env.ctx, core, { api: mock.api, authorize: mock.authorize, signIn: mock.signInUrl });
  const app = buildApp(env.ctx, { connectors: core, slack });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  base = `http://127.0.0.1:${server.port}`;
  env.ctx.publicUrl = base;
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/bea.yaml": "id: mb_cbea\nname: Bea\nkind: human\nrole: member\n",
    "people/members/dan.yaml": "id: mb_cdan\nname: Dan\nkind: human\nrole: member\n",
    "channels/build/channel.yaml": "schema: 1\nid: ch_cbuild\ntitle: Build\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\naccess:\n  grants:\n    read: [role:member, kind:agent]\n    post: [member:bea, member:claude, member:ada]\n",
    "secrets.yaml": "slack-config: { description: config token }\nslack-dev: { description: mue-dev app }\nslack-impl: { description: implementer app }\nslack-pa: { description: assistant app }\n",
    "ops/connectors.yaml": "slack:\n  config_token: slack-config\n  apps:\n"
      + "    mue-dev:\n      project: mue-dev\n      home_channel: CDEV\n      secret: slack-dev\n"
      + "    implementer:\n      kind: implementer\n      secret: slack-impl\n      watched_channels:\n        CTEMP: {}\n"
      + "    assistant:\n      kind: assistant\n      dm: true\n      secret: slack-pa\n",
  }, "slack test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const snap = await active(env.ctx);
  bea = { memberId: snap.byHandle.get("bea")!, sessionKind: "browser" };
  await content.createProject(env.ctx, ada, { slug: "mue-dev", goal: "Develop Mue.", lead: "claude", lead_channel: "build" });
  await content.createProject(env.ctx, ada, { slug: "implementer", goal: "Implement requests.", lead: "claude", lead_channel: "build" });
  await content.editProject(env.ctx, ada, "implementer", { set: {}, kind: true });
  await content.createProject(env.ctx, ada, { slug: "assistant", goal: "Assist one person.", lead: "claude", lead_channel: "build" });
  await content.editProject(env.ctx, ada, "assistant", { set: {}, kind: true });
  await env.sql`insert into hosts (member_id, adverts) values (${snap.byHandle.get("claude")!}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})`;
  refresh = mock.configRefreshToken();
  await secrets.setSecret(env.ctx, ada, "slack-config", refresh);
  await slack.start();
});

afterAll(async () => {
  slack.stop();
  server.stop(true);
  mock.stop();
  await env.close();
});

describe("HTTP Mode: set up from Ops", () => {
  test("each app is created from its manifest with the configuration token, rotated and stored at once", async () => {
    for (const name of ["mue-dev", "implementer"]) {
      const a = mock.app(name)!;
      const m = a.manifests[0] as any;
      expect(m.settings.event_subscriptions.request_url).toBe(`${base}/connectors/slack/events/${name}`);
      expect(m.settings.socket_mode_enabled).toBe(false);
      expect(m.oauth_config.scopes.bot).toEqual(expect.arrayContaining(["app_mentions:read", "channels:history", "chat:write", "reactions:write", "users:read", "commands"]));
      expect(m.oauth_config.scopes.user).toEqual(["openid"]);
      expect(m.oauth_config.redirect_urls).toEqual([`${base}/connectors/slack/oauth/${name}`, `${base}/connectors/slack/link/callback`]);
      expect(m.features.slash_commands[0]).toMatchObject({ command: "/mue", url: `${base}/connectors/slack/events/${name}` });
      expect(await secretJson(name === "mue-dev" ? "slack-dev" : "slack-impl")).toMatchObject({ app_id: a.app_id, client_id: a.client_id, client_secret: a.client_secret, signing_secret: a.signing_secret });
    }
    // One rotation served both apps (its token was held); the spent refresh token was replaced before anything else.
    expect(mock.calls.filter((c) => c.method === "tooling.tokens.rotate")).toHaveLength(1);
    expect((await secretJson("slack-config")).refresh_token).not.toBe(refresh);
    // Ops and `mue connectors`: created, and one link to install it.
    const s = await setupOf("mue-dev");
    expect(s.state).toBe("needs_install");
    expect(s.steps.map((x) => [x.step, x.done])).toEqual([["create", true], ["install", false], ["socket", false], ["link", false]]);
    expect(s.steps[1]!.url).toStartWith(mock.authorize);
  });

  test("one click installs each app: Slack's OAuth redirect comes back to Mue, which keeps the bot token", async () => {
    for (const name of ["mue-dev", "implementer"]) {
      const r = await browser("none")((await setupOf(name)).steps[1]!.url!);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain(`@${name} is installed`);
      expect((await secretJson(name === "mue-dev" ? "slack-dev" : "slack-impl")).bot_token).toBe(mock.app(name)!.bot_token);
      expect((await setupOf(name)).state).toBe("ready");
    }
    // A forged or replayed install state changes nothing.
    const bad = await fetch(`${base}/connectors/slack/oauth/mue-dev?code=x&state=mue-dev.1.abc`);
    expect(bad.status).toBe(400);
  });

  test("events are taken only signed by the app's own signing secret; Slack's url_verification is answered", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "ch4ll" });
    const ok = await fetch(`${base}/connectors/slack/events/mue-dev`, { method: "POST", headers: { "content-type": "application/json", ...signSlack(mock.app("mue-dev")!.signing_secret, body) }, body });
    expect(await ok.json()).toEqual({ challenge: "ch4ll" });
    // Another app's secret, an old timestamp, no signature: refused.
    const other = await fetch(`${base}/connectors/slack/events/mue-dev`, { method: "POST", headers: { "content-type": "application/json", ...signSlack(mock.app("implementer")!.signing_secret, body) }, body });
    const stale = await fetch(`${base}/connectors/slack/events/mue-dev`, { method: "POST", headers: { "content-type": "application/json", ...signSlack(mock.app("mue-dev")!.signing_secret, body, Math.floor(Date.now() / 1000) - 600) }, body });
    const none = await fetch(`${base}/connectors/slack/events/mue-dev`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect([other.status, stale.status, none.status]).toEqual([401, 401, 401]);
  });

  test("/mue link, then Sign in with Slack in the same browser, links Bea's Slack account", async () => {
    const said = await mock.slash("mue-dev", "UBEA", "link");
    const url = /(http\S+\/link\?code=\S+)/.exec(said)![1]!;
    const go = browser(await createSession(env.ctx, bea.memberId, "browser"));
    const claim = await go(`${base}/v1/links`, { method: "POST", body: JSON.stringify({ code: new URL(url).searchParams.get("code") }) });
    expect(claim.status).toBe(200);
    mock.signInAs("UBEA");
    const done = await go(`${base}/connectors/slack/link`);
    expect(done.headers.get("location") ?? "").toBe("/link?result=linked");
    expect(await mock.slash("mue-dev", "UBEA", "")).toContain("linked to @bea");
    await slack.sync();
    expect((await setupOf("mue-dev")).steps.find((x) => x.step === "link")).toMatchObject({ done: true });
  });
});

describe("#mue-dev: a standing lead", () => {
  test("its home channel mirrors in (Dan, unlinked, as context; Bea as herself) and the lead's replies go back; our own posts never come in", async () => {
    mock.say({ channel: "CDEV", user: "UDAN", text: "hello from dan" });
    mock.say({ channel: "CDEV", user: "UBEA", text: "please look at the deploy" });
    await until("both in the lead thread", async () => (await leadPosts("mue-dev")).some((p) => p.body === "please look at the deploy"));
    const posts = await leadPosts("mue-dev");
    expect(posts.find((p) => p.body.includes("hello from dan"))).toMatchObject({ author_id: null, trust: "untrusted" });
    expect(posts.find((p) => p.body === "please look at the deploy")).toMatchObject({ author_id: bea.memberId, via: "slack" });
    await core.drain("slack");
    await content.leadMessage(env.ctx, claude(), "mue-dev", "Looking at the **deploy**");
    await core.drain("slack");
    const out = mock.thread("CDEV").filter((m) => m.bot_id);
    expect(out.map((m) => m.text)).toEqual(["Looking at the *deploy*"]);
    expect(out[0]!.thread_ts).toBeUndefined();
    // Slack sends our post back as an event: it is not taken in, and nothing goes out twice.
    await settle();
    expect((await leadPosts("mue-dev")).filter((p) => p.body.includes("Looking at"))).toHaveLength(1);
    await core.drain("slack");
    expect(mock.thread("CDEV").filter((m) => m.bot_id)).toHaveLength(1);
  });

  test("@mue-dev elsewhere, from Bea: the reaction, a one-line reference in #mue-dev, and the mention with its thread reach the lead", async () => {
    const root = mock.say({ channel: "CGEN", user: "UDAN", text: "the build is red again" });
    const ask = mock.say({ channel: "CGEN", user: "UBEA", thread_ts: root, text: `<@${bot("mue-dev")}> can you look?` });
    await until("the reaction", () => mock.reactions.find((r) => r.channel === "CGEN" && r.ts === ask && r.name === "eyes"));
    const ref = await until("the reference", () => mock.thread("CDEV").find((m) => m.bot_id && m.text.includes("can you look?")));
    expect(ref.text).toStartWith(":eyes: Bea asked <https://mock.slack.test/archives/CGEN/p");
    expect(ref.text.split("\n")).toHaveLength(1);
    const posts = await leadPosts("mue-dev");
    expect(posts.find((p) => p.body.includes("Dan: the build is red again"))).toMatchObject({ trust: "untrusted" });
    expect(posts.find((p) => p.body.startsWith("can you look?"))).toMatchObject({ author_id: bea.memberId, via: "slack" });
    expect(posts.find((p) => p.body.startsWith("can you look?"))!.body).toContain("Asked in https://mock.slack.test/archives/CGEN/p");
    // The lead's answer lands in #mue-dev, beneath the reference; nothing goes back into the other channel.
    await content.leadMessage(env.ctx, claude(), "mue-dev", "On the red build");
    await core.drain("slack");
    expect(mock.thread("CDEV").at(-1)!.text).toBe("On the red build");
    expect(mock.messages.filter((m) => m.channel === "CGEN" && m.bot_id)).toHaveLength(0);
  });

  test("@mue-dev elsewhere, from Dan (unlinked): only the private link prompt; nothing reaches the lead or #mue-dev", async () => {
    const before = { posts: (await leadPosts("mue-dev")).length, home: mock.thread("CDEV").length, reactions: mock.reactions.length };
    mock.say({ channel: "CGEN", user: "UDAN", text: `<@${bot("mue-dev")}> what is up` });
    const prompt = await until("the link prompt", () => mock.messages.find((m) => m.ephemeral_to === "UDAN" && m.channel === "CGEN"));
    expect(prompt.text).toContain(`${base}/link?code=`);
    await settle();
    expect({ posts: (await leadPosts("mue-dev")).length, home: mock.thread("CDEV").length, reactions: mock.reactions.length }).toEqual(before);
  });
});

describe("Socket Mode: #mue-temp, a lead kind", () => {
  test("an app_token moves the app to Socket Mode: its manifest is updated and it connects out", async () => {
    const token = mock.makeAppToken("implementer");
    await secrets.setSecret(env.ctx, ada, "slack-impl", JSON.stringify({ ...(await secretJson("slack-impl")), app_token: token }));
    await slack.sync();
    await until("connected", () => mock.connected("implementer"));
    const a = mock.app("implementer")!;
    expect(a.manifests).toHaveLength(2);
    expect((a.manifests[1] as any).settings).toMatchObject({ socket_mode_enabled: true });
    expect(a.request_url).toBeUndefined();
    expect((await setupOf("implementer")).steps.find((x) => x.step === "socket")).toMatchObject({ done: true });
  });

  let root = "";
  let slug = "";
  test("a mention starts one instance in its Slack thread, which then mirrors both ways", async () => {
    const pre = mock.say({ channel: "CTEAM", user: "UDAN", text: "we need a widget" });
    root = pre;
    mock.say({ channel: "CTEAM", user: "UBEA", thread_ts: pre, text: `<@${bot("implementer")}> build it, please` });
    await until("On it", () => mock.thread("CTEAM", root).find((m) => m.bot_id && m.text.startsWith("On it:")));
    slug = (await env.sql`select p.slug from connector_threads ct join projects p on p.id = ct.project_id where ct.channel = 'CTEAM'`)[0]!["slug"] as string;
    expect(slug).toStartWith("implementer-");
    const posts = await leadPosts(slug);
    expect(posts.find((p) => p.body.includes("Dan: we need a widget"))).toMatchObject({ trust: "untrusted" });
    mock.say({ channel: "CTEAM", user: "UBEA", thread_ts: root, text: "make it blue" });
    await until("the reply", async () => (await leadPosts(slug)).some((p) => p.body === "make it blue" && p.via === "slack"));
    await core.drain("slack");
    await content.leadMessage(env.ctx, claude(), slug, "Blue widget plan");
    await core.drain("slack");
    expect(mock.thread("CTEAM", root).at(-1)).toMatchObject({ text: "Blue widget plan", thread_ts: root });
  });

  test("a new thread in a watched channel starts one without a mention; /mue answers over the socket too", async () => {
    const t = mock.say({ channel: "CTEMP", user: "UBEA", text: "an idea for a feature" });
    await until("On it", () => mock.thread("CTEMP", t).find((m) => m.bot_id && m.text.startsWith("On it:")));
    expect(await mock.slash("implementer", "UBEA", "link")).toContain("linked to @bea");
  });

  test("a dropped connection comes back, and events keep flowing", async () => {
    mock.disconnect();
    await until("reconnected", () => mock.connected("implementer"), 10_000);
    mock.say({ channel: "CTEAM", user: "UBEA", thread_ts: root, text: "still there?" });
    await until("after reconnecting", async () => (await leadPosts(slug)).some((p) => p.body === "still there?"));
  });

  test("once concluded, its thread takes nothing more", async () => {
    await content.concludeProject(env.ctx, ada, slug, { summary: "done" });
    const n = (await leadPosts(slug)).length;
    mock.say({ channel: "CTEAM", user: "UBEA", thread_ts: root, text: `<@${bot("implementer")}> one more thing` });
    await until("told privately", () => mock.messages.find((m) => m.ephemeral_to === "UBEA" && m.channel === "CTEAM" && m.text.includes("ended")));
    expect((await leadPosts(slug)).length).toBe(n);
  });
});

describe("rate limits", () => {
  test("a 429 on #mue-dev holds that channel only: another channel's post goes on, and the held one goes out once after Retry-After", async () => {
    await core.drain("slack");
    const t = mock.say({ channel: "CTEMP", user: "UBEA", text: "another idea" });
    await until("On it", () => mock.thread("CTEMP", t).find((m) => m.bot_id && m.text.startsWith("On it:")));
    const inst = (await env.sql`select p.slug from connector_threads ct join projects p on p.id = ct.project_id where ct.thread = ${t}`)[0]!["slug"] as string;
    mock.rateLimit("CDEV", 1, 1);
    await content.leadMessage(env.ctx, claude(), "mue-dev", "held back");
    await content.leadMessage(env.ctx, claude(), inst, "goes on");
    await content.leadMessage(env.ctx, claude(), "mue-dev", "held second");
    await core.drain("slack");
    expect(mock.thread("CTEMP", t).at(-1)!.text).toBe("goes on");
    expect(mock.thread("CDEV").some((m) => m.text === "held back")).toBe(false);
    // Sent again too soon: the adapter waits without asking Slack.
    await core.drain("slack");
    expect(mock.thread("CDEV").some((m) => m.text === "held back")).toBe(false);
    await Bun.sleep(1_100);
    await core.drain("slack");
    await core.drain("slack");
    // Once each, in the order they were written.
    expect(mock.thread("CDEV").filter((m) => m.text.startsWith("held")).map((m) => m.text)).toEqual(["held back", "held second"]);
    expect(mock.thread("CTEMP", t).filter((m) => m.text === "goes on")).toHaveLength(1);
  });
});

describe("DMs: a personal assistant (ADR 0026)", () => {
  test("only a dm app's manifest takes direct messages: message.im, im:history and the App Home messages tab", async () => {
    const m = mock.app("assistant")!.manifests[0] as any;
    expect(m.settings.event_subscriptions.bot_events).toContain("message.im");
    expect(m.oauth_config.scopes.bot).toEqual(expect.arrayContaining(["im:history", "chat:write"]));
    expect(m.oauth_config.scopes.bot).not.toContain("im:write");
    expect(m.features.app_home).toEqual({ messages_tab_enabled: true, messages_tab_read_only_enabled: false });
    for (const name of ["mue-dev", "implementer"]) {
      const o = mock.app(name)!.manifests.at(-1) as any;
      expect(o.settings.event_subscriptions.bot_events).not.toContain("message.im");
      expect(o.oauth_config.scopes.bot).not.toContain("im:history");
      expect(o.features.app_home).toBeUndefined();
    }
    // Its install asks for the DM scope too.
    const url = (await setupOf("assistant")).steps[1]!.url!;
    expect(new URL(url).searchParams.get("scope")!.split(",")).toContain("im:history");
    expect(await (await browser("none")(url)).text()).toContain("@assistant is installed");
  });

  let channel = "";
  let slug = "";
  const live = async () => (await env.sql<{ slug: string }[]>`
    select p.slug from connector_threads ct join projects p on p.id = ct.project_id where ct.channel = ${channel} and not p.paused`)[0]?.slug;

  test("Bea's first DM starts her instance; a later DM and a reply in a DM thread go to it; the lead answers at the DM's top level", async () => {
    const first = mock.dm("assistant", "UBEA", "Plan my week");
    channel = first.channel;
    const onIt = await until("On it", () => mock.thread(channel).find((m) => m.bot_id && m.text.startsWith("On it:")));
    expect(onIt.thread_ts).toBeUndefined();
    slug = (await live())!;
    expect(slug).toStartWith("assistant-");
    mock.dm("assistant", "UBEA", "Also Friday");
    mock.dm("assistant", "UBEA", "in a thread", first.ts);
    await until("both in", async () => (await leadPosts(slug)).some((p) => p.body === "in a thread"));
    expect((await leadPosts(slug)).filter((p) => p.via === "slack").map((p) => p.body)).toEqual(["Also Friday", "in a thread"]);
    await core.drain("slack");
    await content.leadMessage(env.ctx, claude(), slug, "Here is your **week**");
    await core.drain("slack");
    const out = mock.thread(channel).filter((m) => m.bot_id).at(-1)!;
    expect(out).toMatchObject({ text: "Here is your *week*" });
    expect(out.thread_ts).toBeUndefined();
  });

  test("Dan, unlinked, gets the private link prompt in his DM; nothing starts", async () => {
    const d = mock.dm("assistant", "UDAN", "hello?");
    const prompt = await until("the link prompt", () => mock.messages.find((m) => m.app === "assistant" && m.channel === d.channel));
    // An ordinary message: it is private already, and still there when he comes back.
    expect(prompt.ephemeral_to).toBeUndefined();
    expect(prompt.text).toContain(`${base}/link?code=`);
    expect(await env.sql`select 1 from connector_threads where channel = ${d.channel}`).toHaveLength(0);
  });

  test("a DM to an app without dm is ignored", async () => {
    const d = mock.dm("implementer", "UBEA", "are you there?");
    await settle();
    expect(await env.sql`select 1 from connector_threads where channel = ${d.channel}`).toHaveLength(0);
    expect(mock.messages.filter((m) => m.channel === d.channel && m.app)).toHaveLength(0);
  });

  test("/mue help mentions /mue new; /mue new in the DM concludes her instance, and her next DM starts a new one", async () => {
    expect(await mock.slash("assistant", "UBEA", "help", channel)).toContain("Message @assistant directly");
    expect(await mock.slash("assistant", "UBEA", "new", "CTEMP")).toContain("none running here");
    // Slack hands `/mue` to the app installed last, whichever DM it is typed in: another app ends it just the same.
    expect(await mock.slash("mue-dev", "UBEA", "help")).toContain("Message @assistant directly");
    expect(await mock.slash("mue-dev", "UBEA", "new", channel)).toContain("Concluded");
    expect((await env.sql`select concluded_at from projects where slug = ${slug}`)[0]!["concluded_at"]).not.toBeNull();
    const ons = mock.thread(channel).filter((m) => m.bot_id && m.text.startsWith("On it:")).length;
    mock.dm("assistant", "UBEA", "A new week");
    await until("a second On it", () => mock.thread(channel).filter((m) => m.bot_id && m.text.startsWith("On it:")).length > ons);
    const next = (await live())!;
    expect(next).not.toBe(slug);
    expect((await leadPosts(slug)).some((p) => p.body.includes("A new week"))).toBe(false);
  });

  test("a system notice reaches the DM as Mue's own words", async () => {
    const next = (await live())!;
    const [p] = await env.sql`select lead_thread_id from projects where slug = ${next}`;
    await env.sql.begin((t) => systemNotice(t as never, p!["lead_thread_id"], "Your machine has been **offline** since <yesterday>"));
    await core.drain("slack");
    const out = mock.thread(channel).filter((m) => m.bot_id).at(-1)!;
    expect(out).toMatchObject({ app: "assistant", text: "*Mue:* Your machine has been *offline* since &lt;yesterday&gt;" });
    expect(out.thread_ts).toBeUndefined();
  });

  test("with own agents on, the first DM gives the setup prompt in a block to copy, with no secret in it", async () => {
    const files = (await active(env.ctx)).files;
    const d = await createDraft(env.ctx, ada.memberId, {
      "ops/installation.yaml": `${files["ops/installation.yaml"]!.trimEnd()}\nown_agents: { kinds: [assistant] }\n`,
      "channels/build/channel.yaml": files["channels/build/channel.yaml"]!.replace("read: [", "read: [role:member, ").replace("post: [", "post: [role:member, "),
    }, "own agents");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    await mock.slash("assistant", "UBEA", "new", channel);
    mock.dm("assistant", "UBEA", "Plan my month");
    const said = await until("the prompt", () => mock.thread(channel).find((m) => m.bot_id && m.text.includes("@bea-agent")));
    expect(said.text).toContain(`\`\`\`\n${setupPrompt(base)}\n\`\`\``);
    expect(said.text).toContain(`${base}/agent`);
    expect(said.text).not.toMatch(/ticket|code=/);
    const back = await createDraft(env.ctx, ada.memberId, { "ops/installation.yaml": files["ops/installation.yaml"]!, "channels/build/channel.yaml": files["channels/build/channel.yaml"]! }, "back");
    await mergeDraft(env.ctx, ada, back.id, back.version, back.diff_hash);
  });

  test("turning dm on for an app Slack already has updates its manifest", async () => {
    const before = mock.app("implementer")!.manifests.length;
    const files = (await active(env.ctx)).files;
    const d = await createDraft(env.ctx, ada.memberId, {
      "ops/connectors.yaml": files["ops/connectors.yaml"]!.replace("      kind: implementer\n", "      kind: implementer\n      dm: true\n"),
    }, "implementer takes DMs");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    await slack.sync();
    const a = mock.app("implementer")!;
    expect(a.manifests).toHaveLength(before + 1);
    expect((a.manifests.at(-1) as any).settings.event_subscriptions.bot_events).toContain("message.im");
    // Slack grants the new scope on an install again: the install step says so, with its link, until it is done.
    const step = async () => (await setupOf("implementer")).steps[1]!;
    expect(await step()).toMatchObject({ done: false, detail: expect.stringContaining("Install it again: direct messages need") });
    expect(await (await browser("none")((await step()).url!)).text()).toContain("@implementer is installed");
    expect(await step()).toMatchObject({ done: true });
    expect((await secretJson("slack-impl")).scope).toContain("im:history");
  });
});
