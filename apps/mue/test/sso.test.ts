// Sign-in providers, the foundation (ADR 0030): what the configuration takes, who may change an address, a secret for Mue's
// own use, the tables, and the way back. Signing in itself is in sso-sign-in.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parse } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { compile, ConfigError, type Files, type Member } from "../src/domain/config.ts";
import type { Problem } from "../src/domain/problem.ts";
import { droppedSso } from "../src/domain/run-adapters.ts";
import { compileEmails, compileSso, sharedEmails } from "../src/domain/sso.ts";
import { authenticate, createSession } from "../src/server/auth.ts";
import { active, applyRule, bootstrap, createDraft, dropSso, mayApply, mergeDraft, validateBundle } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import * as people from "../src/server/people.ts";
import { deliverSecrets, listSecrets, revealSecret, serverSecret, setSecret } from "../src/server/secrets.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { cpuMs } from "./cpu-time.ts";

let env: TestEnv;
let ada: Actor;
const INSTALLATION = "ops/installation.yaml";
const id = (h: string) => env.snap.byHandle.get(h)!;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as Problem).code ?? String(e));
async function apply(changes: Record<string, string | null>, by: Actor = ada) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "sso test");
  await mergeDraft(env.ctx, by, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}
const person = (h: string, more = "", role = "member") => ({ [`people/members/${h}.yaml`]: `id: mb_sso${h}\nname: ${h}\nkind: human\nrole: ${role}\nteams: [people]\n${more}` });
const SECRETS = "google-oauth: { description: Google sign-in, delivery: server }\nplain: {}\n";
const google = (more = "", type = "google") => `      type: ${type}\n      client_id: "123.apps.example.com"\n      client_secret: google-oauth\n${more}`;
const auth = (provider = google(), name = "google") => ({ [INSTALLATION]: `${env.snap.files[INSTALLATION]!.replace(/^auth:[\s\S]*/m, "").trimEnd()}\nauth:\n  providers:\n    ${name}:\n${provider}` });
/** What the compiler says is wrong with these files over the current ones. */
const problems = (files: Files): string[] => {
  try {
    compile("cf_x", { ...env.snap.files, ...files });
    return [];
  } catch (e) {
    return (e as ConfigError).invalid.map((i) => `${i.path}: ${i.message}`);
  }
};
let n = 0;
/** An account linked to `h`, and a session it signed in. */
async function linked(h: string, o: { issuer?: string; provider?: string; email?: string } = {}) {
  const identity = `mi_${++n}`;
  await env.sql`insert into member_identities (id, provider_id, issuer, subject, member_id, matched_email, linked_via, refresh_token_enc)
                values (${identity}, ${o.provider ?? "google"}, ${o.issuer ?? "https://accounts.google.com"}, ${`sub-${n}`}, ${id(h)}, ${o.email ?? null}, 'invite_email', 'sealed')`;
  const token = await createSession(env.ctx, id(h), "browser");
  await env.sql`update sessions set identity_id = ${identity}, reauth_at = now() + interval '1 day' where member_id = ${id(h)} and identity_id is null`;
  return { identity, token };
}
const row = async (identity: string) => (await env.sql<{ revoked: boolean; revoke_reason: string | null; refresh_token_enc: string | null }[]>`
  select revoked_at is not null revoked, revoke_reason, refresh_token_enc from member_identities where id = ${identity}`)[0]!;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await apply({ "secrets.yaml": SECRETS, ...person("bea", "emails: [bea@acme.example, bea@contractors.example]\n"), ...person("cal"), ...person("dee", "", "admin") });
});
afterAll(() => env.close());

