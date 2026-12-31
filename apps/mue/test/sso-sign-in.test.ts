// Signing in with a provider (ADR 0030), through the server's own routes, against a stand-in for Google that signs real tokens:
// what is let in, what links an account, when a session ends, and a terminal signed in from a browser (`mue login`).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Hono } from "hono";
import { createBunWebSocket } from "hono/bun";
import type { Actor } from "../src/domain/access.ts";
import type { Problem } from "../src/domain/problem.ts";
import { signInPath } from "../src/domain/after-sign-in.ts";
import { checkDue, joinHandle, joinName, ownAddress, signInLasts } from "../src/domain/sso.ts";
import { browserCommand, loginUrl } from "../src/cli/login.ts";
import { sha256 } from "../src/domain/ids.ts";
import { authenticate, CODES_PER_MINUTE, createSession, issueLoginCode, issueTicket, issueTicketAs, redeem, redeemCode } from "../src/server/auth.ts";
import { active, createDraft, dropSso, mayApply, mergeDraft, validateBundle } from "../src/server/config.ts";
import { tx } from "../src/server/db.ts";
import { Tailer } from "../src/server/events.ts";
import { buildApp } from "../src/server/http.ts";
import { doctor } from "../src/server/ops.ts";
import { remove, suspend } from "../src/server/people.ts";
import { setSecret } from "../src/server/secrets.ts";
import { FLOW_COOKIE, listIdentities, openRefresh, providerConfig, TRIPS_PER_MINUTE, unlinkIdentity } from "../src/server/sso.ts";
import { checkAccount, sweepAccounts, tryStored, type CheckedAccount } from "../src/server/sso-check.ts";
import { approveSignup, denySignup, freeAddress, join, listSignups, MAX_NEW_PER_HOUR, MAX_OPEN, reopenSignup, requestToJoin } from "../src/server/signups.ts";
import { needsMe, needsMeCount } from "../src/server/views.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { googleMock, type Account, type Twist } from "./support/google-mock.ts";

const CLIENT = { clientId: "123.apps.example.com", clientSecret: "client-secret-1" };
const INSTALLATION = "ops/installation.yaml";
const HOUR = 3_600_000;
let env: TestEnv, ada: Actor, app: Hono, google: Awaited<ReturnType<typeof googleMock>>;
const id = (h: string) => env.snap.byHandle.get(h)!;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as Problem).code ?? String(e));
async function apply(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "sign-in test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}
const person = (h: string, emails: string[] = [], role = "member") => ({ [`people/members/${h}.yaml`]: `id: mb_si${h}\nname: ${h}\nkind: human\nrole: ${role}\nteams: [people]\n${emails.length ? `emails: [${emails.join(", ")}]\n` : ""}` });
const provider = (more = "") => ({ [INSTALLATION]: `${env.snap.files[INSTALLATION]!.replace(/^auth:[\s\S]*/m, "").trimEnd()}\nauth:\n  providers:\n    google:\n      type: google\n      client_id: "${CLIENT.clientId}"\n      client_secret: google-oauth\n${more}` });
let people = 0;
/** A new person, with addresses ending in their own name. */
async function someone(emails: (h: string) => string[] = (h) => [`${h}@acme.example`], role = "member") {
  const h = `p${++people}`;
  await apply(person(h, emails(h), role));
  return h;
}
const work = (h: string, sub = `sub-${h}`): Account => ({ sub, email: `${h}@acme.example`, email_verified: true, hd: "acme.example" });

/** A browser: its cookies, and what it asks. Each is its own client for the rate limits. */
let browsers = 0;
function browser(token?: string) {
  const jar = new Map<string, string>(token ? [["mue_session", token]] : []);
  const from = `198.51.100.${++browsers % 250}.${browsers}`;
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const r = await app.request(`http://test${path}`, { headers: { host: "test", "x-forwarded-for": from, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers } });
    for (const c of r.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c)!;
      if (v && !/max-age=0/i.test(c)) jar.set(k!, v);
      else jar.delete(k!);
    }
    return { status: r.status, to: r.headers.get("location") ?? "", cookies: r.headers.getSetCookie(), text: r.status === 200 ? await r.text() : "" };
  };
  return {
    jar, get,
    session: () => authenticate(env.ctx, jar.get("mue_session")),
    /** The whole trip: off to Google, the account's holder agrees, and back, once more if Mue asks. Where it ends. */
    async signIn(account: Account, o: { query?: string; twist?: Twist } = {}): Promise<{ to: string; asked: URL[] }> {
      const asked: URL[] = [];
      let r = await get(`/auth/google/start${o.query ?? ""}`);
      while (r.to.startsWith("https://accounts.google.com/")) {
        asked.push(new URL(r.to));
        if (asked.length > 3) throw new Error("sent back to Google without end");
        r = await get(`/auth/google/callback${google.consent(r.to, account, o.twist)}`);
      }
      return { to: r.to, asked };
    },
  };
}
/** What each trip had Google ask. */
const prompts = (r: { asked: URL[] }) => r.asked.map((u) => u.searchParams.get("prompt"));
const rowOf = async (sub: string) => (await env.sql<{ id: string; member_id: string; matched_email: string | null; linked_via: string; linked_by: string | null; refresh_token_enc: string | null; refresh_checked_at: Date | null; live: boolean }[]>`
  select id, member_id, matched_email, linked_via, linked_by, refresh_token_enc, refresh_checked_at, revoked_at is null live from member_identities where subject = ${sub}`)[0];

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = { ...env.actor("ada"), sessionKind: "browser" };
  google = await googleMock(CLIENT);
  env.ctx.ssoFetch = google.fetch;
  app = buildApp(env.ctx) as unknown as Hono;
  await apply({ "secrets.yaml": "google-oauth: { delivery: server }\nplain: {}\n", ...provider() });
  await setSecret(env.ctx, ada, "google-oauth", CLIENT.clientSecret);
});
afterAll(() => env.close());
beforeEach(() => void google.calls.splice(0));

describe("signing in", () => {
  test("an address on a person's file links the account, and from then on the account alone counts", async () => {
    const h = await someone(), b = browser();
    const first = await b.signIn(work(h), { query: "?next=/agent/connect%3Fcode%3Dabc" });
    expect(first.to).toBe("/agent/connect?code=abc");
    const q = first.asked[0]!.searchParams;
    expect(Object.fromEntries(["redirect_uri", "response_type", "scope", "access_type", "code_challenge_method", "prompt"].map((k) => [k, q.get(k)])))
      .toEqual({ redirect_uri: "http://test/auth/google/callback", response_type: "code", scope: "openid email profile", access_type: "offline", code_challenge_method: "S256", prompt: null });
    const s = await b.session(), row = (await rowOf(`sub-${h}`))!;
    expect(s.actor).toEqual({ memberId: id(h), sessionKind: "browser", signIn: { identity: row.id, until: null, at: expect.any(Date), session: expect.any(String) } });
    expect(row).toMatchObject({ member_id: id(h), matched_email: `${h}@acme.example`, linked_via: "invite_email", linked_by: null, live: true });
    // The address goes to somebody else: the account stays this person's, whatever it says its address is now.
    await apply(person(h));
    const other = await someone(() => [`${h}@acme.example`]);
    expect((await browser().signIn({ ...work(h), email: "new-name@acme.example" })).to).toBe("/");
    expect((await rowOf(`sub-${h}`))!.member_id).toBe(id(h));
    // And whoever has the address now does not get in as them, nor link it a second time.
    expect((await browser().signIn(work(h, "sub-recycled"))).to).toBe("/?sign_in=address_used");
    expect(await rowOf("sub-recycled")).toBeUndefined();
    expect(await env.sql`select 1 from sessions where member_id = ${id(other)}`).toHaveLength(0);
  });

  test("an address counts only where Google answers for it", async () => {
    const h = await someone((x) => [`${x}@acme.example`, `${x}@gmail.com`]);
    expect(ownAddress({ subject: "s", email: `${h}@gmail.com`, verified: true, tenant: null })).toBe(`${h}@gmail.com`);
    for (const a of [{ ...work(h), hd: undefined }, { ...work(h), email_verified: false }, { ...work(h), email: undefined }, { ...work(h), email: `${h}@gmail.com.evil.example`, hd: "evil.example" }] as Account[]) {
      expect((await browser().signIn(a)).to).toBe("/?sign_in=not_invited");
    }
    expect(await rowOf(`sub-${h}`)).toBeUndefined();
    expect((await browser().signIn({ sub: `sub-${h}`, email: `${h}@GMAIL.com`, email_verified: true })).to).toBe("/");
  });

  test("a forged signature is refused, and so is a token for another trip, client or time", async () => {
    const h = await someone();
    const now = Math.floor(Date.now() / 1000);
    const twists: Record<string, Twist> = {
      "signed by somebody else": { forged: true }, "another trip's nonce": { claims: { nonce: "another" } }, "another client's": { claims: { aud: "other" } },
      "another issuer's": { claims: { iss: "https://evil.example" } }, expired: { claims: { iat: now - 7200, exp: now - 3600 } }, "a code Google refuses": { error: "invalid_grant" },
    };
    for (const [what, twist] of Object.entries(twists)) expect([what, (await browser().signIn(work(h), { twist })).to]).toEqual([what, "/?sign_in=failed"]);
    expect(await rowOf(`sub-${h}`)).toBeUndefined();
    expect((await browser().signIn(work(h))).to).toBe("/");
  });

  test("a provider's configuration is kept for a day, or until its client changes", async () => {
    const config = () => providerConfig(env.ctx, env.snap.sso.get("google")!), first = await config();
    expect(await config()).toBe(first);
    try {
      setSystemTime(Date.now() + 25 * HOUR);
      const next = await config();
      expect(next).not.toBe(first);
      expect(await config()).toBe(next);
      await setSecret(env.ctx, ada, "google-oauth", "client-secret-2");
      expect(await config()).not.toBe(next);
    } finally {
      setSystemTime();
      await setSecret(env.ctx, ada, "google-oauth", CLIENT.clientSecret);
    }
  });

  test("only the browser that set off comes back, once, in time", async () => {
    const h = await someone(), b = browser();
    const off = await b.get("/auth/google/start"), back = `/auth/google/callback${google.consent(off.to, work(h))}`;
    expect(off.cookies[0]).toMatch(/^mue_sign_in=[\w-]+; Max-Age=600; Path=\/auth; HttpOnly; SameSite=Lax$/);
    const cookie = b.jar.get(FLOW_COOKIE)!;
    google.calls.splice(0);
    const expired = async (x: ReturnType<typeof browser>, path: string) => expect((await x.get(path)).to).toBe("/?sign_in=expired");
    await expired(browser(), back);
    const tampered = browser();
    tampered.jar.set(FLOW_COOKIE, `${cookie.slice(0, -2)}${cookie.endsWith("AA") ? "BB" : "AA"}`);
    await expired(tampered, back);
    const wrong = browser();
    wrong.jar.set(FLOW_COOKIE, cookie);
    await expired(wrong, back.replace(/state=[^&]+/, "state=x"));
    // None of these asked Google anything.
    expect(google.calls).toEqual([]);
    expect((await b.get(back)).to).toBe("/");
    await expired(b, back); // its cookie is gone
    const replay = browser();
    replay.jar.set(FLOW_COOKIE, cookie);
    expect((await replay.get(back)).to).toBe("/?sign_in=failed"); // and Google took the code already
    expect((await browser().get("/auth/google/callback?error=access_denied")).to).toBe("/?sign_in=expired");
    const no = browser(), asked = new URL((await no.get("/auth/google/start")).to);
    expect((await no.get(`/auth/google/callback?error=access_denied&iss=https%3A%2F%2Faccounts.google.com&state=${asked.searchParams.get("state")}`)).to).toBe("/?sign_in=cancelled");
  });

  test("the way back is this server's own address, whatever the request says its host is", async () => {
    const r = await browser().get("/auth/google/start?next=/", { host: "evil.example" });
    expect(r.to).toBe("http://test/auth/google/start?next=%2F&home=1");
    const again = await browser().get("/auth/google/start?home=1", { host: "evil.example" });
    expect(new URL(again.to).searchParams.get("redirect_uri")).toBe("http://test/auth/google/callback");
    expect((await browser().get("/auth/nobody/start")).to).toBe("/?sign_in=off");
    expect((await browser().signIn(work("nobody"), { query: "?next=https://evil.example/agent/connect" })).to).toBe("/?sign_in=not_invited");
  });

  test("a suspended person's account does not get in, and links again once they are back", async () => {
    const h = await someone(), b = browser();
    await b.signIn(work(h));
    await suspend(env.ctx, ada, h, true);
    expect(await code(b.session())).toBe("unauthenticated");
    expect((await rowOf(`sub-${h}`))!).toMatchObject({ live: false, refresh_token_enc: null });
    expect((await browser().signIn(work(h))).to).toBe("/?sign_in=suspended");
    await suspend(env.ctx, ada, h, false);
    const back = browser();
    expect((await back.signIn(work(h))).to).toBe("/");
    expect((await back.session()).actor.memberId).toBe(id(h));
    expect((await rowOf(`sub-${h}`))!).toMatchObject({ live: true, matched_email: `${h}@acme.example` });
  });

  test("a try after a refusal asks which account; a first one does not", async () => {
    const h = await someone(), b = browser();
    const from = (to: string) => signInPath("google", new URL(to, "http://test")).replace("/auth/google/start", "");
    const wrong = await b.signIn(work("nobody"), { query: from("/") });
    expect([wrong.to, prompts(wrong)]).toEqual(["/?sign_in=not_invited", [null]]);
    // With no refresh token from Google, the consent trip that follows asks for consent as before.
    const right = await b.signIn(work(h), { query: from(wrong.to), twist: { refresh: null } });
    expect([right.to, prompts(right)]).toEqual(["/", ["select_account", "consent"]]);
  });

  test("trips from one client are limited", async () => {
    const b = browser();
    const seen = new Set<string>();
    for (let i = 0; i <= TRIPS_PER_MINUTE; i++) seen.add((await b.get("/auth/google/start")).to.slice(0, 27));
    expect([...seen]).toEqual(["https://accounts.google.com", "/?sign_in=rate_limited"]);
  });
});

