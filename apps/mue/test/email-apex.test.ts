// Email on the apex domain (ADR 0019): `inbound_subdomain: ""` puts channel addresses at `<address>@<domain>` itself,
// for a domain with no MX of its own. Delivery to an exact route and the catch-all, plus-token replies, sending, the
// route explainer and the DNS checklist all use the bare domain; a subdomain of it is not Mue's.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { compile } from "../src/domain/config.ts";
import { replyToken } from "../src/domain/email.ts";
import { routeFor } from "../src/domain/email-routes.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft as configDraft, mergeDraft } from "../src/server/config.ts";
import * as email from "../src/server/email.ts";
import { buildApp } from "../src/server/http.ts";
import { derivedKey } from "../src/server/secrets.ts";
import { getThread } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSesMock, type SesMock } from "./ses-mock.ts";

let env: TestEnv;
let mock: SesMock;
let ada: Actor;
const TABLE = "ops/email/mue.example.yaml";
const ROUTES = "routes:\n  - { address: robin, channel: general, display_name: Robin }\ncatch_all: ops\n";

let n = 0;
const mail = (to: string, o: { from?: string; inReplyTo?: string } = {}) =>
  `From: ${o.from ?? `sender${++n}@customer.example`}\r\nTo: ${to}\r\nSubject: Mail ${n}\r\n${o.inReplyTo ? `In-Reply-To: <${o.inReplyTo}>\r\n` : ""}Message-ID: <apex${n}-${Date.now()}@customer.example>\r\n\r\nHello\r\n`;
const receive = (to: string, o: { from?: string; inReplyTo?: string; also?: string[] } = {}) => email.snsPost(env.ctx, mock.deliver(mail(to, o), { recipients: [...(o.also ?? []), to] }).body);
const channelOfThread = async (id: string) => (await active(env.ctx)).channels.get((await getThread(env.sql, id)).channel_id)!.path;

beforeAll(async () => {
  env = await testEnv();
  mock = startSesMock();
  env.ctx.emailOptions = mock.providerOptions();
  const files = (await active(env.ctx)).files;
  const d = await configDraft(env.ctx, env.snap.byHandle.get("ada")!, {
    "ops/email.yaml": `${mock.emailYaml()}inbound_subdomain: ""\n`,
    [TABLE]: ROUTES,
    "channels/general/channel.yaml": `${files["channels/general/channel.yaml"]}access:\n  grants:\n    send: [member:ada]\n`,
  }, "apex");
  await mergeDraft(env.ctx, env.actor("ada"), d.id, d.version, d.diff_hash);
  ada = env.actor("ada");
});
afterAll(async () => {
  await email.sendSoon(env.ctx);
  await mock.stop();
  await env.close();
});