describe("auth: providers:", () => {
  test("a provider, with its defaults and its tenants", () => {
    const at = (more: string) => compile("cf_x", { ...env.snap.files, ...auth(google(more)) }).sso.get("google");
    expect(at("")).toEqual({ id: "google", type: "google", issuer: "https://accounts.google.com", client_id: "123.apps.example.com", client_secret: "google-oauth", tenants: new Map(), refreshCheckMs: 15 * 60_000, reauthAfterMs: null });
    const full = at(`      admission: invite_only
      refresh_check_interval: 5m
      reauth_after: 7d
      tenants:
        acme.example: { admission: domain_auto, teams: [people] }
        contractors.example: { admission: domain_approve }
        gmail.com: { admission: invite_only }
`);
    expect(full).toMatchObject({ refreshCheckMs: 5 * 60_000, reauthAfterMs: 7 * 86_400_000 });
    expect([...full!.tenants]).toEqual([["acme.example", { admission: "domain_auto", teams: ["people"] }], ["contractors.example", { admission: "domain_approve", teams: [] }], ["gmail.com", { admission: "invite_only", teams: [] }]]);
    expect(env.snap.sso.size).toBe(0);
  });

  test("what it refuses, each by name", () => {
    const tenant = (t: string) => google(`      tenants:\n        ${t}\n`);
    const cases: [string, Files, RegExp][] = [
      ["a type Mue does not know", auth(google("", "entra")), /google: unknown type 'entra' \(google\)/],
      ["an unknown secret", auth(google().replace("google-oauth", "nope")), /unknown secret 'nope'/],
      ["a secret a run could be given", auth(google().replace("google-oauth", "plain")), /secret 'plain' needs delivery: server/],
      ["an empty client ID", auth(google().replace("123.apps.example.com", " ")), /client_id is empty/],
      ["a domain mode for everyone", auth(google("      admission: domain_auto\n")), /admission 'domain_auto' needs a tenant/],
      ["a consumer domain, joining at once", auth(tenant("gmail.com: { admission: domain_auto }")), /tenant 'gmail.com': anyone can have an address there/],
      ["a consumer domain, joining on approval", auth(tenant("outlook.com: { admission: domain_approve }")), /tenant 'outlook.com': anyone can have an address there/],
      ["a consumer domain in capitals", auth(tenant("Gmail.com: { admission: domain_auto }")), /tenant 'Gmail.com' is not a domain in lower case/],
      ["a tenant that is no domain", auth(tenant("acme: { admission: domain_auto }")), /tenant 'acme' is not a domain/],
      ["an unknown team", auth(tenant("acme.example: { admission: domain_auto, teams: [nope] }")), /tenant 'acme.example': unknown team 'nope'/],
      ["an unknown mode", auth(tenant("acme.example: { admission: open }")), /installation\.yaml: /],
      ["an unknown key", auth(google("      secret: x\n")), /installation\.yaml: /],
      ["a name that is no slug", auth(google(), "Google"), /a provider's name is at most 31/],
      ["a check that never rests", auth(google("      refresh_check_interval: 0s\n")), /refresh_check_interval is from 1m to 365d/],
      ["no duration", auth(google("      reauth_after: soon\n")), /reauth_after: invalid duration 'soon'/],
      ["a session no clock can hold", auth(google("      reauth_after: 99999999999d\n")), /reauth_after is from 1m to 365d/],
    ];
    for (const [what, files, says] of cases) expect([what, problems(files).join("\n")]).toEqual([what, expect.stringMatching(says)]);
  });

  test("a team a tenant names is not deleted under it", async () => {
    await people.createTeam(env.ctx, ada, "guests");
    env.snap = await active(env.ctx);
    await apply(auth(google("      tenants:\n        acme.example: { admission: domain_auto, teams: [guests] }\n")));
    expect(await code(people.deleteTeam(env.ctx, ada, "guests"))).toBe("config_invalid");
  });

  test("a name keeps its issuer once accounts are linked under it, even through taking it out", async () => {
    await apply(auth());
    const { identity } = await linked("cal", { issuer: "https://login.example.com" });
    const back = env.snap.files[INSTALLATION]!;
    await apply({ [INSTALLATION]: back.replace(/^auth:[\s\S]*/m, "") });
    expect(env.snap.sso.size).toBe(0);
    const again = await createDraft(env.ctx, ada.memberId, { [INSTALLATION]: back }, "back");
    const merge = () => mergeDraft(env.ctx, ada, again.id, again.version, again.diff_hash);
    const refusal = await merge().then(() => null, (e) => e as Problem);
    expect(refusal?.code).toBe("config_invalid");
    expect(JSON.stringify(refusal)).toContain("people linked accounts of https://login.example.com under this name");
    // Revoked, it still says whose name this was.
    await env.sql`update member_identities set revoked_at = now() where id = ${identity}`;
    expect(await code(merge())).toBe("config_invalid");
    // Another name is free, and so is the same one for the issuer it had.
    await apply(auth(google(), "google-2"));
    await env.sql`update member_identities set issuer = 'https://accounts.google.com' where id = ${identity}`;
    await apply(auth());
    expect(env.snap.sso.has("google")).toBe(true);
  });
});

describe("emails:", () => {
  test("a person's, in lower case, on one file, once", () => {
    const cases: [string, Files, RegExp | null][] = [
      ["another address", person("cal", "emails: [cal@acme.example]\n"), null],
      ["none", person("cal", "emails: []\n"), null],
      ["capitals", person("cal", "emails: [Cal@acme.example]\n"), /cal\.yaml: emails: 'Cal@acme.example' is written 'cal@acme.example'/],
      ["spaces", person("cal", "emails: [' cal@acme.example']\n"), /is written 'cal@acme.example'/],
      ["no address", person("cal", "emails: [cal]\n"), /'cal' is not an address/],
      ["a letter that only looks like one", person("cal", "emails: ['\u212Aal@acme.example']\n"), /is not an address/],
      ["twice", person("cal", "emails: [cal@acme.example, cal@acme.example]\n"), /cal\.yaml: emails: 'cal@acme.example' is listed twice/],
      ["not a list", person("cal", "emails: cal@acme.example\n"), /cal\.yaml: /],
      ["an agent's", { "people/members/bot.yaml": "id: mb_ssobot\nname: Bot\nkind: agent\nrole: member\nsteward: ada\nemails: [bot@acme.example]\n" }, /only a person signs in/],
    ];
    for (const [what, files, says] of cases) expect([what, problems(files).join("\n")]).toEqual([what, says ? expect.stringMatching(says) : ""]);
  });

  test("whoever may not read people's files gets the same answer for an address that is taken as for one that is not", async () => {
    const app = buildApp(env.ctx), token = await createSession(env.ctx, id("cal"), "cli");
    const call = async (method: string, path: string, body: unknown) => {
      const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const probe = (email: string) => person("probe", `emails: [${email}]\n`), gone = { "people/members/bea.yaml": null };
    for (const email of ["bea@acme.example", "free@acme.example"]) for (const files of [probe(email), { ...probe(email), ...gone }]) {
      expect(await call("POST", "/v1/config/validate", { files })).toEqual({ status: 200, body: { ok: true } });
      expect((await call("POST", "/v1/config/drafts", { title: "probe", files })).status).toBe(200);
      const d = await call("POST", "/v1/config/drafts", { title: "probe", files: person("probe") });
      expect((await call("PATCH", `/v1/config/drafts/${d.body["id"]}`, { version: d.body["version"], files })).status).toBe(200);
    }
    // Nor does an attempt to merge say whether a guess at someone's addresses is right, from a claim or a chat message either.
    const bea = env.snap.files["people/members/bea.yaml"]!, cal = id("cal");
    const says = async (actor: Actor, text: string) => {
      const d = await createDraft(env.ctx, actor, { "people/members/bea.yaml": text }, "guess");
      return mergeDraft(env.ctx, actor, d.id, d.version, d.diff_hash).then(() => "merged", (e) => (e as Problem).message);
    };
    for (const actor of [{ memberId: cal, sessionKind: "browser" }, { memberId: cal, sessionKind: "claim", claimId: "cl_x", claimChannel: "ch_x" }, { memberId: cal, sessionKind: "connector" }] as Actor[]) {
      const right = await says(actor, bea.replace("name: bea", "name: Bea"));
      expect(right).toContain("needs an installation admin");
      expect(await says(actor, bea.replace("name: bea", "name: Bea").replace("bea@acme", "guess@acme"))).toBe(right);
    }
  });

  test("an address on two files: an administrator is told which at validate, and no revision takes it", async () => {
    const twice = person("cal", "emails: [bea@acme.example]\n");
    const says = { code: "config_invalid", invalid: [{ path: "people/members/cal.yaml", message: "emails: 'bea@acme.example' is also on people/members/bea.yaml: an address is one person's" }] };
    const dee: Actor = { memberId: id("dee"), sessionKind: "browser" };
    const token = await createSession(env.ctx, dee.memberId, "cli");
    const res = await buildApp(env.ctx).fetch(new Request("http://test/v1/config/validate", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ files: twice }) }));
    expect([res.status, await res.json()]).toEqual([422, expect.objectContaining(says)]);
    expect(await code(createDraft(env.ctx, dee, twice, "twice"))).toBe("config_invalid");
    // A member's draft, which did not say so, merged by an administrator.
    const d = await createDraft(env.ctx, { memberId: id("cal"), sessionKind: "browser" }, twice, "twice");
    expect(await code(mergeDraft(env.ctx, dee, d.id, d.version, d.diff_hash))).toBe("config_invalid");
    // Two drafts, each fine alone.
    const [a, b] = [await createDraft(env.ctx, dee, person("one", "emails: [new@acme.example]\n"), "a"), await createDraft(env.ctx, dee, person("two", "emails: [new@acme.example]\n"), "b")];
    await mergeDraft(env.ctx, dee, a.id, a.version, a.diff_hash);
    expect(await code(mergeDraft(env.ctx, dee, b.id, b.version, b.diff_hash))).toBe("config_invalid");
    env.snap = await active(env.ctx);
    // What Mue activates itself: a rule's revision, and the first one.
    expect(await code(applyRule(env.ctx, { rule: "people.own_agent", requestedBy: id("cal") }, person("three", "emails: [new@acme.example]\n") as Files, async () => {}))).toBe("config_invalid");
    expect(await code(env.sql.begin(async (t) => {
      await t`delete from config_active`;
      const ctx = { ...env.ctx, sql: { begin: (f: (x: unknown) => unknown) => f(t) } } as unknown as typeof env.ctx;
      await bootstrap(ctx, { ...env.snap.files, ...twice } as Files);
    }))).toBe("config_invalid");
    expect((await active(env.ctx)).rev).toBe(env.snap.rev);
  });

  test("changed from a member's own session only, whatever role a claim, wake or chat message acts with", async () => {
    await apply({ "channels/vault/channel.yaml": "schema: 1\nid: ch_ssovault\ntitle: Vault\naccess: { restricted: true }\n" });
    const dee = id("dee"), claimChannel = "ch_ssovault";
    const actors: [string, Actor, boolean][] = [
      ["their own session", { memberId: dee, sessionKind: "browser" }, true],
      ["a claim that acts as an admin", { memberId: dee, sessionKind: "claim", claimId: "cl_x", claimChannel }, false],
      ["a wake that acts as an admin", { memberId: dee, sessionKind: "cli", leadSession: true, claimChannel }, false],
      ["a chat message", { memberId: dee, sessionKind: "connector" }, false],
      ["a claim of an owner", { memberId: ada.memberId, sessionKind: "claim", claimId: "cl_x", claimChannel }, false],
    ];
    const bea = env.snap.files["people/members/bea.yaml"]!;
    const edits: Record<string, Record<string, string | null>> = {
      "adds one": { "people/members/bea.yaml": bea.replace("[bea@", "[eve@acme.example, bea@") },
      "takes one out": { "people/members/bea.yaml": bea.replace("bea@acme.example, ", "") },
      "takes the key out": { "people/members/bea.yaml": bea.replace(/^emails:.*\n/m, "") },
      "moves them to another person": { "people/members/bea.yaml": bea.replace(/^emails:.*\n/m, ""), ...person("cal", "emails: [bea@acme.example]\n") },
      "a new person with one": person("eve", "emails: [eve@acme.example]\n"),
      "the same person under a new handle, with one more": { "people/members/bea.yaml": null, "people/members/beatrice.yaml": bea.replace("[bea@", "[eve@acme.example, bea@") },
    };
    const may = (actor: Actor, changes: Record<string, string | null>) => {
      const files = { ...env.snap.files };
      for (const [p, t] of Object.entries(changes)) if (t === null) delete files[p]; else files[p] = t;
      return mayApply(env.snap, validateBundle(files, { prior: env.snap }), actor, changes);
    };
    for (const [who, actor, ok] of actors) for (const [what, changes] of Object.entries(edits)) expect([who, what, may(actor, changes).ok]).toEqual([who, what, ok]);
    // What leaves the addresses as they are is judged as before.
    const claim = actors[1]![1];
    expect(may(claim, { "people/members/bea.yaml": bea.replace("name: bea", "name: Beatrice").replace("bea@acme.example, bea@contractors.example", "bea@contractors.example, bea@acme.example") }).ok).toBe(true);
    expect(may(claim, { "people/members/bea.yaml": null, "people/members/beatrice.yaml": bea }).ok).toBe(true);
    // The merge asks the same.
    const d = await createDraft(env.ctx, claim, edits["adds one"]!, "from a claim");
    expect(await code(mergeDraft(env.ctx, { ...claim, claimId: undefined } as unknown as Actor, d.id, d.version, d.diff_hash))).toBe("forbidden");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    env.snap = await active(env.ctx);
    expect(env.snap.members.get(id("bea"))!.emails).toContain("eve@acme.example");
  });

  test("an owner's need an owner", () => {
    const path = "people/members/ada.yaml", changes = { [path]: `${env.snap.files[path]!.trimEnd()}\nemails: [ada@acme.example]\n` };
    const next = validateBundle({ ...env.snap.files, ...changes }, { prior: env.snap });
    expect(mayApply(env.snap, next, { memberId: id("dee"), sessionKind: "browser" }, changes).ok).toBe(false);
    expect(mayApply(env.snap, next, ada, changes).ok).toBe(true);
  });
});