describe("the refresh token", () => {
  test("is kept sealed for its account, and asked for again only when there is none", async () => {
    const h = await someone(), sub = `sub-${h}`;
    expect((await browser().signIn(work(h))).asked).toHaveLength(1);
    const row = (await rowOf(sub))!;
    expect(row.refresh_token_enc).not.toContain("refresh");
    expect(openRefresh(env.ctx, row.id, row.refresh_token_enc!)).toMatch(new RegExp(`^1//refresh-${sub}-`));
    expect(openRefresh(env.ctx, "mi_other", row.refresh_token_enc!)).toBeNull();
    expect(Date.now() - row.refresh_checked_at!.getTime()).toBeLessThan(60_000);
    // Back again: Google gives none, and nothing is asked twice.
    expect((await browser().signIn(work(h))).asked.map((u) => u.searchParams.get("prompt"))).toEqual([null]);
    expect((await rowOf(sub))!.refresh_token_enc).toBe(row.refresh_token_enc);
    // Lost here, while Google thinks we have it: one more trip, with the consent page.
    await env.sql`update member_identities set refresh_token_enc = null where subject = ${sub}`;
    expect((await browser().signIn(work(h))).asked.map((u) => u.searchParams.get("prompt"))).toEqual([null, "consent"]);
    expect((await rowOf(sub))!.refresh_token_enc).not.toBeNull();
  });

  test("a stranger is not asked to consent again, and an account Google never gives one for still gets in", async () => {
    google.consented.add("sub-stranger");
    expect((await browser().signIn({ sub: "sub-stranger", email: "x@acme.example", email_verified: true, hd: "acme.example" })).asked).toHaveLength(1);
    const h = await someone(), b = browser(), r = await b.signIn(work(h), { twist: { refresh: null } });
    expect([r.to, r.asked.length]).toEqual(["/", 2]);
    expect((await rowOf(`sub-${h}`))!.refresh_token_enc).toBeNull();
    expect((await b.session()).actor.signIn).toBeDefined();
  });
});