describe("inbound_subdomain: \"\"", () => {
  test("compiles to the domain itself; omitted stays in.<domain>; a bad non-empty label is still refused", async () => {
    const files = (await active(env.ctx)).files;
    expect((await active(env.ctx)).email).toMatchObject({ domain: "mue.example", inbound: "mue.example" });
    const base = mock.emailYaml();
    expect(compile("cf", { ...files, "ops/email.yaml": base }).email!.inbound).toBe("in.mue.example");
    for (const bad of ["in.box", "-in", "IN_"]) {
      expect(() => compile("cf", { ...files, "ops/email.yaml": `${base}inbound_subdomain: '${bad}'\n` })).toThrow(/inbound_subdomain '.*' is one DNS label, or empty for the domain itself/);
    }
  });

  test("mail to an exact address and to the catch-all lands; a subdomain of the domain is not Mue's", async () => {
    const exact = await receive("robin@mue.example");
    expect(exact.disposition).toBe("posted");
    expect(await channelOfThread(exact.thread!)).toBe("general");
    const other = await receive("anyone@mue.example");
    expect(await channelOfThread(other.thread!)).toBe("ops");
    expect((await receive("robin@in.mue.example")).thread).toBeNull();
    expect((await email.explainRoute(env.ctx, ada, "robin@in.mue.example")).outcome).toBe("not_here");
    expect(await email.explainRoute(env.ctx, ada, "Robin")).toMatchObject({ address: "robin@mue.example", outcome: "posted", route: { kind: "exact", channel: "general" } });
  });

  test("a reply goes from robin@<domain> with no Reply-To; an answer to robin@ threads by its headers, a legacy +token still does", async () => {
    const first = await receive("robin@mue.example", { from: "ivy@customer.example" });
    const d = await email.createDraft(env.ctx, ada, first.thread!, { body: "On it, apex." });
    await email.sendDraft(env.ctx, ada, d.id, { revision: d.revision });
    await email.sendSoon(env.ctx);
    const [sent] = await env.sql<{ from_header: string; reply_to: string | null; message_id_header: string }[]>`select from_header, reply_to, message_id_header from email_outbound where id = ${d.id}`;
    expect(sent!.from_header).toBe('"Robin" <robin@mue.example>');
    expect(sent!.reply_to).toBeNull();
    expect(sent!.message_id_header).not.toContain(d.id);
    const raw = mock.sent.find((s) => s.raw.includes("On it, apex."))!.raw.replace(/\r?\n[ \t]+/g, " ");
    const headers = raw.slice(0, raw.search(/\r?\n\r?\n/));
    expect(headers).toMatch(/^From: Robin <robin@mue\.example>$/m);
    expect(headers).not.toMatch(/^Reply-To:/im);
    expect(headers).not.toContain("+th_");
    expect(headers).toContain(`Message-ID: <${sent!.message_id_header}>`);
    // Ivy answers the From address; her client quotes the Message-ID.
    const again = await receive("robin@mue.example", { from: "ivy@customer.example", inReplyTo: sent!.message_id_header });
    expect(again.thread).toBe(first.thread);
    // Mail sent before this change carried robin+<token>@: an answer to it still lands on the thread.
    const token = replyToken(derivedKey(env.ctx, "mue-email-reply-v1"), first.thread!, "robin");
    const legacy = await receive(`robin+${token}@mue.example`, { from: "ivy@customer.example" });
    expect(legacy.thread).toBe(first.thread);
  });

  test("the DNS checklist puts the inbound MX on the domain itself", async () => {
    const s = await email.emailStatus(env.ctx, ada);
    expect(s).toMatchObject({ domain: "mue.example", inbound: "mue.example" });
    expect(s.dns[0]).toMatchObject({ type: "MX", name: "mue.example" });
    expect(s.domains[0]!.routes.find((r) => r.kind === "exact")!.address).toBe("robin@mue.example");
  });
});