test("thousands of addresses and tenants are each looked at once", () => {
  // Any member or claim may send these to validate. The checks alone, not the YAML, which would take most of the time: so
  // `n` is large enough for a walk of the whole list per entry to go well over. CPU time, best of 3.
  const n = 10_000;
  const best = (f: () => unknown) => Math.min(...[0, 1, 2].map(() => cpuMs(f)));
  const member = (handle: string, emails: string[]) => ({ handle, kind: "human", emails }) as unknown as Member;
  const list = Array.from({ length: n }, (_, i) => `a${i}@acme.example`);
  const twice = [member("cal", [...list, ...list])];
  const found: { path: string; message: string }[] = [];
  compileEmails(twice, found);
  expect(found).toHaveLength(n);
  expect(best(() => compileEmails(twice, []))).toBeLessThan(200);
  const members = list.map((email, i) => member(`p${i}`, [email, "same@acme.example"]));
  expect(sharedEmails(members)).toHaveLength(n - 1);
  expect(best(() => sharedEmails(members))).toBeLessThan(200);
  const def = { type: "google", client_id: "c", client_secret: "s", tenants: Object.fromEntries(list.map((_, i) => [`t${i}.example`, { admission: "domain_auto" as const, teams: [`no${i}`] }])) };
  const sso = (invalid: (message: string) => void) => compileSso({ google: def }, new Map(), new Map(), invalid);
  const said: string[] = [];
  expect(sso((m) => said.push(m)).get("google")!.tenants.size).toBe(n);
  expect(said).toHaveLength(n + 1); // each unknown team, and the secret
  expect(best(() => sso(() => {}))).toBeLessThan(200);
});