describe("a login link", () => {
  const outlook = (h: string): Account => ({ sub: `sub-${h}`, email: `${h}@outlook.example`, email_verified: true });
  const link = (h: string) => issueTicket(env.ctx, "login", id(h), ada.memberId);

  test("lets a first account in whatever its address, once", async () => {
    const h = await someone(() => []), t = await link(h);
    // A trip that fails leaves the link good.
    expect((await browser().signIn(outlook(h), { query: `?t=${t}`, twist: { forged: true } })).to).toBe("/?sign_in=failed");
    expect((await browser().signIn(outlook(h), { query: `?t=${t}` })).to).toBe("/");
    expect((await rowOf(`sub-${h}`))!).toMatchObject({ member_id: id(h), matched_email: null, linked_via: "invite_link", linked_by: ada.memberId });
    expect((await browser().signIn({ ...outlook(h), sub: "sub-second" }, { query: `?t=${t}` })).to).toBe("/?sign_in=link_invalid");
    expect((await browser().signIn(outlook(h))).to).toBe("/"); // known from now on
    expect(await code(redeem(env.ctx, t, ["login"], "browser", null))).toBe("ticket_invalid"); // one ticket, both forms
  });

  test("a second account needs its address on the file as well", async () => {
    const h = await someone(() => []);
    await browser().signIn(outlook(h), { query: `?t=${await link(h)}` });
    const second: Account = { sub: `sub2-${h}`, email: `${h}@contractors.example`, email_verified: true };
    const t = await link(h);
    expect((await browser().signIn(second, { query: `?t=${t}` })).to).toBe("/?sign_in=needs_address");
    await apply(person(h, [`${h}@contractors.example`]));
    // Not one Google answers for, so still not without the link.
    expect((await browser().signIn(second)).to).toBe("/?sign_in=not_invited");
    expect((await browser().signIn(second, { query: `?t=${t}` })).to).toBe("/");
    expect((await rowOf(second.sub))!.matched_email).toBe(`${h}@contractors.example`);
  });

  test("a link admins make for themselves invites nobody: the address must be on their file", async () => {
    const h = await someone(() => [], "admin");
    const { ticket } = await issueTicketAs(env.ctx, { memberId: id(h), sessionKind: "browser" }, "login", h);
    expect((await browser().signIn(outlook(h), { query: `?t=${ticket}` })).to).toBe("/?sign_in=needs_address");
    await apply(person(h, [`${h}@outlook.example`], "admin"));
    expect((await browser().signIn(outlook(h), { query: `?t=${ticket}` })).to).toBe("/");
  });

  test("never takes an account that is another member's, linked or by its address", async () => {
    const [h, other, third] = [await someone(), await someone(), await someone()];
    await browser().signIn(work(h));
    for (const who of [work(h), work(third)]) expect((await browser().signIn(who, { query: `?t=${await link(other)}` })).to).toBe("/?sign_in=linked_elsewhere");
    expect((await rowOf(`sub-${h}`))!.member_id).toBe(id(h));
    expect(await rowOf(`sub-${third}`)).toBeUndefined();
    // Google asks which account each time, so the same link opened again can bring the right one.
    const b = browser(), query = `?t=${await link(other)}`;
    const wrong = await b.signIn(work(h), { query });
    expect([wrong.to, prompts(wrong)]).toEqual(["/?sign_in=linked_elsewhere", ["select_account"]]);
    const right = await b.signIn(work(other), { query, twist: { refresh: null } });
    expect([right.to, prompts(right)]).toEqual(["/", ["select_account", "consent"]]);
  });

  test("an account made anew under a used address gets in with one, and the address stays used", async () => {
    const h = await someone();
    await browser().signIn(work(h));
    await unlinkIdentity(env.ctx, ada, (await rowOf(`sub-${h}`))!.id);
    expect((await browser().signIn(work(h, `again-${h}`))).to).toBe("/?sign_in=address_used");
    expect((await browser().signIn(work(h, `again-${h}`), { query: `?t=${await link(h)}` })).to).toBe("/");
    expect((await rowOf(`again-${h}`))!.matched_email).toBeNull();
  });

  test("uses up the account's own address before it is on the file, so nobody who has it next gets in as them", async () => {
    // As now, and as linked by a server that recorded nothing: refused at once, and recorded when its person is next here.
    for (const before of [false, true]) {
      const h = await someone(() => []);
      expect((await browser().signIn(work(h), { query: `?t=${await link(h)}` })).to).toBe("/");
      expect((await rowOf(`sub-${h}`))!.matched_email).toBe(`${h}@acme.example`);
      if (before) await env.sql`update member_identities set matched_email = null where subject = ${`sub-${h}`}`;
      await apply(person(h, [`${h}@acme.example`]));
      expect((await browser().signIn(work(h, `next-${h}`))).to).toBe("/?sign_in=address_used");
      expect(await rowOf(`next-${h}`)).toBeUndefined();
      expect((await browser().signIn(work(h))).to).toBe("/");
      expect((await rowOf(`sub-${h}`))!.matched_email).toBe(`${h}@acme.example`);
    }
  });

  test("linking again under another address frees neither the one used before nor the new one", async () => {
    const h = await someone(), renamed = { ...work(h), email: `new-${h}@acme.example` };
    await browser().signIn(work(h));
    await unlinkIdentity(env.ctx, ada, (await rowOf(`sub-${h}`))!.id);
    expect((await browser().signIn(renamed, { query: `?t=${await link(h)}` })).to).toBe("/");
    await apply(person(h, [`${h}@acme.example`, renamed.email!]));
    for (const next of [work(h, `next-${h}`), { ...renamed, sub: `next-${h}` }]) expect([next.email, (await browser().signIn(next)).to]).toEqual([next.email, "/?sign_in=address_used"]);
    expect(await rowOf(`next-${h}`)).toBeUndefined();
  });

  test("an invite and a ticket say both forms of it", async () => {
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const post = async (path: string, body: object) => (await app.request(`http://test${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).json() as Promise<any>;
    const r = await post("/v1/people/invite", { handle: "invitee", name: "Invitee" });
    env.snap = await active(env.ctx);
    expect(r.sign_in).toEqual([{ provider: "google", title: "Google", url: `http://test/auth/google/start?t=${r.url.split("t=")[1]}` }]);
    expect((await browser().signIn(outlook("invitee"), { query: new URL(r.sign_in[0].url).search })).to).toBe("/");
    expect((await post("/v1/auth/tickets", { purpose: "login", handle: "invitee" })).sign_in).toHaveLength(1);
    expect((await post("/v1/auth/tickets", { purpose: "login", handle: "claude" })).sign_in).toBeUndefined();
  });
});

describe("linking and unlinking", () => {
  test("signed in, a person links an account whose address is on their file, and stays in their session", async () => {
    const h = await someone((x) => [`${x}@acme.example`, `${x}@gmail.com`]), token = await createSession(env.ctx, id(h), "browser"), b = browser(token);
    const linked = await b.signIn(work(h), { query: "?link=1" });
    expect([linked.to, prompts(linked)]).toEqual(["/settings?sign_in=linked", ["select_account"]]);
    expect(b.jar.get("mue_session")).toBe(token);
    expect((await rowOf(`sub-${h}`))!).toMatchObject({ linked_via: "self", linked_by: id(h) });
    expect((await b.signIn({ sub: `gm-${h}`, email: `${h}@gmail.com`, email_verified: true }, { query: "?link=1" })).to).toBe("/settings?sign_in=linked");
    // Not their own Gmail, which would outlive their job; nor somebody else's.
    expect((await b.signIn({ sub: "gm-own", email: `own-${h}@gmail.com`, email_verified: true }, { query: "?link=1" })).to).toBe("/settings?sign_in=not_invited");
    const other = await someone();
    expect((await b.signIn(work(other), { query: "?link=1" })).to).toBe("/settings?sign_in=linked_elsewhere");
    expect((await browser().get("/auth/google/start?link=1")).to).toBe("/settings?sign_in=sign_in_first");
    // Signed out, or somebody else, by the time they are back.
    const off = await b.get("/auth/google/start?link=1");
    b.jar.set("mue_session", await createSession(env.ctx, id(other), "browser"));
    expect((await b.get(`/auth/google/callback${google.consent(off.to, work(other))}`)).to).toBe("/settings?sign_in=sign_in_first");
  });

  test("your own, or anyone's for an admin and an owner's for an owner, from their own session", async () => {
    const h = await someone(), boss = await someone(undefined, "admin");
    await browser().signIn(work(h));
    const at = (who: string, more: Partial<Actor> = {}): Actor => ({ memberId: id(who), sessionKind: "browser", ...more });
    const [mine] = await listIdentities(env.ctx, at(h));
    expect(mine).toEqual({ id: (await rowOf(`sub-${h}`))!.id, provider: "google", title: "Google", email: `${h}@acme.example`, tenant: "acme.example", linked_via: "invite_email", linked_at: expect.any(Date), last_sign_in_at: expect.any(Date) });
    expect(await listIdentities(env.ctx, at(boss), `@${h}`)).toEqual([mine!]);
    expect(await code(listIdentities(env.ctx, at(h), boss))).toBe("forbidden");
    expect(await code(listIdentities(env.ctx, at(boss), "ada"))).toBe("forbidden");
    for (const a of [at(await someone()), at(h, { sessionKind: "claim", claimId: "cl_x" }), at(boss, { sessionKind: "cli", leadSession: true })]) expect(await code(unlinkIdentity(env.ctx, a, mine!.id))).toBe("not_found");
    expect((await unlinkIdentity(env.ctx, at(boss), mine!.id)).sessions).toBe(1);
    expect(await code(unlinkIdentity(env.ctx, at(h), mine!.id))).toBe("not_found");
  });

  test("unlinking ends every session the account began, terminals and unused tickets included, and nothing else", async () => {
    const h = await someone(), b = browser();
    await b.signIn(work(h));
    const { actor } = await b.session(), passkey = await createSession(env.ctx, id(h), "browser");
    const used = await redeem(env.ctx, (await issueTicketAs(env.ctx, actor, "cli-login", h)).ticket, ["cli-login"], "cli", null);
    const unused = (await issueTicketAs(env.ctx, actor, "cli-login", h)).ticket;
    const row = (await rowOf(`sub-${h}`))!;
    await unlinkIdentity(env.ctx, actor, row.id);
    for (const t of [b.jar.get("mue_session"), used.token]) expect(await code(authenticate(env.ctx, t))).toBe("unauthenticated");
    expect(await code(redeem(env.ctx, unused, ["cli-login"], "cli", null))).toBe("ticket_invalid");
    // A request that was let in before the unlink makes no ticket after it.
    expect(await code(issueTicketAs(env.ctx, actor, "cli-login", h))).toBe("unauthenticated");
    expect(await code(issueLoginCode(env.ctx, actor, sha256("v")))).toBe("unauthenticated");
    expect((await authenticate(env.ctx, passkey)).actor.memberId).toBe(id(h));
    expect((await rowOf(`sub-${h}`))!).toMatchObject({ live: false, refresh_token_enc: null, matched_email: `${h}@acme.example` });
  });
});

/** Google gives no refresh token, also when asked for consent: nothing checks this account. */
const UNCHECKED = { twist: { refresh: null } };
describe("a session nothing checks ends 24 hours after the sign-in", () => {
  const endOf = async (token: string) => (await env.sql<{ at: Date | null }[]>`select reauth_at at from sessions where token_hash = ${sha256(token)}`)[0]!.at;

  test("a day, or less when reauth_after is, never more; one that is checked has no end but reauth_after", async () => {
    expect([null, 2 * HOUR, 7 * 24 * HOUR].map((reauthAfterMs) => signInLasts({ reauthAfterMs }, false)! / HOUR)).toEqual([24, 2, 24]);
    expect([null, 2 * HOUR, 7 * 24 * HOUR].map((reauthAfterMs) => signInLasts({ reauthAfterMs }, true))).toEqual([null, 2 * HOUR, 7 * 24 * HOUR]);
    const h = await someone(), b = browser();
    await b.signIn(work(h), UNCHECKED);
    const token = b.jar.get("mue_session")!, end = (await endOf(token))!.getTime() - Date.now();
    expect(end > 23.9 * HOUR && end <= 24 * HOUR).toBe(true);
    await apply(provider("      reauth_after: 2h\n"));
    const short = browser();
    await short.signIn(work(h));
    expect((await endOf(short.jar.get("mue_session")!))!.getTime() - Date.now()).toBeLessThanOrEqual(2 * HOUR);
    await apply(provider());
  });

  test("use does not move it, and past it the session and its tickets are over", async () => {
    const h = await someone(), b = browser();
    await b.signIn(work(h), UNCHECKED);
    const token = b.jar.get("mue_session")!, end = await endOf(token);
    await env.sql`update sessions set expires_at = now() + interval '1 day' where token_hash = ${sha256(token)}`;
    const s = await authenticate(env.ctx, token);
    expect([s.extended, (await endOf(token))!.getTime()]).toEqual([true, end!.getTime()]);
    const { ticket } = await issueTicketAs(env.ctx, s.actor, "cli-login", h);
    await env.sql`update sessions set reauth_at = now() - interval '1 second' where token_hash = ${sha256(token)}`;
    await env.sql`update enrolment_tickets set reauth_at = now() - interval '1 second' where token_hash = ${sha256(ticket)}`;
    expect(await code(authenticate(env.ctx, token))).toBe("unauthenticated");
    expect(await code(redeem(env.ctx, ticket, ["cli-login"], "cli", null))).toBe("ticket_invalid");
  });

  test("a terminal signed in from it ends with it; one from a passkey session, or for somebody else, does not", async () => {
    const h = await someone(undefined, "admin"), b = browser();
    await b.signIn(work(h), UNCHECKED);
    const { actor } = await b.session(), end = await endOf(b.jar.get("mue_session")!);
    const cli = async (a: Actor, who: string, purpose: "cli-login" | "login" = "cli-login") => endOf((await redeem(env.ctx, (await issueTicketAs(env.ctx, a, purpose, who)).ticket, [purpose], "cli", null)).token);
    expect(await cli(actor, h)).toEqual(end);
    expect(await cli(actor, h, "login")).toEqual(end);
    const { code: c } = await issueLoginCode(env.ctx, actor, sha256("verifier"));
    const terminal = await redeemCode(env.ctx, c, "verifier", "cli on test", "t1");
    expect(await endOf(terminal.token)).toEqual(end);
    // And what that terminal hands on in turn.
    expect(await cli((await authenticate(env.ctx, terminal.token)).actor, h)).toEqual(end);
    expect(await cli(actor, await someone())).toBeNull();
    expect(await cli({ memberId: id(h), sessionKind: "browser" }, h)).toBeNull();
  });

  test("reauth_after set or shortened after a sign-in counts from it: for its session, terminals, tickets and codes too", async () => {
    const h = await someone(), b = browser(), unknown = await someone(), c = browser();
    await b.signIn(work(h));
    await c.signIn(work(unknown));
    const token = b.jar.get("mue_session")!, passkey = await createSession(env.ctx, id(h), "browser");
    const signedIn = new Date(Date.now() - 1.5 * HOUR);
    await env.sql`update sessions set signed_in_at = ${signedIn}, created_at = ${signedIn} where token_hash = ${sha256(token)}`;
    // One of whose sign-in nothing is known: its account was linked 3 hours ago.
    await env.sql`update sessions set signed_in_at = null where token_hash = ${sha256(c.jar.get("mue_session")!)}`;
    await env.sql`update member_identities set created_at = now() - interval '3 hours' where subject = ${`sub-${unknown}`}`;
    const { actor } = await b.session(), ticket = async () => (await issueTicketAs(env.ctx, actor, "cli-login", h)).ticket;
    const cli = (await redeem(env.ctx, await ticket(), ["cli-login"], "cli", null)).token;
    const byCode = (await redeemCode(env.ctx, (await issueLoginCode(env.ctx, actor, sha256("v1"))).code, "v1", null, "t4")).token;
    const unused = await ticket(), unusedCode = (await issueLoginCode(env.ctx, actor, sha256("v2"))).code;
    expect(await endOf(cli)).toBeNull();
    try {
      await apply(provider("      reauth_after: 2h\n"));
      await sweepAccounts(env.ctx);
      const end = new Date(signedIn.getTime() + 2 * HOUR);
      expect([await endOf(token), await endOf(cli), await endOf(byCode)]).toEqual([end, end, end]);
      expect(await code(c.session())).toBe("unauthenticated");
      await apply(provider("      reauth_after: 1h\n"));
      await sweepAccounts(env.ctx);
      for (const t of [token, cli, byCode]) expect(await code(authenticate(env.ctx, t))).toBe("unauthenticated");
      expect(await code(redeem(env.ctx, unused, ["cli-login"], "cli", null))).toBe("ticket_invalid");
      expect(await code(redeemCode(env.ctx, unusedCode, "v2", null, "t4"))).toBe("ticket_invalid");
      expect(await endOf(passkey)).toBeNull();
    } finally {
      await apply(provider());
    }
  });

  test("going back to an older server voids what it would not know to end", async () => {
    const h = await someone(), b = browser();
    await b.signIn(work(h));
    const { actor } = await b.session(), plain = await issueTicketAs(env.ctx, ada, "cli-login", h);
    const mine = await issueTicketAs(env.ctx, actor, "cli-login", h), c = await issueLoginCode(env.ctx, ada, sha256("verifier"));
    const files = env.snap.files;
    await dropSso(env.ctx);
    env.ctx.snapshots.clear();
    expect(await code(redeem(env.ctx, mine.ticket, ["cli-login"], "cli", null))).toBe("ticket_invalid");
    expect(await code(redeemCode(env.ctx, c.code, "verifier", null, "t2"))).toBe("ticket_invalid");
    expect(await code(redeem(env.ctx, plain.ticket, ["cli-login"], "cli", null))).toBe("ok");
    env.snap = await active(env.ctx);
    await apply({ "secrets.yaml": files["secrets.yaml"]!, [INSTALLATION]: files[INSTALLATION]! });
  });
});

describe("whether the account still exists", () => {
  /** What an account's checks left, and an account last checked `ago`, signed in. */
  const checks = async (h: string) => (await env.sql<{ id: string; refresh_token_enc: string | null; refresh_checked_at: Date; refresh_error: string | null; refresh_error_at: Date | null; refresh_failing_since: Date | null; live: boolean }[]>`
    select id, refresh_token_enc, refresh_checked_at, refresh_error, refresh_error_at, refresh_failing_since, revoked_at is null live from member_identities where subject = ${`sub-${h}`}`)[0]!;
  const age = (h: string, checked: string, tried: string | null = null) => env.sql`
    update member_identities set refresh_checked_at = now() - ${checked}::interval, refresh_error_at = now() - ${tried}::interval, refresh_failing_since = now() - ${tried}::interval where subject = ${`sub-${h}`}`;
  async function checked(ago = "16 minutes") {
    const h = await someone(), b = browser();
    await b.signIn(work(h));
    await age(h, ago);
    google.tried.splice(0);
    return { h, b, token: b.jar.get("mue_session")! };
  }
  const failing = async () => { const d = await doctor(env.ctx, ada); return [d.checks["sign_in_checks_failing"], d.sign_in]; };
  const session = async (token: string) => (await env.sql<{ reauth_at: Date | null; days: number }[]>`select reauth_at, extract(epoch from expires_at - now())::float8 / 86400 days from sessions where token_hash = ${sha256(token)}`)[0]!;
  afterEach(() => {
    google.refreshes = null;
    google.hold = null;
  });

  test("a session of a checked account has no fixed end: 30 days from its last use, a terminal's too", async () => {
    const { h, b, token } = await checked("0 minutes");
    const cli = (await redeem(env.ctx, (await issueTicketAs(env.ctx, (await b.session()).actor, "cli-login", h)).ticket, ["cli-login"], "cli", null)).token;
    for (const t of [token, cli]) {
      await env.sql`update sessions set expires_at = now() + interval '3 days' where token_hash = ${sha256(t)}`;
      expect((await authenticate(env.ctx, t)).extended).toBe(true);
      const s = await session(t);
      expect([s.reauth_at, Math.round(s.days)]).toEqual([null, 30]);
    }
  });

  test("the token is tried when it is due, once however many requests and servers ask, and a new one takes its place", async () => {
    const { h, token } = await checked("14 minutes");
    await authenticate(env.ctx, token);
    expect(google.tried).toEqual([]);
    await age(h, "16 minutes");
    google.refreshes = { next: `1//rotated-${h}` };
    const other = { ...env.ctx };
    await Promise.all(Array.from({ length: 20 }, (_, i) => authenticate(i % 2 ? env.ctx : other, token)));
    expect(google.tried).toEqual([expect.stringMatching(new RegExp(`^1//refresh-sub-${h}-`))]);
    const row = await checks(h);
    expect(Date.now() - row.refresh_checked_at.getTime()).toBeLessThan(60_000);
    expect([row.refresh_error, row.refresh_error_at, openRefresh(env.ctx, row.id, row.refresh_token_enc!)]).toEqual([null, null, `1//rotated-${h}`]);
    google.refreshes = null;
    await age(h, "16 minutes");
    await authenticate(env.ctx, token);
    expect(google.tried[1]).toBe(`1//rotated-${h}`);
  });

  test("an account that ended: what it began ends at once, an open feed too, and signing in again is all it takes", async () => {
    const { h, b, token } = await checked("0 minutes");
    const { actor } = await b.session(), passkey = await createSession(env.ctx, id(h), "browser");
    const cli = (await redeem(env.ctx, (await issueTicketAs(env.ctx, actor, "cli-login", h)).ticket, ["cli-login"], "cli", null)).token;
    const unused = (await issueTicketAs(env.ctx, actor, "cli-login", h)).ticket;
    const tailer = new Tailer(env.sql, 20), { upgradeWebSocket, websocket } = createBunWebSocket();
    await tailer.start();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: buildApp(env.ctx, { tailer, upgradeWebSocket }).fetch, websocket });
    try {
      const feed = new WebSocket(`ws://127.0.0.1:${server.port}/v1/sync?token=${cli}`);
      const closed = new Promise<number>((r) => (feed.onclose = (e) => r(e.code)));
      await new Promise((r) => (feed.onopen = r));
      google.end(`sub-${h}`);
      await age(h, "16 minutes");
      expect(await code(authenticate(env.ctx, token))).toBe("unauthenticated");
      expect(await closed).toBe(4401);
    } finally {
      void server.stop(true);
      tailer.stop();
    }
    expect(await code(authenticate(env.ctx, cli))).toBe("unauthenticated");
    expect(await code(redeem(env.ctx, unused, ["cli-login"], "cli", null))).toBe("ticket_invalid");
    // A request let in before makes no ticket after.
    expect(await code(issueTicketAs(env.ctx, actor, "cli-login", h))).toBe("unauthenticated");
    expect(await code(issueLoginCode(env.ctx, actor, sha256("v")))).toBe("unauthenticated");
    // Not suspended, still linked, and what they signed in otherwise stays (ADR 0030).
    expect((await authenticate(env.ctx, passkey)).actor.memberId).toBe(id(h));
    const row = await checks(h);
    expect(row).toMatchObject({ refresh_token_enc: null, refresh_error: null, live: true });
    expect((await env.sql`select actor_id, payload from events where kind = 'identity.refused' and payload->>'member_id' = ${id(h)}`)[0]).toEqual({ actor_id: null, payload: { identity_id: row.id, provider: "google", member_id: id(h), sessions: 2 } });
    const again = browser();
    expect((await again.signIn(work(h))).to).toBe("/");
    expect([(await session(again.jar.get("mue_session")!)).reauth_at, (await checks(h)).refresh_token_enc]).toEqual([null, expect.any(String)]);
  });

  test("an old token refused ends no session of a newer sign-in", async () => {
    const { h, token } = await checked();
    google.end(`sub-${h}`);
    let answer!: () => void;
    google.hold = new Promise<void>((r) => (answer = r));
    const old = authenticate(env.ctx, token);
    while (!google.tried.length) await Bun.sleep(5);
    const b = browser();
    await b.signIn(work(h));
    answer();
    await old;
    expect((await b.session()).actor.memberId).toBe(id(h));
    expect(await checks(h)).toMatchObject({ refresh_token_enc: expect.any(String), refresh_error: null });
  });

  test("a sign-in that brings no token tries the stored one then, and asks for consent only when it is refused or not answered", async () => {
    // Taken however long ago the last check was: no consent page, and the same token.
    for (const ago of ["0 minutes", "3 days"]) {
      const { h } = await checked(ago), was = await checks(h), b = browser();
      expect([ago, prompts(await b.signIn(work(h))), google.tried.length]).toEqual([ago, [null], 1]);
      const row = await checks(h);
      expect([row.refresh_token_enc, Date.now() - row.refresh_checked_at.getTime() < 60_000, (await session(b.jar.get("mue_session")!)).reauth_at]).toEqual([was.refresh_token_enc, true, null]);
    }
    for (const [how, ago] of [["ended", "0 minutes"], ["ended", "3 days"], ["no answer", "0 minutes"], ["none given", "3 days"], ["no answer, none given", "0 minutes"]] as const) {
      const { h, token } = await checked(ago), b = browser(), silent = how.startsWith("no answer"), none = how.endsWith("none given");
      if (silent) google.refreshes = { status: 503 };
      // With no answer and no new token, the stored one would be refused at the next check, and end the new session with it.
      if (!silent || none) google.end(`sub-${h}`);
      google.consented.add(`sub-${h}`);
      expect([how, prompts(await b.signIn(work(h), none ? UNCHECKED : {}))]).toEqual([how, [null, "consent"]]);
      google.refreshes = null;
      // The new session outlives the next check. The old one ended with its token, or not, when Google said nothing about it.
      await env.sql`update member_identities set refresh_checked_at = now() - interval '16 minutes' where subject = ${`sub-${h}`}`;
      expect((await b.session()).actor.memberId).toBe(id(h));
      expect([how, await code(authenticate(env.ctx, token))]).toEqual([how, silent ? "ok" : "unauthenticated"]);
      const { reauth_at } = await session(b.jar.get("mue_session")!);
      expect([how, reauth_at && Math.round((reauth_at.getTime() - Date.now()) / HOUR), (await checks(h)).refresh_token_enc !== null]).toEqual([how, none ? 24 : null, !none]);
    }
  });

  test("a stored token that was taken, and cleared before the sign-in is let in, does not count as checked", async () => {
    const { h } = await checked(), was = await checks(h), b = browser();
    let trip!: ReturnType<typeof b.signIn>;
    await tx(env.sql, async (t) => {
      // The sign-in waits for its member's lock, once Google took the token.
      await t`select 1 from members where id = ${id(h)} for no key update`;
      trip = b.signIn(work(h), UNCHECKED);
      while ((await checks(h)).refresh_checked_at.getTime() === was.refresh_checked_at.getTime()) await Bun.sleep(5);
      await t`update member_identities set refresh_token_enc = null where id = ${was.id}`;
    });
    expect([prompts(await trip), google.tried.length]).toEqual([[null, "consent"], 1]);
    expect((await session(b.jar.get("mue_session")!)).reauth_at).not.toBeNull();
  });

  test("a request and a sign-in wait 3 seconds for an answer, then go on: a refusal that comes later ends the old session, not the new one", async () => {
    const [late, again] = [await checked(), await checked()];
    for (const { h } of [late, again]) {
      google.end(`sub-${h}`);
      google.consented.add(`sub-${h}`);
    }
    let answer!: () => void;
    google.hold = new Promise<void>((r) => (answer = r));
    const from = performance.now(), requests = [late, again].map(({ token }) => authenticate(env.ctx, token));
    while (google.tried.length < 2) await Bun.sleep(5);
    const b = browser(), trip = b.signIn(work(again.h));
    const members = (await Promise.all(requests)).map((s) => s.actor.memberId);
    expect(members).toEqual([id(late.h), id(again.h)]);
    expect(prompts(await trip)).toEqual([null, "consent"]);
    const waited = performance.now() - from;
    expect(waited).toBeGreaterThan(2_900);
    expect(waited).toBeLessThan(8_000);
    expect(google.tried).toHaveLength(2);
    answer();
    while ((await checks(late.h)).refresh_token_enc) await Bun.sleep(5);
    expect(await code(authenticate(env.ctx, late.token))).toBe("unauthenticated");
    expect((await b.session()).actor.memberId).toBe(id(again.h));
  }, 15_000);

  test("a token given to another client is never tried: its sessions end 24 hours after the last answer, and a sign-in gets a new one", async () => {
    const { h, token } = await checked("2 hours"), was = CLIENT.clientId;
    const client = async () => (await env.sql<{ refresh_client_id: string | null }[]>`select refresh_client_id from member_identities where subject = ${`sub-${h}`}`)[0]!.refresh_client_id;
    expect(await client()).toBe(was);
    // One stored before its client was: the current one's, and from its first answer on known to be.
    await env.sql`update member_identities set refresh_client_id = null, last_sign_in_at = now() - interval '5 days' where subject = ${`sub-${h}`}`;
    await authenticate(env.ctx, token);
    expect([google.tried.length, await client()]).toEqual([1, was]);
    await age(h, "2 hours");
    try {
      CLIENT.clientId = "456.apps.example.com";
      await apply(provider());
      await authenticate(env.ctx, token);
      await sweepAccounts(env.ctx);
      const { reauth_at } = await session(token);
      expect([google.tried.length, Math.round((reauth_at!.getTime() - Date.now()) / HOUR), (await checks(h)).refresh_error]).toEqual([1, 22, null]);
      const b = browser();
      expect(prompts(await b.signIn(work(h)))).toEqual([null, "consent"]);
      await sweepAccounts(env.ctx);
      expect([google.tried.length, await client(), (await session(b.jar.get("mue_session")!)).reauth_at]).toEqual([1, CLIENT.clientId, null]);
    } finally {
      CLIENT.clientId = was;
      await apply(provider());
    }
  });

  test("no answer about the account signs nobody out: it is tried again later, and Operations says so once it lasts", async () => {
    const { h, token } = await checked();
    for (const [how, error] of [[{ status: 503 }, "OAUTH_RESPONSE_IS_NOT_CONFORM 503"], [{ status: 429, error: "rate_limit_exceeded" }, "rate_limit_exceeded"], ["timeout", "OAUTH_TIMEOUT"], [{ status: 401, error: "invalid_client" }, "invalid_client"], [{ status: 400, error: "invalid_request" }, "invalid_request"], [{ status: 403, error: "invalid_grant" }, "invalid_grant"]] as const) {
      google.refreshes = how;
      await age(h, "16 minutes");
      google.tried.splice(0);
      for (let i = 0; i < 3; i++) expect((await authenticate(env.ctx, token)).actor.memberId).toBe(id(h));
      const row = await checks(h);
      expect([google.tried.length, row.refresh_error, row.refresh_token_enc]).toEqual([1, expect.stringContaining(error), expect.any(String)]);
    }
    expect(await failing()).toEqual([0, []]);
    await age(h, "40 minutes", "20 minutes");
    await authenticate(env.ctx, token);
    expect(google.tried).toHaveLength(2);
    expect(await failing()).toEqual([1, [{ provider: "google", title: "Google", accounts: 1, since: expect.any(Date), errors: [expect.stringContaining("invalid_grant")] }]]);
    // Not one whose token is a replaced client's: nothing tries it any more.
    const client = (to: string) => env.sql`update member_identities set refresh_client_id = ${to} where subject = ${`sub-${h}`}`;
    await client("replaced");
    expect(await failing()).toEqual([0, []]);
    await client(CLIENT.clientId);
    google.refreshes = null;
    await age(h, "40 minutes", "20 minutes");
    await authenticate(env.ctx, token);
    expect([(await checks(h)).refresh_error, await failing()]).toEqual([null, [0, []]]);
  });

  test("a try that fails after a long idle is the first of its row, and so is one long after another failed", async () => {
    const { h, token } = await checked();
    google.refreshes = { status: 503 };
    for (const tried of [null, "1 day"]) {
      await age(h, "2 days", tried);
      await authenticate(env.ctx, token);
      const row = await checks(h), next = row.refresh_error_at!.getTime() + 61_000;
      expect([tried, checkDue(row.id, row, 15 * 60_000, next), await failing()]).toEqual([tried, true, [0, []]]);
    }
  });

  test("after a try without an answer it waits 1 to 15 minutes, longer each time, and not as long for each account", () => {
    const min = 60_000, at = Date.UTC(2027, 0, 1), due = (failedFor: number, wait: number, who = "mi_a") =>
      checkDue(who, { refresh_checked_at: new Date(at - 48 * 60 * min), refresh_error_at: new Date(at), refresh_failing_since: new Date(at - failedFor) }, 15 * min, at + wait);
    for (const [failedFor, longest] of [[0, min], [4 * min, 4 * min], [24 * 60 * min, 15 * min]] as const) {
      expect([due(failedFor, longest * 0.74), due(failedFor, longest)]).toEqual([false, true]);
    }
    expect(new Set(Array.from({ length: 50 }, (_, i) => due(0, min * 0.87, `mi_${i}`))).size).toBe(2);
    expect(checkDue("mi_a", { refresh_checked_at: null, refresh_error_at: null, refresh_failing_since: null }, 15 * min, at)).toBe(true);
  });

  test("the sweep checks what is in use without a request, and leaves the rest until it is used", async () => {
    const [gone, idle] = [await checked(), await checked()];
    for (const { h } of [gone, idle]) google.end(`sub-${h}`);
    await env.sql`update sessions set last_seen_at = now() - interval '2 days', created_at = now() - interval '2 days' where token_hash = ${sha256(idle.token)}`;
    await sweepAccounts(env.ctx);
    const live = async (token: string) => (await env.sql`select 1 from sessions where token_hash = ${sha256(token)} and revoked_at is null`).length;
    expect([await live(gone.token), await live(idle.token)]).toEqual([0, 1]);
    expect(await code(authenticate(env.ctx, idle.token))).toBe("unauthenticated");
  });

  test("accounts of a replaced client take no place among those a sweep checks", async () => {
    const { h, token } = await checked();
    // As many as one sweep checks, all in use and never checked, so ahead of it.
    await env.sql`insert into member_identities (id, provider_id, issuer, subject, member_id, linked_via, refresh_token_enc, refresh_client_id)
      select 'mi_replaced' || n, 'google', 'https://accounts.google.com', 'replaced-' || n, ${id(h)}, 'self', 'sealed', 'replaced' from generate_series(1, 200) n`;
    await env.sql`insert into sessions (id, member_id, kind, token_hash, expires_at, identity_id)
      select 'ss_replaced' || n, ${id(h)}, 'browser', 'replaced-' || n, now() + interval '1 day', 'mi_replaced' || n from generate_series(1, 200) n`;
    try {
      google.end(`sub-${h}`);
      await sweepAccounts(env.ctx);
      expect(await env.sql`select 1 from sessions where token_hash = ${sha256(token)} and revoked_at is null`).toHaveLength(0);
    } finally {
      await env.sql`delete from sessions where id like 'ss_replaced%'`;
      await env.sql`delete from member_identities where id like 'mi_replaced%'`;
    }
  });

  test("a session nothing can check any more ends 24 hours after the last answer: its token is lost, or its provider is gone", async () => {
    const [lost, off, passkey] = [await checked("2 hours"), await checked("2 hours"), await createSession(env.ctx, ada.memberId, "browser")];
    const hours = async (token: string) => { const at = (await session(token)).reauth_at; return at && Math.round((at.getTime() - Date.now()) / HOUR); };
    // A sign-in vouches for it as well, so it was a while ago.
    await env.sql`update member_identities set last_sign_in_at = now() - interval '5 days' where subject = any(${[lost, off].map((x) => `sub-${x.h}`)})`;
    await env.sql`update member_identities set refresh_token_enc = 'sealed elsewhere' where subject = ${`sub-${lost.h}`}`;
    await authenticate(env.ctx, lost.token);
    await sweepAccounts(env.ctx);
    expect([await hours(lost.token), await hours(off.token)]).toEqual([22, null]);
    const files = env.snap.files;
    await env.sql`update member_identities set refresh_checked_at = now() - interval '2 hours' where subject = ${`sub-${off.h}`}`;
    await apply({ [INSTALLATION]: `${files[INSTALLATION]!.replace(/^auth:[\s\S]*/m, "").trimEnd()}\n` });
    await sweepAccounts(env.ctx);
    expect([await hours(off.token), await hours(passkey)]).toEqual([22, null]);
    await apply({ [INSTALLATION]: files[INSTALLATION]! });
  });

  /** `google` as it is, with `more`, and a second provider with the same client. */
  const two = (google = "", other = "") => provider(`${google}    other:\n      type: google\n      client_id: "${CLIENT.clientId}"\n      client_secret: google-oauth\n${other}`);
  const triedFor = (h: string) => google.tried.filter((t) => t.startsWith(`1//refresh-sub-${h}-`)).length;

  test("an answer that comes late, a token taken or an error, changes nothing after a newer sign-in or an unlink", async () => {
    for (const [answered, before] of [["taken", null], ["an error", "earlier"]] as const) {
      for (const meanwhile of ["a newer sign-in", "an unlink"]) {
        const { h, token } = await checked(), was = await checks(h), what = `${answered}, after ${meanwhile}`;
        await env.sql`update member_identities set refresh_error = ${before} where id = ${was.id}`;
        google.refreshes = answered === "taken" ? { next: `1//late-${h}` } : { status: 503 };
        let answer!: () => void;
        google.hold = new Promise<void>((r) => (answer = r));
        const old = code(authenticate(env.ctx, token));
        while (!google.tried.length) await Bun.sleep(5);
        // Until it is answered the try counts as failed, with the error there was.
        expect([what, (await checks(h)).refresh_error]).toEqual([what, before ?? "no_answer"]);
        google.consented.delete(`sub-${h}`); // so that a sign-in brings a new token, and the old one is still good
        if (meanwhile === "an unlink") await unlinkIdentity(env.ctx, ada, was.id);
        else await browser().signIn(work(h));
        const then = await checks(h);
        expect([what, then.refresh_token_enc === null, then.refresh_token_enc === was.refresh_token_enc]).toEqual([what, meanwhile === "an unlink", false]);
        answer();
        await old;
        expect([what, await checks(h)]).toEqual([what, then]);
      }
    }
  });

  test("a token that cannot be opened is cleared, but not the one a sign-in stored meanwhile", async () => {
    const { h, token } = await checked(), { id: account } = await checks(h);
    await env.sql`update member_identities set refresh_token_enc = 'sealed elsewhere' where id = ${account}`;
    // The sign-in lands between the try's first write and the clearing.
    const sql = new Proxy(env.sql, {
      apply(run, self, args) {
        const query = Reflect.apply(run, self, args);
        return String(args[0]).includes("'no_answer'") ? query.then(async (r: unknown) => { await env.sql`update member_identities set refresh_token_enc = 'newer' where id = ${account}`; return r; }) : query;
      },
    });
    await authenticate({ ...env.ctx, sql }, token);
    expect((await checks(h)).refresh_token_enc).toBe("newer");
  });

  test("a request asks Google nothing when another server just did, or when the last failure is too recent", async () => {
    const { h, token } = await checked();
    const [read] = await env.sql<CheckedAccount[]>`select * from member_identities where subject = ${`sub-${h}`}`;
    await authenticate(env.ctx, token);
    await checkAccount({ ...env.ctx }, read!); // what it read before that check
    expect(google.tried).toHaveLength(1);
    // Failing for 15 minutes, so tried again after 11 at the earliest.
    await env.sql`update member_identities set refresh_checked_at = now() - interval '1 hour', refresh_error_at = now() - interval '5 minutes', refresh_failing_since = now() - interval '20 minutes' where id = ${read!.id}`;
    await authenticate(env.ctx, token);
    expect(google.tried).toHaveLength(1);
    // One never checked is due.
    await env.sql`update member_identities set refresh_checked_at = null, refresh_error_at = null, refresh_failing_since = null where id = ${read!.id}`;
    await authenticate(env.ctx, token);
    expect(google.tried).toHaveLength(2);
    // Nor is a token tried that is no longer the account's.
    await env.sql`update member_identities set refresh_token_enc = 'newer', refresh_checked_at = now() - interval '1 hour' where id = ${read!.id}`;
    await checkAccount({ ...env.ctx }, read!);
    expect([google.tried.length, (await checks(h)).refresh_error]).toEqual([2, null]);
  });

  test("a sign-in tries no token of an unlinked account, or of another provider's with the same subject", async () => {
    const { h } = await checked(), stored = () => tryStored(env.ctx, env.snap.sso.get("google")!, `sub-${h}`);
    await env.sql`update member_identities set revoked_at = now() where subject = ${`sub-${h}`}`;
    expect(await stored()).toBeNull();
    await env.sql`update member_identities set revoked_at = null, provider_id = 'other' where subject = ${`sub-${h}`}`;
    expect(await stored()).toBeNull();
    expect(google.tried).toEqual([]);
    await env.sql`update member_identities set provider_id = 'google' where subject = ${`sub-${h}`}`;
    expect(await stored()).toBe((await checks(h)).refresh_token_enc);
  });

  test("a refusal waits for what is in flight with its member", async () => {
    const { h, token } = await checked();
    google.end(`sub-${h}`);
    let refusal!: Promise<string>;
    await tx(env.sql, async (t) => {
      await t`select 1 from members where id = ${id(h)} for no key update`;
      refusal = code(authenticate(env.ctx, token));
      const waiting = async () => (await env.sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length > 0;
      while ((await checks(h)).refresh_token_enc && !(await waiting())) await Bun.sleep(5);
      expect((await checks(h)).refresh_token_enc).not.toBeNull();
    });
    expect(await refusal).toBe("unauthenticated");
  });

  test("a sweep checks 200 accounts, never checked before longest unchecked, and none that is not due takes a place", async () => {
    const { h } = await checked("0 minutes");
    // Nothing else is due.
    await env.sql`update member_identities set refresh_checked_at = now(), refresh_error_at = null, refresh_failing_since = null`;
    // Due: 204, the first by id checked last, and one never. Not due, and ahead of them: 200 with no token, and 200 that failed just now.
    // No token here can be opened, so one that is tried is cleared.
    const add = (kind: string, n: number, sealed: string | null, checkedAt: string, failed: string | null) => env.sql`
      insert into member_identities (id, provider_id, issuer, subject, member_id, linked_via, refresh_token_enc, refresh_checked_at, refresh_error_at, refresh_failing_since)
      select 'mi_many_' || ${kind} || lpad(n::text, 3, '0'), 'google', 'https://accounts.google.com', 'many-' || ${kind} || n, ${id(h)}, 'self', ${sealed}, now() - ${checkedAt}::interval - n * interval '1 minute',
        now() - ${failed}::interval, now() - ${failed}::interval - interval '15 minutes' from generate_series(1, ${n}::int) n`;
    try {
      await add("due", 204, "sealed", "1 hour", null);
      await add("none", 200, null, "2 days", null);
      await add("failed", 200, "sealed", "2 days", "5 minutes");
      await env.sql`update member_identities set refresh_checked_at = null where id = 'mi_many_due204' or id like 'mi_many_none%'`;
      await env.sql`insert into sessions (id, member_id, kind, token_hash, expires_at, identity_id)
        select replace(id, 'mi_', 'ss_'), member_id, 'browser', id, now() + interval '1 day', id from member_identities where id like 'mi_many_%'`;
      await sweepAccounts(env.ctx);
      const left = await env.sql<{ id: string }[]>`select id from member_identities where id like 'mi_many_due%' and refresh_token_enc is not null order by id`;
      expect(left.map((r) => r.id)).toEqual([1, 2, 3, 4].map((n) => `mi_many_due00${n}`));
    } finally {
      await env.sql`delete from sessions where id like 'ss_many_%'`;
      await env.sql`delete from member_identities where id like 'mi_many_%'`;
    }
  });

  test("Operations counts an account that still fails, in use, under its own provider alone", async () => {
    const { h, token } = await checked(), of = `sub-${h}`;
    const fails = () => env.sql`update member_identities set refresh_checked_at = now() - interval '40 minutes', refresh_error = 'busy', refresh_error_at = now() - interval '20 minutes', refresh_failing_since = now() - interval '20 minutes' where subject = ${of}`;
    const one = [1, [{ provider: "google", title: "Google", accounts: 1, since: expect.any(Date), errors: ["busy"] }]];
    await apply(two());
    try {
      await fails();
      expect(await failing()).toEqual(one);
      // One stored before its client was is the current one's.
      await env.sql`update member_identities set refresh_client_id = null where subject = ${of}`;
      expect(await failing()).toEqual(one);
      // Its last failure is over 30 minutes old: nothing tries it now.
      await env.sql`update member_identities set refresh_error_at = now() - interval '31 minutes', refresh_failing_since = now() - interval '1 hour' where subject = ${of}`;
      expect(await failing()).toEqual([0, []]);
      await fails();
      await env.sql`update member_identities set refresh_error = null where subject = ${of}`;
      expect(await failing()).toEqual([0, []]);
      await fails();
      // Nor one whose only session is over, which the sweep leaves alone too.
      const [s] = await env.sql<{ id: string; expires_at: Date }[]>`select id, expires_at from sessions where token_hash = ${sha256(token)}`;
      for (const over of [env.sql`revoked_at = now()`, env.sql`expires_at = now()`, env.sql`reauth_at = now()`, env.sql`created_at = now() - interval '2 days', last_seen_at = null`]) {
        await env.sql`update sessions set ${over} where id = ${s!.id}`;
        await sweepAccounts(env.ctx);
        expect([await failing(), triedFor(h)]).toEqual([[0, []], 0]);
        await env.sql`update sessions set revoked_at = null, expires_at = ${s!.expires_at}, reauth_at = null, created_at = now(), last_seen_at = null where id = ${s!.id}`;
      }
      expect(await failing()).toEqual(one);
      await sweepAccounts(env.ctx);
      expect(triedFor(h)).toBe(1);
      await fails();
      await env.sql`update member_identities set refresh_token_enc = null where subject = ${of}`;
      expect(await failing()).toEqual([0, []]);
    } finally {
      await apply(provider());
    }
  });

  test("each provider's reauth_after counts for its own accounts, and prolongs nothing", async () => {
    const [mine, theirs] = [await checked("0 minutes"), await checked("0 minutes")];
    const signedIn = new Date(Date.now() - HOUR), linked = new Date(Date.now() - 1.5 * HOUR), soon = new Date(Date.now() + HOUR);
    const ticketOf = async ({ h, b }: typeof mine) => sha256((await issueTicketAs(env.ctx, (await b.session()).actor, "cli-login", h)).ticket);
    const [ticket, unknown, other, short] = [await ticketOf(mine), await ticketOf(mine), await ticketOf(theirs), await ticketOf(theirs)];
    const ends = async () => Object.fromEntries((await env.sql<{ hash: string; at: Date | null }[]>`
      select token_hash hash, reauth_at at from sessions union all select token_hash, reauth_at from enrolment_tickets`).map((r) => [r.hash, r.at]));
    const second = browser();
    await second.signIn(work(theirs.h));
    const ending = sha256(second.jar.get("mue_session")!);
    await env.sql`update member_identities set provider_id = 'other' where subject = ${`sub-${theirs.h}`}`;
    await env.sql`update member_identities set created_at = ${linked} where subject = ${`sub-${mine.h}`}`;
    await env.sql`update sessions set signed_in_at = ${signedIn} where token_hash = any(${[sha256(mine.token), sha256(theirs.token), ending]})`;
    await env.sql`update enrolment_tickets set signed_in_at = ${signedIn} where token_hash = any(${[ticket, other, short]})`;
    await env.sql`update enrolment_tickets set signed_in_at = null where token_hash = ${unknown}`;
    await env.sql`update sessions set reauth_at = ${soon} where token_hash = ${ending}`;
    await env.sql`update enrolment_tickets set reauth_at = ${soon} where token_hash = ${short}`;
    try {
      await apply(two("      reauth_after: 2h\n", "      reauth_after: 7d\n"));
      await sweepAccounts(env.ctx);
      const at = await ends(), after = (from: Date, hours: number) => new Date(from.getTime() + hours * HOUR);
      expect([at[sha256(mine.token)], at[ticket], at[unknown]]).toEqual([after(signedIn, 2), after(signedIn, 2), after(linked, 2)]);
      expect([at[sha256(theirs.token)], at[other], at[ending], at[short]]).toEqual([after(signedIn, 7 * 24), after(signedIn, 7 * 24), soon, soon]);
    } finally {
      await apply(provider());
    }
  });

  test("the 24 hours of what nothing can check count from the last answer or sign-in, and prolong nothing", async () => {
    const hour = (n: number | null) => (n === null ? null : new Date(Date.now() + n * HOUR));
    // The account's columns, when its session was to end, and when it does, in hours from now.
    for (const [what, account, was, ends] of [
      ["neither is known", { refresh_token_enc: null, refresh_checked_at: null, last_sign_in_at: null }, null, 24],
      ["the sign-in is later", { refresh_token_enc: null, last_sign_in_at: hour(-2) }, null, 22],
      ["it ends later", { refresh_token_enc: null }, 7 * 24, 19],
      ["it ends sooner", { refresh_token_enc: null }, 1, 1],
      ["its provider is gone, and it has no client noted", { provider_id: "gone", refresh_client_id: null }, null, 19],
      ["it has no client noted, and can be checked", { refresh_client_id: null }, null, null],
    ] as const) {
      const { h, token } = await checked("5 hours");
      await env.sql`update member_identities set last_sign_in_at = now() - interval '5 days' where subject = ${`sub-${h}`}`;
      await env.sql`update member_identities set ${env.sql(account)} where subject = ${`sub-${h}`}`;
      await env.sql`update sessions set reauth_at = ${hour(was)} where token_hash = ${sha256(token)}`;
      await sweepAccounts(env.ctx);
      const { reauth_at } = await session(token);
      expect([what, reauth_at && Math.round((reauth_at.getTime() - Date.now()) / HOUR)]).toEqual([what, ends]);
    }
  });

  test("what is over already stays as it was, and so does what others began", async () => {
    const { h, b, token } = await checked("0 minutes"), { actor } = await b.session(), account = (await checks(h)).id;
    const ticket = async () => sha256((await issueTicketAs(env.ctx, actor, "cli-login", h)).ticket);
    const [revoked, expired] = [browser(), browser()], [used, late] = [await ticket(), await ticket()];
    for (const x of [revoked, expired]) await x.signIn(work(h));
    const others = await checked("0 minutes"), theirs = (await issueTicketAs(env.ctx, (await others.b.session()).actor, "cli-login", others.h)).ticket;
    const ago = new Date(Date.now() - 60_000);
    await env.sql`update sessions set revoked_at = ${ago} where token_hash = ${sha256(revoked.jar.get("mue_session")!)}`;
    await env.sql`update sessions set expires_at = ${ago} where token_hash = ${sha256(expired.jar.get("mue_session")!)}`;
    await env.sql`update enrolment_tickets set used_at = ${ago} where token_hash = ${used}`;
    await env.sql`update enrolment_tickets set expires_at = ${ago} where token_hash = ${late}`;
    const over = async () => [
      await env.sql`select id, reauth_at, revoked_at, expires_at from sessions where identity_id = ${account} and token_hash <> ${sha256(token)} order by id`,
      await env.sql`select id, reauth_at, expires_at from enrolment_tickets where identity_id = ${account} order by id`,
    ].map((rows) => [...rows]);
    const was = await over();
    try {
      await apply(provider("      reauth_after: 1h\n"));
      await sweepAccounts(env.ctx);
      expect(await over()).toEqual(was);
    } finally {
      await apply(provider());
    }
    await env.sql`update member_identities set refresh_client_id = 'replaced' where id = ${account}`;
    await sweepAccounts(env.ctx);
    expect(await over()).toEqual(was);
    await env.sql`update member_identities set refresh_client_id = ${CLIENT.clientId} where id = ${account}`;
    google.end(`sub-${h}`);
    await age(h, "16 minutes");
    expect(await code(authenticate(env.ctx, token))).toBe("unauthenticated");
    // The expired one is ended with the live one: only what was revoked is over for good.
    const [sessions, tickets] = await over();
    expect(sessions!.filter((s) => s["revoked_at"]?.getTime() === ago.getTime())).toHaveLength(1);
    expect(tickets).toEqual(was[1]!);
    expect(await code(redeem(env.ctx, theirs, ["cli-login"], "cli", null))).toBe("ok");
  });
});

describe("joining without an invite", () => {
  const TENANTS = `      tenants:
        auto.example: { admission: domain_auto, teams: [people] }
        auto2.example: { admission: domain_auto }
        ask.example: { admission: domain_approve, teams: [people] }
        listed.example: { admission: invite_only, teams: [people] }
`;
  let n = 0;
  /** Somebody new at a company. */
  const at = (hd: string, more: { [K in keyof Account]?: Account[K] | undefined } = {}): Account => { const h = `j${++n}`; return { sub: `sub-${h}`, email: `${h}@${hd}`, email_verified: true, hd, name: `Person ${n}`, ...more } as Account; };
  const memberIds = async () => (await env.sql<{ id: string }[]>`select id from members order by id`).map((m) => m.id);
  const refresh = async () => { env.snap = await active(env.ctx); };
  const requestOf = async (a: Account) => (await env.sql<{ id: string; status: string; attempts: number; member_id: string | null; decided_by: string | null }[]>`select id, status, attempts, member_id, decided_by from signup_requests where subject = ${a.sub}`)[0]!;
  /** A person who administers nothing. */
  const plain = async (): Promise<Actor> => ({ memberId: id(await someone(() => [])), sessionKind: "browser" });
  /** They asked: the request's ID. */
  const asked = async (a: Account) => {
    expect((await browser().signIn(a)).to).toBe("/?sign_in=requested");
    return (await requestOf(a)).id;
  };
  beforeAll(() => apply(provider(TENANTS)));
  afterAll(() => apply(provider()));

  test("domain_auto makes a member of whoever is of the tenant: the member role, its teams, no address on their file", async () => {
    const a = at("auto.example", { email: "Bea.O'Neil+x@auto.example", name: "  Bea\n\u202eO'Neil " }), b = browser();
    expect((await b.signIn(a, { query: "?next=/agent/connect%3Fcode%3Dabc" })).to).toBe("/agent/connect?code=abc");
    await refresh();
    const row = (await rowOf(a.sub))!, who = env.snap.members.get(row.member_id)!;
    expect(who).toEqual({ id: row.member_id, handle: "bea-o-neil-x", name: "Bea O'Neil", kind: "human", role: "member", teams: ["people"] });
    expect(row).toMatchObject({ matched_email: a.email!.toLowerCase(), linked_via: "domain_auto", linked_by: null, live: true });
    expect(openRefresh(env.ctx, row.id, row.refresh_token_enc!)).toStartWith("1//refresh-");
    expect((await b.session()).actor.memberId).toBe(row.member_id);
    const [rev] = await env.sql`select actor_id, rule, requested_by from config_revisions order by number desc limit 1`;
    expect(rev).toEqual({ actor_id: null, rule: "people.sso_join", requested_by: row.member_id });
    // The next sign-in is the same member's, and another tenant's own teams are its own.
    const before = await memberIds();
    expect((await browser().signIn(a)).to).toBe("/");
    expect(await memberIds()).toEqual(before);
    const c = at("auto2.example");
    await browser().signIn(c);
    await refresh();
    expect(env.snap.members.get((await rowOf(c.sub))!.member_id)).toMatchObject({ role: "member", teams: [] });
  });

  test("Google is asked for a refresh token before anybody is made a member, and one it never gives keeps nobody out", async () => {
    const a = at("auto.example"), before = await memberIds();
    google.consented.add(a.sub);
    const trip = await browser().signIn(a);
    expect([trip.to, prompts(trip)]).toEqual(["/", [null, "consent"]]);
    const none = at("auto.example");
    expect((await browser().signIn(none, { twist: { refresh: null } })).to).toBe("/");
    expect(await memberIds()).toHaveLength(before.length + 2);
  });

  test("only Google's own claim of the tenant counts, with an address it answers for", async () => {
    const before = await memberIds();
    const spoofs: Record<string, [Account, string]> = {
      "an address of the domain, no tenant": [at("auto.example", { hd: undefined }), "not_invited"],
      "the same, to ask": [at("ask.example", { hd: undefined }), "not_invited"],
      "another tenant's account": [at("auto.example", { hd: "evil.example" }), "not_invited"],
      "a tenant that ends in it": [at("auto.example", { hd: "x.auto.example" }), "not_invited"],
      "a tenant that begins with it": [at("auto.example", { hd: "auto.example.evil.example" }), "not_invited"],
      "a consumer account": [at("gmail.com", { hd: undefined }), "not_invited"],
      "an address that is not verified": [at("auto.example", { email_verified: false }), "not_invited"],
      "no address": [at("auto.example", { email: undefined }), "not_invited"],
      "a tenant that takes invites only": [at("listed.example"), "not_invited"],
    };
    for (const [what, [a, reason]] of Object.entries(spoofs)) {
      expect([what, (await browser().signIn(a)).to]).toEqual([what, `/?sign_in=${reason}`]);
      expect([what, await rowOf(a.sub), await requestOf(a)]).toEqual([what, undefined, undefined] as never);
    }
    const forged = at("auto.example");
    expect((await browser().signIn(forged, { twist: { forged: true } })).to).toBe("/?sign_in=failed");
    expect(await memberIds()).toEqual(before);
  });

  test("a handle is the address's first part, cleaned, at most 31 characters, and the next free one", () => {
    const taken = (...h: string[]) => new Set(h), long = "a".repeat(40);
    const cases: [string, Set<string>, string][] = [
      ["bea@x.example", taken(), "bea"], ["bea@x.example", taken("bea"), "bea-2"], ["bea@x.example", taken("bea", "bea-2"), "bea-3"],
      ["_b..e_a_@x.example", taken(), "b-e-a"], ["+++@x.example", taken(), "member"], [`${long}@x.example`, taken(), "a".repeat(31)],
      [`${long}@x.example`, taken("a".repeat(31)), `${"a".repeat(29)}-2`], [`${"a".repeat(28)}-b@x.example`, taken(`${"a".repeat(28)}-b`), `${"a".repeat(28)}-2`],
    ];
    for (const [email, has, want] of cases) expect(joinHandle(email, has)).toBe(want);
    expect([joinName(null), joinName("\u0000\u200b "), joinName("é".repeat(90))]).toEqual(["", "", "é".repeat(80)]);
  });

  test("nobody takes the place of a member: not by handle, nor who was suspended, removed or unlinked", async () => {
    const h = await someone(() => []), same = at("auto.example", { email: `${h}@auto.example` });
    await browser().signIn(same);
    await refresh();
    expect(env.snap.members.get((await rowOf(same.sub))!.member_id)!.handle).toBe(`${h}-2`);
    // An address on somebody's file is theirs, also while they are suspended.
    const listed = await someone((x) => [`${x}@auto.example`]), theirs = at("auto.example", { email: `${listed}@auto.example` });
    await suspend(env.ctx, ada, listed, true);
    expect((await browser().signIn(theirs)).to).toBe("/?sign_in=suspended");
    await suspend(env.ctx, ada, listed, false);
    expect((await browser().signIn(theirs)).to).toBe("/");
    expect((await rowOf(theirs.sub))!.member_id).toBe(id(listed));
    // An account that was linked: a login link brings it back, nothing else.
    const ends: Record<string, (handle: string, identity: string) => Promise<unknown>> = {
      suspended: (x) => suspend(env.ctx, ada, x, true), restored: async (x) => { await suspend(env.ctx, ada, x, true); await suspend(env.ctx, ada, x, false); },
      removed: (x) => remove(env.ctx, ada, x), unlinked: (_, i) => unlinkIdentity(env.ctx, ada, i),
    };
    for (const [what, end] of Object.entries(ends)) {
      const a = at("auto.example");
      await browser().signIn(a);
      await refresh();
      const row = (await rowOf(a.sub))!, handle = env.snap.members.get(row.member_id)!.handle;
      await end(handle, row.id);
      const before = await memberIds();
      expect([what, (await browser().signIn(a)).to]).toEqual([what, "/?sign_in=not_invited"]);
      expect([what, await memberIds()]).toEqual([what, before]);
      if (what !== "restored") continue;
      const t = await issueTicketAs(env.ctx, ada, "login", handle);
      expect((await browser().signIn(a, { query: `?t=${t.ticket}` })).to).toBe("/");
      expect(await rowOf(a.sub)).toMatchObject({ member_id: row.member_id, live: true });
    }
  });

  test("sign-ins at once: one account is one member, and two people with one name are two", async () => {
    const a = at("auto.example"), before = await memberIds();
    expect((await Promise.all([1, 2, 3].map(() => browser().signIn(a)))).map((r) => r.to)).toEqual(["/", "/", "/"]);
    expect(await memberIds()).toHaveLength(before.length + 1);
    const twins = ["auto.example", "auto2.example"].map((hd) => at(hd, { email: `twin@${hd}` }));
    expect((await Promise.all(twins.map((t) => browser().signIn(t)))).map((r) => r.to)).toEqual(["/", "/"]);
    await refresh();
    const handles = await Promise.all(twins.map(async (t) => env.snap.members.get((await rowOf(t.sub))!.member_id)!.handle));
    expect(handles.sort()).toEqual(["twin", "twin-2"]);
  });

  test("a join or a request decided by a configuration that is no longer in force is not made", async () => {
    const old = env.snap = await active(env.ctx), p = old.sso.get("google")!;
    const account = (a: Account) => ({ subject: a.sub, email: a.email!, verified: true, tenant: a.hd!, name: null });
    const [auto, ask] = [at("auto.example"), at("ask.example")];
    await apply(provider(TENANTS.replace("domain_auto, teams", "invite_only, teams").replace("domain_approve", "invite_only")));
    const before = await memberIds();
    expect(await join(env.ctx, old, p, account(auto))).toBe("moved");
    expect(await requestToJoin(env.ctx, old, p, account(ask))).toBe("moved");
    expect([await memberIds(), await requestOf(ask)]).toEqual([before, undefined] as never);
    await apply(provider(TENANTS));
  });

  test("domain_approve asks once, however often its person tries, and administrators see it in Needs me", async () => {
    const cal = await plain(), a = at("ask.example", { name: "Cleo" }), before = await memberIds(), count = async (who: Actor) => (await needsMeCount(env.ctx, who)).count;
    const [admin, member] = [await count(ada), await count(cal)];
    const request = await asked(a);
    expect(await asked(a)).toBe(request);
    expect((await requestOf(a)).attempts).toBe(1);
    await env.sql`update signup_requests set last_attempt_at = now() - interval '2 minutes' where id = ${request}`;
    await asked(a);
    expect(await requestOf(a)).toMatchObject({ status: "pending", attempts: 2 });
    expect([await memberIds(), await rowOf(a.sub)]).toEqual([before, undefined] as never);
    expect([await count(ada), await count(cal)]).toEqual([admin + 1, member]);
    const seen = await needsMe(env.ctx, ada);
    expect(seen.signups.find((s) => s.id === request)).toMatchObject({ name: "Cleo", email: a.email, tenant: "ask.example", handle: `j${n}`, teams: ["people"], attempts: 2 });
    expect(seen.signup_teams.map((t) => t.name)).toContain("people");
    expect((await needsMe(env.ctx, cal)).signups).toEqual([]);
    // Its tenant asks no more: it waits on nobody, and cannot be approved.
    await apply(provider(TENANTS.replace("domain_approve", "invite_only")));
    expect((await listSignups(env.ctx, ada)).map((s) => s.id)).not.toContain(request);
    expect(await code(approveSignup(env.ctx, ada, request, {}))).toBe("not_asking");
    await apply(provider(TENANTS));
  });

  test("approving makes the member, in the teams chosen, with the account linked; only an administrator's own session does", async () => {
    const cal = await plain(), a = at("ask.example"), request = await asked(a), before = await memberIds();
    const others: [string, Actor][] = [["a member", cal], ["a claim", { memberId: ada.memberId, sessionKind: "claim", claimId: "cl_x" }],
      ["a lead session", { memberId: ada.memberId, sessionKind: "cli", leadSession: true }], ["a connector", { memberId: ada.memberId, sessionKind: "connector" }]];
    for (const [who, actor] of others) {
      for (const act of [() => listSignups(env.ctx, actor), () => approveSignup(env.ctx, actor, request, {}), () => denySignup(env.ctx, actor, request), () => reopenSignup(env.ctx, actor, request)]) expect([who, await code(act())]).toEqual([who, "forbidden"]);
    }
    expect(await code(approveSignup(env.ctx, ada, request, { teams: ["nobody"] }))).toBe("unknown_team");
    expect(await code(approveSignup(env.ctx, ada, "sr_none", {}))).toBe("not_found");
    expect(await memberIds()).toEqual(before);
    // Two administrators at once: one of them lets the person in.
    const both = await Promise.all([1, 2].map(() => approveSignup(env.ctx, ada, request, { teams: ["agents", "agents"] }).then((r) => r.handle, (e) => (e as Problem).code)));
    expect(both.sort()).toEqual([`j${n}`, "request_answered"]);
    expect(await memberIds()).toHaveLength(before.length + 1);
    expect(await env.sql`select 1 from config_drafts where status = 'open' and title like 'Let @%'`).toHaveLength(0);
    await refresh();
    const who = env.snap.members.get(id(`j${n}`))!;
    expect(who).toMatchObject({ role: "member", teams: ["agents"], name: a.name });
    expect(who.emails).toBeUndefined();
    expect(await requestOf(a)).toMatchObject({ status: "approved", member_id: who.id, decided_by: ada.memberId });
    expect(await rowOf(a.sub)).toMatchObject({ member_id: who.id, linked_via: "domain_approve", linked_by: ada.memberId, live: true });
    const b = browser();
    expect((await b.signIn(a)).to).toBe("/");
    expect((await b.session()).actor.memberId).toBe(who.id);
    expect(await code(denySignup(env.ctx, ada, request))).toBe("request_answered");
    // Its teams, when none are said: the tenant's.
    expect((await approveSignup(env.ctx, ada, await asked(at("ask.example")), {})).teams).toEqual(["people"]);
  });

  test("a denied request stays denied, for domain_auto too, until an administrator reopens it or invites its person", async () => {
    const a = at("ask.example"), request = await asked(a), before = await memberIds();
    await denySignup(env.ctx, ada, request);
    expect((await browser().signIn(a)).to).toBe("/?sign_in=denied");
    expect(await code(approveSignup(env.ctx, ada, request, {}))).toBe("request_answered");
    expect((await needsMe(env.ctx, ada)).signups.map((s) => s.id)).not.toContain(request);
    expect((await listSignups(env.ctx, ada)).find((s) => s.id === request)).toMatchObject({ status: "denied", decided_by: "ada" });
    const auto = provider(TENANTS.replace("domain_approve", "domain_auto"));
    await apply(auto);
    expect((await browser().signIn(a)).to).toBe("/?sign_in=denied");
    expect(await memberIds()).toEqual(before);
    await apply(provider(TENANTS));
    await reopenSignup(env.ctx, ada, request);
    expect(await code(reopenSignup(env.ctx, ada, request))).toBe("request_answered");
    expect((await browser().signIn(a)).to).toBe("/?sign_in=requested");
    await apply(auto);
    expect((await browser().signIn(a)).to).toBe("/");
    expect(await requestOf(a)).toMatchObject({ status: "approved", member_id: (await rowOf(a.sub))!.member_id, decided_by: null });
    await apply(provider(TENANTS));
    // Denied, and then invited by a link all the same.
    const b = at("ask.example"), h = await someone(() => []);
    await denySignup(env.ctx, ada, await asked(b));
    const t = await issueTicketAs(env.ctx, ada, "login", h);
    expect((await browser().signIn(b, { query: `?t=${t.ticket}` })).to).toBe("/");
    expect(await requestOf(b)).toMatchObject({ status: "approved", member_id: id(h), decided_by: ada.memberId });
  });

  test("a join uses up its address: whoever has it next is a member of their own, and is refused once it is on the file", async () => {
    for (const hd of ["auto.example", "ask.example"]) {
      const letIn = async (a: Account) => {
        if (hd === "ask.example") await approveSignup(env.ctx, ada, await asked(a), {});
        expect([hd, (await browser().signIn(a)).to]).toEqual([hd, "/"]);
        await refresh();
        return (await rowOf(a.sub))!;
      };
      const a = at(hd), first = await letIn(a), reused = await letIn({ ...a, sub: `reused-${a.sub}` });
      expect([first.matched_email, reused.matched_email]).toEqual([a.email!, null]);
      expect(reused.member_id).not.toBe(first.member_id);
      const { handle } = env.snap.members.get(first.member_id)!, path = `people/members/${handle}.yaml`;
      await apply({ [path]: `${env.snap.files[path]}emails: [${a.email}]\n` });
      expect([hd, (await browser().signIn({ ...a, sub: `third-${a.sub}` })).to]).toEqual([hd, "/?sign_in=address_used"]);
      // Unlinked, and back by the address: it is still the first account's, though the second has it too.
      await unlinkIdentity(env.ctx, ada, first.id);
      expect((await browser().signIn(a)).to).toBe("/");
      expect(await rowOf(a.sub)).toMatchObject({ member_id: first.member_id, matched_email: a.email, live: true });
    }
  });

  test("an address an account got later is used up too, but never keeps out the account that holds it", async () => {
    const a = at("auto.example"), b = at("auto.example"), renamed = { ...a, email: `new-${a.email}` };
    for (const who of [a, renamed, b]) expect((await browser().signIn(who)).to).toBe("/");
    await refresh();
    const first = (await rowOf(a.sub))!, path = `people/members/${env.snap.members.get(first.member_id)!.handle}.yaml`;
    await apply({ [path]: `${env.snap.files[path]}emails: [${a.email}, ${renamed.email}]\n` });
    expect((await browser().signIn({ ...renamed, sub: `next-${a.sub}` })).to).toBe("/?sign_in=address_used");
    expect(await rowOf(`next-${a.sub}`)).toBeUndefined();
    // Each last seen with the address the other holds, so that whichever row comes first, neither is refused its own.
    for (const [who, email] of [[a, b.email!], [b, a.email!]] as const) expect((await browser().signIn({ ...who, email })).to).toBe("/");
    for (const who of [a, b]) expect(await tx(env.sql, (t) => freeAddress(t, "google", who.sub, who.email!))).toBe(who.email!);
  });

  test("a request whose address is on a member's file, suspended or not, or whose account is linked, is nobody's to answer or reopen", async () => {
    const offered = async (request: string) => [(await needsMe(env.ctx, ada)).signups, (await listSignups(env.ctx, ada)).filter((s) => s.status === "pending")].map((l) => l.some((s) => s.id === request));
    for (const suspended of [false, true]) {
      const a = at("ask.example"), request = await asked(a), denied = at("ask.example"), no = await asked(denied);
      await denySignup(env.ctx, ada, no);
      const count = (await needsMeCount(env.ctx, ada)).count;
      const h = await someone(() => [a.email!, denied.email!]), before = await memberIds();
      if (suspended) await suspend(env.ctx, ada, h, true);
      expect([await offered(request), (await needsMeCount(env.ctx, ada)).count]).toEqual([[false, false], count - 1]);
      for (const input of [{}, { teams: [] }]) expect(await code(approveSignup(env.ctx, ada, request, input))).toBe("address_on_file");
      expect(await code(denySignup(env.ctx, ada, request))).toBe("address_on_file");
      expect(await code(reopenSignup(env.ctx, ada, no))).toBe("address_on_file");
      expect([await memberIds(), (await requestOf(denied)).status]).toEqual([before, "denied"]);
      expect((await browser().signIn(a)).to).toBe(suspended ? "/?sign_in=suspended" : "/");
    }
    // Asked by one sign-in while another linked the account: only by hand here.
    const a = at("ask.example"), h = await someone(() => []);
    await browser().signIn(a, { query: `?t=${(await issueTicketAs(env.ctx, ada, "login", h)).ticket}` });
    await env.sql`insert into signup_requests (id, provider_id, issuer, subject, tenant, email, name) values ('sr_linked', 'google', 'https://accounts.google.com', ${a.sub}, 'ask.example', ${a.email!}, '')`;
    expect(await offered("sr_linked")).toEqual([false, false]);
    for (const input of [{}, { teams: [] }]) expect(await code(approveSignup(env.ctx, ada, "sr_linked", input))).toBe("request_answered");
    await env.sql`update signup_requests set status = 'denied' where id = 'sr_linked'`;
    expect(await code(reopenSignup(env.ctx, ada, "sr_linked"))).toBe("request_answered");
    expect(await env.sql`select 1 from config_drafts where status = 'open' and title like 'Let @%'`).toHaveLength(0);
  });

  test("a denial is taken back only where that leads somewhere", async () => {
    const a = at("ask.example"), request = await asked(a);
    await denySignup(env.ctx, ada, request);
    for (const gone of [TENANTS.replace("domain_approve", "invite_only"), TENANTS.replace(/^ +ask\.example.*\n/m, "")]) {
      await apply(provider(gone));
      expect(await code(reopenSignup(env.ctx, ada, request))).toBe("not_asking");
      expect((await requestOf(a)).status).toBe("denied");
    }
    await apply(provider(TENANTS.replace("domain_approve", "domain_auto")));
    expect(await reopenSignup(env.ctx, ada, request)).toEqual({ id: request, admission: "domain_auto" });
    expect((await browser().signIn(a)).to).toBe("/");
    await apply(provider(TENANTS));
  });

  test("a tenant has so many open requests and new ones an hour; another's are its own", async () => {
    const fill = (count: number, status: string, age: string) => env.sql`
      insert into signup_requests (id, provider_id, issuer, subject, tenant, email, name, status, created_at)
      select 'sr_fill' || i, 'google', 'https://accounts.google.com', 'fill' || i, 'ask.example', 'f' || i || '@ask.example', '', ${status}, now() - ${age}::interval from generate_series(1, ${count}::int) i`;
    const a = at("ask.example"), clear = () => env.sql`delete from signup_requests where id like 'sr_fill%'`;
    for (const [count, status, age] of [[MAX_OPEN, "pending", "1 day"], [MAX_NEW_PER_HOUR, "denied", "1 minute"]] as const) {
      await fill(count, status, age);
      expect([status, (await browser().signIn(a)).to]).toEqual([status, "/?sign_in=requests_full"]);
      await clear();
    }
    await asked(a);
  });

  test("mue signups lists them; signup-approve, signup-deny and signup-reopen answer", async () => {
    const [a, b] = [at("ask.example", { name: 'Al "x"' }), at("ask.example")], [ra, rb] = [await asked(a), await asked(b)];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r, s) => app.fetch(r, s) }), dir = mkdtempSync(`${tmpdir()}/mue-signups-`);
    writeFileSync(`${dir}/config.json`, JSON.stringify({ server: `http://127.0.0.1:${server.port}`, token: await createSession(env.ctx, ada.memberId, "cli") }));
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"], HOME: dir, MUE_CONFIG_DIR: dir }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      return (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join("");
    };
    try {
      expect(await mue("inbox")).toContain(`mue signup-approve|signup-deny ${ra}`);
      expect(await mue("signup-deny", rb)).toContain("denied");
      const list = await mue("signups");
      expect(list).toContain(`${ra} pending ${a.email} "Al \\"x\\"" asks to join with Google (ask.example), as @j${n - 1} in people`);
      expect(list).toMatch(new RegExp(`${rb} denied .*denied by @ada`));
      expect(await mue("signup-reopen", rb)).toContain("open again");
      const before = await memberIds();
      expect(await mue("signup-approve", ra, "--teams", "agents")).toContain("signup approve has no --teams");
      expect([await memberIds(), (await requestOf(a)).status]).toEqual([before, "pending"]);
      expect(await mue("signup-approve", ra, "--team", "agents")).toMatch(new RegExp(`^@j${n - 1} added in \\S+, in agents;`));
      expect(await mue("signup-approve", rb, "--no-teams")).toContain("in no team");
    } finally {
      void server.stop(true);
      Bun.spawnSync(["rm", "-rf", dir]);
    }
  });

  test("going back to an older server deletes open requests and keeps the denied ones", async () => {
    const [open, denied] = [at("ask.example"), at("ask.example")];
    await asked(open);
    await denySignup(env.ctx, ada, await asked(denied));
    const files = (await active(env.ctx)).files;
    await dropSso(env.ctx);
    env.ctx.snapshots.clear();
    expect([await requestOf(open), (await requestOf(denied)).status]).toEqual([undefined, "denied"] as never);
    env.snap = await active(env.ctx);
    await apply({ "secrets.yaml": files["secrets.yaml"]!, [INSTALLATION]: files[INSTALLATION]! });
    expect((await browser().signIn(denied)).to).toBe("/?sign_in=denied");
  });
});