describe("at the apex, the addresses a certificate authority mails to prove control (CA/B BR 3.2.2.4.4)", () => {
  const DCV = ["admin", "administrator", "hostmaster", "postmaster", "webmaster"];
  const CAA = ['0 issue "<ca>; validationmethods=http-01,dns-01,tls-alpn-01"', '0 issuemail ";"'];
  const why = (to: string) => env.sql<{ disposition: string; reason: string; thread_id: string | null }[]>`
    select disposition, reason, thread_id from email_inbound where recipient = ${to} order by created_at desc limit 1`;

  test("mail to them, plus-addressed or not, is rejected with why before any route; the catch-all never gets it", async () => {
    for (const to of [...DCV.map((l) => `${l}@mue.example`), "admin+x@mue.example", "Postmaster@mue.example"]) {
      expect(await receive(to)).toMatchObject({ disposition: "rejected", thread: null });
      const [r] = await why(to);
      expect(r!.reason).toMatch(/@mue\.example is reserved: a certificate authority may mail it to prove control of mue\.example/);
      expect(r!.thread_id).toBeNull();
    }
    // Another recipient that routes does not carry it in: the mail never posts.
    expect(await receive("webmaster@mue.example", { also: ["robin@mue.example"] })).toMatchObject({ disposition: "rejected", thread: null });
    // Exactly the five: a longer local part still takes the catch-all.
    const admins = await receive("admins@mue.example");
    expect(await channelOfThread(admins.thread!)).toBe("ops");
  });

  test("the explainer says why; an exact route for one is refused at the apex", async () => {
    for (const a of ["admin", "postmaster@mue.example", "webmaster+tag@mue.example"]) {
      const r = await email.explainRoute(env.ctx, ada, a);
      expect(r).toMatchObject({ outcome: "rejected", route: null, beaten: [] });
      expect(r.why).toMatch(/is reserved: a certificate authority may mail it to prove control of mue\.example/);
    }
    const files = (await active(env.ctx)).files;
    expect(() => compile("cf", { ...files, [TABLE]: "routes:\n  - { address: robin, channel: general }\n  - { address: postmaster, channel: general }\ncatch_all: ops\n" }))
      .toThrow(/routes\[1\] 'postmaster' is reserved at the domain itself/);
  });

  test("status lists the reservation and a CAA record that keeps email validation off", async () => {
    const s = await email.emailStatus(env.ctx, ada);
    expect(s.reserved).toEqual(DCV);
    expect(s.dns.filter((d) => d.type === "CAA").map(({ name, value }) => ({ name, value }))).toEqual(CAA.map((value) => ({ name: "mue.example", value })));
    // The status states the requirement; which CA issues is the installation's.
    expect(JSON.stringify(s.dns)).not.toContain("letsencrypt");
  });

  test("with the default in. subdomain nothing is reserved: an exact postmaster route compiles and takes the mail", async () => {
    const files = (await active(env.ctx)).files;
    const c = compile("cf", { ...files, "ops/email.yaml": mock.emailYaml(), [TABLE]: "routes:\n  - { address: postmaster, channel: general }\ncatch_all: ops\n" });
    expect(c.email!.inbound).toBe("in.mue.example");
    expect(routeFor(c.email!.routes, "postmaster")!.route).toMatchObject({ kind: "exact", match: "postmaster" });
    expect(routeFor(c.email!.routes, "admin")!.route.kind).toBe("catch_all");
  });

  test("mue email route and mue email status say so (CLI)", async () => {
    const server = Bun.serve({ port: 0, fetch: (req) => buildApp(env.ctx).fetch(req) });
    const home = mkdtempSync(`${tmpdir()}/mue-email-apex-cli-`);
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const mue = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli/main.ts`, ...args], {
        env: { PATH: process.env["PATH"]!, HOME: home, TMPDIR: tmpdir(), MUE_CONFIG_DIR: home, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { out, err, exit };
    };
    try {
      for (const a of ["admin", "postmaster@mue.example"]) {
        const r = await mue("email", "route", a);
        expect(r.exit).toBe(0);
        expect(r.out).toMatch(/@mue\.example: reserved\n.*a certificate authority may mail it to prove control of mue\.example/);
      }
      const st = await mue("email", "status");
      expect(st.exit).toBe(0);
      expect(st.out).toContain("reserved at the domain itself, never routed: admin, administrator, hostmaster, postmaster, webmaster");
      expect(st.out).toContain(`CAA       mue.example`);
      for (const value of CAA) expect(st.out).toContain(value);
    } finally {
      await server.stop(true);
    }
  });
});

describe("a thread mailed at admin@in.<domain> before the move to the apex", () => {
  const config = async (files: Record<string, string>) => {
    const d = await configDraft(env.ctx, env.snap.byHandle.get("ada")!, files, "flip");
    await mergeDraft(env.ctx, env.actor("ada"), d.id, d.version, d.diff_hash);
  };

  test("never mails from admin@<domain>, even though the catch-all now takes its channel", async () => {
    // With in.<domain>, admin is an ordinary address: an exact route to #general that a thread is mailed at.
    await config({ "ops/email.yaml": mock.emailYaml(), [TABLE]: "routes:\n  - { address: robin, channel: general, display_name: Robin }\n  - { address: admin, channel: general }\ncatch_all: ops\n" });
    const first = await receive("admin@in.mue.example", { from: "ivy@customer.example" });
    expect(await channelOfThread(first.thread!)).toBe("general");
    const early = await email.createDraft(env.ctx, ada, first.thread!, { body: "Drafted before the move." });
    expect(early.address).toBe("admin");
    // On the apex admin is reserved, and the catch-all (#general) would otherwise take it.
    await config({ "ops/email.yaml": `${mock.emailYaml()}inbound_subdomain: ""\n`, [TABLE]: "routes:\n  - { address: robin, channel: general, display_name: Robin }\ncatch_all: general\n" });
    await expect(email.sendDraft(env.ctx, ada, early.id, { revision: early.revision })).rejects.toMatchObject({ status: 409, code: "no_email_address" });
    const d = await email.createDraft(env.ctx, ada, first.thread!, { body: "After the move." });
    expect(d.address).toBe("robin");
    await email.sendDraft(env.ctx, ada, d.id, { revision: d.revision });
    const [sent] = await env.sql<{ from_header: string }[]>`select from_header from email_outbound where id = ${d.id}`;
    expect(sent!.from_header).toBe('"Robin" <robin@mue.example>');
    await config({ [TABLE]: ROUTES });
  });
});