describe("delivery: server", () => {
  test("no run and no person is given one by its definition or by a channel", () => {
    const secret = (body: string) => ({ "secrets.yaml": `${SECRETS}own: { delivery: server, ${body} }\n` });
    const cases: [string, Files, RegExp | null][] = [
      ["edit", secret("grants: { edit: [member:cal], use: [], reveal: [] }"), null],
      ["use", secret("grants: { use: [member:cal] }"), /own: delivery 'server' takes no use grant/],
      ["reveal", secret("grants: { reveal: [member:ada] }"), /own: delivery 'server' takes no reveal grant/],
      ["agents", secret("agent_visible: true"), /own: delivery 'server' takes no agent_visible/],
      ["code steps", secret("script_env: true"), /own: delivery 'server' takes no script_env/],
      ["a channel", { "channels/general/channel.yaml": `${env.snap.files["channels/general/channel.yaml"]!.trimEnd()}\naccess: { secrets: [google-oauth] }\n` }, /secret 'google-oauth' is Mue's own/],
    ];
    for (const [what, files, says] of cases) expect([what, problems(files).join("\n")]).toEqual([what, says ? expect.stringMatching(says) : ""]);
  });

  test("set by who may edit it, read by Mue alone, and listed with the provider it serves", async () => {
    await apply({ ...auth(), "secrets.yaml": "google-oauth: { delivery: server, grants: { edit: [member:cal] } }\nplain: {}\n" });
    const cal: Actor = { memberId: id("cal"), sessionKind: "browser" };
    await setSecret(env.ctx, cal, "google-oauth", "client-secret");
    expect(await serverSecret(env.ctx, "google-oauth")).toBe("client-secret");
    for (const a of [ada, cal]) expect(await code(revealSecret(env.ctx, a, "google-oauth"))).toBe("forbidden");
    const mine = (await listSecrets(env.ctx, ada)).find((s) => s.name === "google-oauth")!;
    expect(mine).toMatchObject({ delivery: "server", connections: ["sign-in with google"], can: { set: true, reveal: false } });
    expect(JSON.stringify(mine)).not.toContain("client-secret");
  });

  test("a run pinned to when it was a run's own is refused it", async () => {
    const path = "channels/dev/review/channel.yaml", was = env.snap.files[path]!, codex = id("codex");
    await apply({
      "secrets.yaml": "google-oauth: { delivery: server }\nplain: { agent_visible: true, grants: { use: [member:codex], reveal: [member:codex] } }\n",
      [path]: was.replace("  run: {", "  secrets: [plain]\n  run: {").replace("access:\n  grants:", "access:\n  secrets: [plain]\n  grants:"),
    });
    await setSecret(env.ctx, ada, "plain", "a-value");
    await env.sql`insert into hosts (member_id, adverts) values (${codex}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 2, runs: [{ provider: "codex", model: "gpt-6.1-sol", efforts: ["high"] }] } as never)})`;
    await w.postRoot(env.ctx, ada, "dev/review", { title: "needs a secret", body: "" });
    const o = (await w.offer(env.ctx, codex))!;
    await w.hostClaimActivate(env.ctx, codex, o.claim_id);
    expect((await deliverSecrets(env.ctx, codex, o.claim_id)).secrets).toHaveLength(1);
    await apply({ [path]: was, "secrets.yaml": "google-oauth: { delivery: server }\nplain: { delivery: server }\n" });
    expect(await deliverSecrets(env.ctx, codex, o.claim_id)).toEqual({ secrets: [], refused: [{ name: "plain", reason: "the server's own (delivery: server)" }] });
  });
});

describe("linked accounts", () => {
  test("an account and an address are linked once per provider", async () => {
    await linked("cal", { email: "cal@acme.example" });
    expect(await code(linked("bea", { email: "cal@acme.example" }))).toBe("23505");
    await linked("bea", { email: "cal@acme.example", provider: "other" });
    expect(await code(env.sql`insert into member_identities (id, provider_id, issuer, subject, member_id, linked_via) values ('mi_dup', 'google', 'https://accounts.google.com', ${`sub-${n - 2}`}, ${id("bea")}, 'self')`)).toBe("23505");
    // No address: as many as there are accounts.
    await linked("bea");
    await linked("bea");
  });

  test("a suspension and a removal revoke them and forget their refresh tokens; a restore brings none back", async () => {
    await apply({ ...person("sus"), ...person("gone") });
    const s = await linked("sus"), g = await linked("gone"), other = await linked("cal");
    // One unlinked before keeps when and why.
    const old = await linked("sus");
    await env.sql`update member_identities set revoked_at = '2026-01-01', revoke_reason = 'self' where id = ${old.identity}`;
    await people.suspend(env.ctx, ada, "sus", true);
    await people.suspend(env.ctx, ada, "sus", false);
    await people.remove(env.ctx, ada, "gone");
    expect(await row(s.identity)).toEqual({ revoked: true, revoke_reason: "suspended", refresh_token_enc: null });
    expect(await row(g.identity)).toEqual({ revoked: true, revoke_reason: "removed", refresh_token_enc: null });
    expect(await row(old.identity)).toEqual({ revoked: true, revoke_reason: "self", refresh_token_enc: null });
    expect(await row(other.identity)).toEqual({ revoked: false, revoke_reason: null, refresh_token_enc: "sealed" });
    expect(await code(authenticate(env.ctx, s.token))).toBe("unauthenticated");
    env.snap = await active(env.ctx);
  });
});

describe("going back to a server from before", () => {
  test("takes out what it refuses and nothing else, however it is written", () => {
    const FILES: Files = {
      [INSTALLATION]: "name: Mue # ours\n\"auth\": { providers: { google: { type: google, client_id: x, client_secret: s } } }\ndefault_owner: ada\n",
      "secrets.yaml": "# rotated yearly\ns: { delivery: server }\nt:\n  delivery: \"server\" # Mue's\n  description: T\nu: { delivery: env }\nv: {}\n",
      "people/members/bea.yaml": "id: mb_x\nname: Bea # her name\nkind: human\nrole: member\nemails:\n  - bea@acme.example\n",
      "people/members/cal.yaml": "id: mb_y\nname: Cal\nkind: human\nrole: member\n",
      "channels/general/prompt.md": "auth: emails: delivery: server",
    };
    const out = droppedSso(FILES);
    expect(Object.keys(out).sort()).toEqual([INSTALLATION, "people/members/bea.yaml", "secrets.yaml"]);
    expect(out[INSTALLATION]).toBe("name: Mue # ours\ndefault_owner: ada\n");
    expect(out["people/members/bea.yaml"]).toBe("id: mb_x\nname: Bea # her name\nkind: human\nrole: member\n");
    expect(out["secrets.yaml"]).toContain("# rotated yearly");
    expect(parse(out["secrets.yaml"]!)).toEqual({ s: {}, t: { description: "T" }, u: { delivery: "env" }, v: {} });
    expect(droppedSso({ ...FILES, ...out })).toEqual({});
    // The only key of its file.
    expect(parse(droppedSso({ [INSTALLATION]: "auth: { providers: {} }\n" })[INSTALLATION]!)).toEqual({});
    // Shared with another part of the file: named, never skipped.
    expect(() => droppedSso({ "people/members/bea.yaml": "id: mb_x\nemails: &e [bea@acme.example]\nteams: *e\n" })).toThrow(/people\/members\/bea\.yaml: what sign-in providers added cannot be taken out/);
  });

  for (const [what, files] of Object.entries<() => Files>({
    "emails: alone": () => person("cal", "emails: [cal@acme.example]\n"),
    "emails: in an escaped key": () => person("cal", "\"\\x65mails\": [cal@acme.example]\n"),
    "delivery: server alone": () => ({ "secrets.yaml": "plain: { delivery: server }\n" }),
    "auth: and its secret": () => ({ ...auth(), "secrets.yaml": SECRETS }),
  })) test(`drop-sso rewrites a revision with ${what}`, async () => {
    await apply({ [INSTALLATION]: env.snap.files[INSTALLATION]!.replace(/^auth:[\s\S]*/m, ""), "secrets.yaml": "plain: {}\n", ...person("bea"), ...person("cal") });
    await dropSso(env.ctx);
    env.ctx.snapshots.clear();
    await apply(files());
    expect((await dropSso(env.ctx)).revisions).toBe(1);
    env.ctx.snapshots.clear();
    env.snap = await active(env.ctx);
    expect([env.snap.sso.size, [...env.snap.members.values()].filter((m) => m.emails).length, [...env.snap.secrets.values()].filter((s) => s.delivery).length]).toEqual([0, 0, 0]);
    for (const r of await env.sql<{ files: Files }[]>`select files from config_revisions`) expect(droppedSso(r.files)).toEqual({});
  });

  test("ends the sessions only the newer server ends in time, and unlinks every account", async () => {
    const a = await linked("bea"), plain = await createSession(env.ctx, id("bea"), "browser");
    const capped = await createSession(env.ctx, id("cal"), "cli");
    await env.sql`update sessions set reauth_at = now() + interval '1 day' where member_id = ${id("cal")} and kind = 'cli'`;
    const r = await dropSso(env.ctx);
    expect(r.sessions).toBeGreaterThanOrEqual(2);
    expect(r.identities).toBeGreaterThanOrEqual(1);
    for (const t of [a.token, capped]) expect(await code(authenticate(env.ctx, t))).toBe("unauthenticated");
    expect((await authenticate(env.ctx, plain)).actor.memberId).toBe(id("bea"));
    expect(await row(a.identity)).toEqual({ revoked: true, revoke_reason: "drop-sso", refresh_token_enc: null });
    expect(await env.sql`select 1 from member_identities where revoked_at is null or refresh_token_enc is not null`).toHaveLength(0);
    expect(await dropSso(env.ctx)).toEqual({ revisions: 0, sessions: 0, identities: 0 });
  });
});