describe("mue login", () => {
  test("a code works once, and only for the terminal whose link it was", async () => {
    const h = await someone(), me: Actor = { memberId: id(h), sessionKind: "browser" }, challenge = sha256("mine");
    const { code: c } = await issueLoginCode(env.ctx, me, challenge);
    expect(c).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(await code(redeemCode(env.ctx, c, "another's", null, "t3"))).toBe("ticket_invalid");
    // Nor as a ticket, by whoever read both the link and the code.
    const plain = c.replace("-", "");
    for (const t of [c, plain, `${challenge}.${plain}`]) expect(await code(redeem(env.ctx, t, ["cli-login", "login"], "cli", null))).toBe("ticket_invalid");
    const r = await redeemCode(env.ctx, ` ${c.toLowerCase().replace("-", " ")} `, "mine", "cli on test", "t3");
    expect((await authenticate(env.ctx, r.token)).actor).toEqual({ memberId: id(h), sessionKind: "cli" });
    expect(await code(redeemCode(env.ctx, c, "mine", null, "t3"))).toBe("ticket_invalid");
    const late = await issueLoginCode(env.ctx, me, challenge);
    await env.sql`update enrolment_tickets set expires_at = now() where challenge = ${challenge}`;
    expect(await code(redeemCode(env.ctx, late.code, "mine", null, "t3"))).toBe("ticket_invalid");
  });

  test("only a person's own browser session gives one, and guesses are limited", async () => {
    const h = await someone(), challenge = sha256("x");
    for (const a of [{ sessionKind: "cli" }, { sessionKind: "claim", claimId: "cl_x" }, { sessionKind: "connector" }, { sessionKind: "browser", untrusted: true }] as Partial<Actor>[]) {
      expect(await code(issueLoginCode(env.ctx, { memberId: id(h), sessionKind: "browser", ...a }, challenge))).toBe("forbidden");
    }
    expect(await code(issueLoginCode(env.ctx, { memberId: id("claude"), sessionKind: "browser" }, challenge))).toBe("forbidden");
    expect(await code(issueLoginCode(env.ctx, { memberId: id(h), sessionKind: "browser" }, "short"))).toBe("bad_challenge");
    for (let i = 0; i < CODES_PER_MINUTE; i++) expect(await code(redeemCode(env.ctx, "AAAA-AAAA", "x", null, "guesser"))).toBe("ticket_invalid");
    expect(await code(redeemCode(env.ctx, "AAAA-AAAA", "x", null, "guesser"))).toBe("rate_limited");
  });

  test("with nobody at the keyboard it prints the link and ends; mue login --code finishes", async () => {
    const h = await someone(), session = await createSession(env.ctx, id(h), "browser");
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r, s) => app.fetch(r, s) });
    const at = `http://127.0.0.1:${server.port}`, dir = mkdtempSync(`${tmpdir()}/mue-login-`);
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"], HOME: dir, MUE_CONFIG_DIR: dir, DISPLAY: ":9" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { ok: p.exitCode === 0, out, err };
    };
    try {
      expect((await mue("login", "--code", "AAAA-AAAA")).err).toContain("run mue login --server <url> first");
      const first = await mue("login", "--server", at);
      expect(first.ok).toBe(true);
      expect(first.out).toContain("mue login --code <code>");
      const link = new URL(/^ {2}(http\S+)$/m.exec(first.out)![1]!);
      expect([link.origin, link.pathname, link.searchParams.has("port")]).toEqual([at, "/login/terminal", false]);
      const { verifier } = JSON.parse(readFileSync(`${dir}/login.json`, "utf8"));
      expect(first.out).not.toContain(verifier);
      const r = await fetch(`${at}/v1/auth/codes`, { method: "POST", headers: { cookie: `mue_session=${session}`, origin: at, "content-type": "application/json" }, body: JSON.stringify({ challenge: link.searchParams.get("challenge") }) });
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect((await mue("login", "--code", "WRNG-CQDE")).err).toContain("ticket_invalid");
      const done = await mue("login", "--code", ((await r.json()) as { code: string }).code);
      expect(done.out).toBe(`logged in to ${at}\n`);
      const { token } = JSON.parse(readFileSync(`${dir}/config.json`, "utf8"));
      expect((await authenticate(env.ctx, token)).actor.memberId).toBe(id(h));
      expect(existsSync(`${dir}/login.json`)).toBe(false);
    } finally {
      void server.stop(true);
      Bun.spawnSync(["rm", "-rf", dir]);
    }
  });

  test("with a person at the keyboard the browser here hands the code back: a wrong one changes nothing, the right one signs in", async () => {
    const h = await someone(), b = browser();
    await b.signIn(work(h), UNCHECKED);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r, s) => app.fetch(r, s) });
    const at = `http://127.0.0.1:${server.port}`, dir = mkdtempSync(`${tmpdir()}/mue-login-`), bin = `${dir}/bin`;
    // A terminal, as far as the command can tell, and a browser that only says which link it was given.
    writeFileSync(`${dir}/tty.ts`, "process.stdin.isTTY = process.stdout.isTTY = true;\n");
    mkdirSync(bin);
    for (const name of ["xdg-open", "open"]) writeFileSync(`${bin}/${name}`, `#!/bin/sh\nprintf %s "$1" > "${dir}/link.part" && mv "${dir}/link.part" "${dir}/link"\n`, { mode: 0o755 });
    const mue = (...args: string[]) => Bun.spawn(["bun", "--preload", `${dir}/tty.ts`, `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: `${bin}:${process.env["PATH"]}`, HOME: dir, MUE_CONFIG_DIR: dir, DISPLAY: ":9", TZ: "UTC" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const p = mue("login", "--server", at);
    try {
      while (!existsSync(`${dir}/link`)) {
        if (p.exitCode !== null) throw new Error(await new Response(p.stderr).text());
        await Bun.sleep(10);
      }
      const link = new URL(readFileSync(`${dir}/link`, "utf8")), listener = `http://127.0.0.1:${link.searchParams.get("port")}`;
      expect((await fetch(listener)).status).toBe(404);
      const wrong = await fetch(`${listener}/?code=WRNG-CQDE`);
      expect([wrong.status, await wrong.text()]).toEqual([400, expect.stringMatching(/^Not signed in: /)]);
      expect([p.exitCode, existsSync(`${dir}/config.json`), existsSync(`${dir}/login.json`)]).toEqual([null, false, true]);
      const { code: c } = await issueLoginCode(env.ctx, (await b.session()).actor, link.searchParams.get("challenge")!);
      const right = await fetch(`${listener}/?code=${c}`);
      expect([right.status, await right.text()]).toEqual([200, expect.stringContaining("Your terminal is signed in")]);
      expect(await p.exited).toBe(0);
      expect(await new Response(p.stdout).text()).toContain(`logged in to ${at}\n`);
      expect(existsSync(`${dir}/login.json`)).toBe(false);
      const { token } = JSON.parse(readFileSync(`${dir}/config.json`, "utf8"));
      const { actor } = await authenticate(env.ctx, token);
      expect(actor.memberId).toBe(id(h));
      // `mue sessions` says when it ends, as Settings does, and says nothing for one that has no end.
      await createSession(env.ctx, id(h), "browser");
      const lines = (await new Response(mue("sessions").stdout).text()).trimEnd().split("\n");
      const end = actor.signIn!.until!.toLocaleString("en-CA", { dateStyle: "short", timeStyle: "short", hour12: false, timeZone: "UTC" });
      expect(lines.map((l) => / ends (.*)$/.exec(l)?.[1] ?? null).sort()).toEqual([end, end, null]);
    } finally {
      p.kill();
      void server.stop(true);
      Bun.spawnSync(["rm", "-rf", dir]);
    }
  });

  test("a browser is opened only where the person can see it", () => {
    expect(browserCommand({ DISPLAY: ":0" }, "linux")).toEqual(["xdg-open"]);
    expect(browserCommand({}, "linux")).toBeNull();
    expect(browserCommand({}, "darwin")).toEqual(["open"]);
    expect(browserCommand({ SSH_CONNECTION: "x", DISPLAY: ":0" }, "darwin")).toBeNull();
    expect(new URL(loginUrl("https://mue.example.com/", "v", 4242)).searchParams.get("port")).toBe("4242");
  });
});

