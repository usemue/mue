// Central inbound routing end to end (ADR 0021) through the SES mock: exact, pattern and catch-all precedence on real
// deliveries, senders per route, unrouted mail rejected, the sending address (the one a thread was mailed at, else the
// channel's primary, else 409), token matches only while the address routes to the thread's channel, the explainer,
// and `per_address_minute` counted per route as well as per address.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { replyToken } from "../src/domain/email.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft as configDraft, mergeDraft } from "../src/server/config.ts";
import * as email from "../src/server/email.ts";
import { derivedKey } from "../src/server/secrets.ts";
import { getThread, postRoot } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSesMock, type SesMock } from "./ses-mock.ts";

let env: TestEnv;
let mock: SesMock;
let ada: Actor;
const TABLE = "ops/email/mue.example.yaml";
const ROUTES = [
  "routes:",
  "  - { address: support, channel: general, display_name: Support desk }",
  "  - { address: help, channel: general }",
  "  - { pattern: 'dev*', channel: dev }",
  "  - { pattern: 'dev-*-alerts', channel: routines }",
  "  - { pattern: 'shop*', channel: routines/scout, senders: [acme.example] }",
  "  - { pattern: 'spray*', channel: dev }",
  "catch_all: ops",
  "",
].join("\n");

const code = (e: unknown) => (e instanceof Problem ? `${e.status} ${e.code}` : String(e));
let n = 0;
const mail = (to: string, o: { from?: string; subject?: string; extra?: string } = {}) =>
  `From: ${o.from ?? `sender${++n}@customer.example`}\r\nTo: ${to}\r\nSubject: ${o.subject ?? `Mail ${n}`}\r\nMessage-ID: <m${n}-${Date.now()}@customer.example>\r\n${o.extra ?? ""}\r\nHello\r\n`;
const receive = (raw: string, recipients: string[]) => email.snsPost(env.ctx, mock.deliver(raw, { recipients }).body);
const channelOfThread = async (id: string) => (await active(env.ctx)).channels.get((await getThread(env.sql, id)).channel_id)!.path;
const reconfigure = async (changes: Record<string, string | null>) => {
  const d = await configDraft(env.ctx, env.snap.byHandle.get("ada")!, changes, "routes");
  await mergeDraft(env.ctx, env.actor("ada"), d.id, d.version, d.diff_hash);
};

beforeAll(async () => {
  env = await testEnv();
  mock = startSesMock();
  env.ctx.emailOptions = mock.providerOptions();
  const files = (await active(env.ctx)).files;
  await reconfigure({
    "ops/email.yaml": `${mock.emailYaml()}limits: { per_address_minute: 6 }\n`,
    [TABLE]: ROUTES,
    "channels/general/channel.yaml": `${files["channels/general/channel.yaml"]}access:\n  grants:\n    send: [member:ada]\n`,
    "channels/dev/channel.yaml": `${files["channels/dev/channel.yaml"]}access:\n  grants:\n    send: [member:ada]\n`,
  });
  ada = env.actor("ada");
});
afterAll(async () => {
  await email.sendSoon(env.ctx);
  await mock.stop();
  await env.close();
});

describe("precedence on delivered mail", () => {
  test("exact, then the longest literal pattern, then the catch-all", async () => {
    const at = async (local: string) => {
      const r = await receive(mail(`${local}@in.mue.example`), [`${local}@in.mue.example`]);
      expect(r.disposition).toBe("posted");
      return channelOfThread(r.thread!);
    };
    expect(await at("support")).toBe("general");
    expect(await at("devops")).toBe("dev");
    expect(await at("dev-db-alerts")).toBe("routines");
    expect(await at("random")).toBe("ops");
  });

  test("senders are per route: another domain is quarantined on that route only", async () => {
    expect((await receive(mail("shop1@in.mue.example"), ["shop1@in.mue.example"])).disposition).toBe("quarantined");
    const ok = await receive(mail("shop2@in.mue.example", { from: "buyer@acme.example" }), ["shop2@in.mue.example"]);
    expect(await channelOfThread(ok.thread!)).toBe("routines/scout");
  });

  test("mail to several routed addresses posts once, to the first in envelope order", async () => {
    const r = await receive(mail("help@in.mue.example"), ["random2@in.mue.example", "help@in.mue.example"]);
    expect(await channelOfThread(r.thread!)).toBe("ops");
  });
});

describe("the sending address", () => {
  test("a reply goes from the address the thread was mailed at, named by its route", async () => {
    const r = await receive(mail("devteam@in.mue.example", { from: "dora@customer.example" }), ["devteam@in.mue.example"]);
    const d = await email.createDraft(env.ctx, ada, r.thread!, { body: "On it." });
    const [row] = await env.sql<{ address: string }[]>`select address from email_outbound where id = ${d.id}`;
    expect(row!.address).toBe("devteam");
    await email.sendDraft(env.ctx, ada, d.id, { revision: d.revision });
    const [sent] = await env.sql<{ from_header: string; reply_to: string | null }[]>`select from_header, reply_to from email_outbound where id = ${d.id}`;
    expect(sent!.from_header).toBe("devteam@in.mue.example");
    // E6: no Reply-To; an answer comes back to the From address.
    expect(sent!.reply_to).toBeNull();
  });

  test("a new outbound thread uses the channel's first exact route, with its display name", async () => {
    const th = await postRoot(env.ctx, ada, "general", { title: "Outreach", body: "Mail Olga." });
    const d = await email.createDraft(env.ctx, ada, th.id, { to: ["olga@customer.example"], subject: "Hi", body: "Hello Olga." });
    await email.sendDraft(env.ctx, ada, d.id, { revision: d.revision, allow_new_recipients: true });
    const [sent] = await env.sql<{ address: string; from_header: string }[]>`select address, from_header from email_outbound where id = ${d.id}`;
    expect(sent).toEqual({ address: "support", from_header: '"Support desk" <support@in.mue.example>' });
  });

  test("a channel with only a pattern or the catch-all cannot start one: 409 no_email_address", async () => {
    const th = await postRoot(env.ctx, ada, "dev", { title: "Outreach from dev", body: "Mail Pat." });
    expect(await email.createDraft(env.ctx, ada, th.id, { to: ["pat@customer.example"], subject: "Hi", body: "Hello." }).then(() => "ok", code)).toBe("409 no_email_address");
    expect((await email.threadEmail(env.ctx, await active(env.ctx), ada, th, (await active(env.ctx)).channels.get(th.channel_id)!))).toBeNull();
  });
});

describe("routes as they are now", () => {
  test("a token or header match counts only while the address routes to the thread's channel", async () => {
    const first = await receive(mail("devwork@in.mue.example", { from: "ivy@customer.example" }), ["devwork@in.mue.example"]);
    const token = replyToken(derivedKey(env.ctx, "mue-email-reply-v1"), first.thread!, "devwork");
    const again = await receive(mail(`devwork+${token}@in.mue.example`, { from: "ivy@customer.example" }), [`devwork+${token}@in.mue.example`]);
    expect(again.thread).toBe(first.thread);
    // dev* now lands in #general: the same token reaches a new thread there, never the #dev one.
    await reconfigure({ [TABLE]: ROUTES.replace("{ pattern: 'dev*', channel: dev }", "{ pattern: 'dev*', channel: general }") });
    const moved = await receive(mail(`devwork+${token}@in.mue.example`, { from: "ivy@customer.example" }), [`devwork+${token}@in.mue.example`]);
    expect(moved.thread).not.toBe(first.thread);
    expect(await channelOfThread(moved.thread!)).toBe("general");
    // And a draft on the #dev thread can no longer go from devwork.
    expect(await email.createDraft(env.ctx, ada, first.thread!, { body: "Reply." }).then(() => "ok", code)).toBe("409 no_email_address");
    await reconfigure({ [TABLE]: ROUTES });
  });

  test("without a catch-all, unrouted mail is rejected (no route for …), posts nothing, and shows in the receipts", async () => {
    await reconfigure({ [TABLE]: ROUTES.replace("catch_all: ops\n", "") });
    const r = await receive(mail("nobody@in.mue.example"), ["nobody+x@in.mue.example"]);
    expect(r).toMatchObject({ disposition: "rejected", thread: null });
    const s = await email.emailStatus(env.ctx, ada);
    expect(s.quarantine!.recent[0]).toMatchObject({ disposition: "rejected", reason: "no route for nobody@in.mue.example" });
    await reconfigure({ [TABLE]: ROUTES });
  });
});