test("who signs in here, and the server's own secrets, are changed by a person who administers Mue, never by an agent, a claim or a lead", async () => {
  // An owner's claim or lead wake acts as an owner only in a restricted channel (ADR 0013): the strongest it can be.
  await apply({ "channels/sivault/channel.yaml": "schema: 1\nid: ch_sivault\ntitle: Vault\naccess:\n  restricted: true\n  grants:\n    work: [member:ada]\n" });
  await apply({ "secrets.yaml": "google-oauth: { delivery: server }\nplain: {}\nspare: { delivery: server }\n" });
  const secrets = (spare: string, plain = "{}") => ({ "secrets.yaml": `google-oauth: { delivery: server }\nplain: ${plain}\n${spare}` });
  const sensitive: Record<string, Record<string, string>> = {
    "a tenant added": provider("      tenants: { evil.example: { admission: domain_auto } }\n"),
    "another client": { [INSTALLATION]: env.snap.files[INSTALLATION]!.replace(CLIENT.clientId, "456.apps.example.com") },
    "a longer session": provider("      reauth_after: 30d\n"),
    "no provider": { [INSTALLATION]: env.snap.files[INSTALLATION]!.replace(/^auth:[\s\S]*/m, "") },
    "another secret of the server's": secrets("spare: { delivery: server }\nmine: { delivery: server }\n"),
    "one more hand on it": secrets("spare: { delivery: server, grants: { edit: [team:agents] } }\n"),
    "back to one a run gets": secrets("spare: { grants: { use: [team:people], reveal: [team:people] } }\n"),
    "its definition gone": secrets(""),
    "an ordinary one made the server's": secrets("spare: { delivery: server }\n", "{ delivery: server }"),
  };
  const ordinary = { [INSTALLATION]: env.snap.files[INSTALLATION]!.replace(/^name: .*$/m, "name: Another"), ...secrets("spare: { delivery: server }\n", "{ description: changed }") };
  const may = (actor: Actor, changes: Record<string, string>) => mayApply(env.snap, validateBundle({ ...env.snap.files, ...changes }, { prior: env.snap }), actor, changes);
  const agents: [string, Actor][] = [
    ["a claim", { memberId: ada.memberId, sessionKind: "claim", claimId: "cl_x", claimChannel: "ch_sivault" }],
    ["a lead session", { memberId: ada.memberId, sessionKind: "cli", leadSession: true, claimChannel: "ch_sivault" }],
    ["a connector", { memberId: ada.memberId, sessionKind: "connector" }],
  ];
  for (const [what, changes] of Object.entries(sensitive)) {
    expect([what, may(ada, changes)]).toEqual([what, { ok: true }]);
    for (const [who, a] of agents) expect([what, who, may(a, changes).ok]).toEqual([what, who, false]);
  }
  for (const [who, a] of agents.slice(0, 2)) expect([who, may(a, ordinary)]).toEqual([who, { ok: true }]);
});

test("an admin agent's own session does not change them either", async () => {
  const bot = "id: mb_sibot\nname: Bot\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n";
  await apply({ "people/members/sibot.yaml": bot });
  const changes = provider("      reauth_after: 3h\n");
  const next = validateBundle({ ...env.snap.files, ...changes }, { prior: env.snap });
  expect(mayApply(env.snap, next, { memberId: id("sibot"), sessionKind: "cli" }, changes)).toEqual({ ok: false, why: expect.stringContaining("never an agent") });
  expect(mayApply(env.snap, next, ada, changes)).toEqual({ ok: true });
});