describe("explaining a route (mue email route, Ops → Email)", () => {
  test("the route, why, and the routes it beat", async () => {
    const r = await email.explainRoute(env.ctx, ada, "Dev-DB-Alerts@in.mue.example");
    expect(r).toMatchObject({ address: "dev-db-alerts@in.mue.example", outcome: "posted", route: { kind: "pattern", match: "dev-*-alerts", channel: "routines", at: "routes[3]", file: TABLE } });
    expect(r.why).toMatch(/longest literal part/);
    expect(r.beaten.map((b) => [b.match, b.why])).toEqual([["dev*", "'dev-*-alerts' has a longer literal part"], ["*", "the catch-all comes last"]]);
    expect((await email.explainRoute(env.ctx, ada, "support")).route).toMatchObject({ kind: "exact", channel: "general" });
    expect((await email.explainRoute(env.ctx, ada, "support+abc@in.mue.example")).address).toBe("support@in.mue.example");
    expect((await email.explainRoute(env.ctx, ada, "someone@else.example")).outcome).toBe("not_here");
    expect(await email.explainRoute(env.ctx, ada, "").then(() => "ok", code)).toBe("422 missing_address");
  });

  test("a route to a channel the viewer cannot read is shown without its pattern or channel", async () => {
    const files = (await active(env.ctx)).files;
    await reconfigure({ "channels/routines/channel.yaml": files["channels/routines/channel.yaml"]!.replace("  grants:\n", "  grants:\n    read: [member:ada]\n") });
    const claude: Actor = { memberId: (await active(env.ctx)).byHandle.get("claude")!, sessionKind: "cli" };
    const r = await email.explainRoute(env.ctx, claude, "dev-db-alerts");
    expect(r.route).toEqual({ kind: "pattern", match: null, at: null, file: null, channel: null });
    const s = await email.emailStatus(env.ctx, claude);
    expect(s.domains[0]!.routes.some((x) => x.channel === "routines")).toBe(false);
    await reconfigure({ "channels/routines/channel.yaml": files["channels/routines/channel.yaml"]! });
  });

  test("no why names a hidden winner, its pattern or its literal length", async () => {
    const files = (await active(env.ctx)).files;
    await reconfigure({
      "channels/routines/channel.yaml": files["channels/routines/channel.yaml"]!.replace("  grants:\n", "  grants:\n    read: [member:ada]\n"),
      [TABLE]: ROUTES.replace("catch_all: ops", "  - { pattern: 'secret-*', channel: routines }\n  - { pattern: '*-x', channel: dev }\ncatch_all: ops"),
    });
    const claude: Actor = { memberId: (await active(env.ctx)).byHandle.get("claude")!, sessionKind: "cli" };
    const r = await email.explainRoute(env.ctx, claude, "secret-x");
    expect(r.route).toEqual({ kind: "pattern", match: null, at: null, file: null, channel: null });
    expect(r.beaten.map((b) => [b.match, b.why])).toEqual([["*-x", "a route with a longer literal part comes first"], ["*", "the catch-all comes last"]]);
    // The address is the viewer's own input; nothing else says the hidden pattern, its literal part or its length (7).
    const { address: _, ...said } = r;
    expect(JSON.stringify(said)).not.toMatch(/secret|routines/);
    expect([r.why, ...r.beaten.map((b) => b.why)].join(" ")).not.toMatch(/\d/);
    // Ada reads routines: she is told it all.
    const a = await email.explainRoute(env.ctx, ada, "secret-x");
    expect([a.route?.match, a.why, a.beaten[0]!.why]).toEqual(["secret-*", "no exact address, and the longest literal part (7) of the patterns that match", "'secret-*' has a longer literal part"]);
    await reconfigure({ "channels/routines/channel.yaml": files["channels/routines/channel.yaml"]!, [TABLE]: ROUTES });
  });
});

describe("limits per route", () => {
  test("a pattern cannot be sprayed across addresses to dodge per_address_minute", async () => {
    // spray* takes 6 a minute here, whatever addresses they go to.
    const results = [];
    for (let i = 0; i < 7; i++) results.push(await receive(mail(`spray${i}@in.mue.example`), [`spray${i}@in.mue.example`]));
    expect(results.map((r) => r.disposition)).toEqual(["posted", "posted", "posted", "posted", "posted", "posted", "deferred"]);
    // A distinct exact address is not held up by the pattern's slots.
    expect((await receive(mail("help@in.mue.example"), ["help@in.mue.example"])).disposition).toBe("posted");
  });
});
