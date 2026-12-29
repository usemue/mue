// Email's configuration (ADR 0019, 0021): ops/email.yaml, the routing table ops/email/<domain>.yaml (installation admins
// only), the legacy per-channel ops.email that stored revisions still hold, the move between them, the send grant
// (nobody by default, admins only in a restricted channel), and migration 0047 on a seeded database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { moveChannel } from "../src/domain/channel-move.ts";
import { compile, contentHash, type Files } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, applyChanges, createDraft, mergeDraft, snapshotFor } from "../src/server/config.ts";
import { createSession } from "../src/server/auth.ts";
import * as email from "../src/server/email.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSesMock, type SesMock } from "./ses-mock.ts";

let env: TestEnv;
let files: Files;
let mock: SesMock;
beforeAll(async () => {
  env = await testEnv();
  // The admin status reads the staging bucket: the mock's, never AWS.
  mock = startSesMock();
  env.ctx.emailOptions = mock.providerOptions();
  files = (await active(env.ctx)).files;
});
afterAll(async () => {
  await mock.stop();
  await env.close();
});

const SETUP = "domain: mue.example\nbucket: mue-uploads\ninbound_topic: arn:aws:sns:ca-central-1:123456789012:in\nevents_topic: arn:aws:sns:ca-central-1:123456789012:ev\nconfiguration_set: mue-email\n";
const TABLE = "ops/email/mue.example.yaml";
const general = (extra: string) => ({ "channels/general/channel.yaml": `${files["channels/general/channel.yaml"]}${extra}` });
const errors = (changes: Files, o: Parameters<typeof compile>[2] = {}): string => {
  try {
    compile("cf", { ...files, ...changes }, o);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};
const code = (e: unknown) => (e instanceof Problem ? `${e.status} ${e.message} ${JSON.stringify(e.extra?.["invalid"] ?? "")}` : String(e));

describe("ops/email.yaml and its routing table (ADR 0021)", () => {
  test("a valid setup compiles with its defaults and its table: exact, pattern, catch-all, name and senders per route", () => {
    const table = "routes:\n  - address: support\n    channel: general\n    display_name: Support\n    senders: [acme.example]\n  - pattern: 'dev*'\n    channel: '#routines'\ncatch_all: { channel: routines/scout, display_name: Intake }\n";
    const snap = compile("cf", { ...files, "ops/email.yaml": SETUP, [TABLE]: table });
    expect(snap.email).toMatchObject({ domain: "mue.example", inbound: "in.mue.example", region: "ca-central-1", prefix: "email-in/", limits: { max_bytes: 25 * 1024 * 1024 } });
    const t = snap.email!.routes;
    expect(t).toMatchObject({ file: TABLE, legacy: false, warnings: [] });
    expect(t.exact.get("support")).toMatchObject({ channel: snap.byPath.get("general"), display_name: "Support", senders: ["acme.example"], at: "routes[0]" });
    expect(t.patterns.map((p) => [p.match, p.channel])).toEqual([["dev*", snap.byPath.get("routines")!]]);
    expect(t.catchAll).toMatchObject({ channel: snap.byPath.get("routines/scout"), display_name: "Intake", senders: "anyone" });
    expect(compile("cf", { ...files, "ops/email.yaml": SETUP, [TABLE]: "catch_all: general\n" }).email!.routes.catchAll!.channel).toBe(snap.byPath.get("general")!);
    expect(compile("cf", files).email).toBeNull();
  });

  test("invalid setups and routes are refused with why, naming the file", () => {
    expect(errors({ "ops/email.yaml": SETUP.replace("ca-central-1:123456789012:in", "us-east-1:123456789012:in") })).toMatch(/inbound_topic is an SNS topic ARN in ca-central-1/);
    expect(errors({ "ops/email.yaml": `${SETUP}prefix: ../x\n` })).toMatch(/prefix/);
    expect(errors({ "ops/email.yaml": `${SETUP}limits: { max_bytes: 40000000 }\n` })).toMatch(/max_bytes/);
    expect(errors({ "ops/email.yaml": `${SETUP}secret: nope\n` })).toMatch(/unknown secret 'nope'/);
    expect(errors({ "ops/email.yaml": `${SETUP}smtp: true\n` })).not.toBe("");
    const route = (r: string) => errors({ "ops/email.yaml": SETUP, [TABLE]: `routes:\n  - ${r}\n` });
    expect(route("{ address: support, channel: general, senders: [shop.xn--p1ai] }")).toBe("");
    expect(route("{ address: support, channel: general, senders: [shop.xn--] }")).toMatch(/ops\/email\/mue.example.yaml: routes\[0\]: senders: 'shop.xn--' is not a domain name/);
    expect(route("{ address: sup+port, channel: general }")).toMatch(/no '\+'/);
    expect(route("{ address: support, channel: general, display_name: 'a\"b' }")).toMatch(/display_name/);
    expect(route("{ address: support, channel: nowhere }")).toMatch(/routes\[0\]: unknown channel 'nowhere'/);
    expect(route("{ address: support, pattern: 'dev*', channel: general }")).toMatch(/one of address or pattern/);
    expect(route("{ channel: general }")).toMatch(/one of address or pattern/);
    for (const p of ["'*'", "'d*v*'", "'dev+*'", "dev"]) expect(route(`{ pattern: ${p}, channel: general }`)).toMatch(/is a local part with one '\*'/);
    // A pattern no routed local part matches is dead (and would only make false overlaps): refused, saying why.
    for (const p of ["'*-'", "'-*'", "'x*.'", "'a..*'", `'${"a".repeat(64)}*'`]) expect(route(`{ pattern: ${p}, channel: general }`)).toMatch(/routes\[0\]: pattern '.*' matches no address Mue routes: a local part starts and ends with a letter or digit, has no '\.\.', and is at most 64 characters/);
    expect(errors({ [TABLE]: "catch_all: general\n" })).toMatch(/a routing table needs the installation's ops\/email.yaml/);
    expect(errors({ "ops/email.yaml": SETUP, "ops/email/other.example.yaml": "catch_all: general\n" })).toMatch(/routes for in.mue.example live in ops\/email\/mue.example.yaml; another domain needs its own SES identity and MX/);
  });

  test("a route's channel is any channel reference: a path, '#path', '/path' or a channel ID", () => {
    const snap = compile("cf", files);
    const scout = snap.byPath.get("routines/scout")!, general = snap.byPath.get("general")!;
    for (const [ref, id] of [["routines/scout", scout], ["'#routines/scout'", scout], ["/routines/scout", scout], [scout, scout], [general, general]] as const) {
      const t = compile("cf", { ...files, "ops/email.yaml": SETUP, [TABLE]: `routes:\n  - { address: support, channel: ${ref} }\ncatch_all: ${ref}\n` }).email!.routes;
      expect([ref, t.exact.get("support")!.channel, t.catchAll!.channel]).toEqual([ref, id, id]);
      expect(compile("cf", { ...files, "ops/email.yaml": SETUP, [TABLE]: `catch_all: { channel: ${ref} }\n` }).email!.routes.catchAll!.channel).toBe(id);
    }
    expect(errors({ "ops/email.yaml": SETUP, [TABLE]: "catch_all: ch_nowhere\n" })).toMatch(/catch_all: unknown channel 'ch_nowhere'/);
  });

  test("moving a channel rewrites the routes to it and its sub-channels, and the table still compiles", () => {
    const table = "routes:\n  - { address: support, channel: routines }\n  - { pattern: 'scout*', channel: '#routines/scout' }\n  - { address: help, channel: general }\ncatch_all: { channel: routines/scout, display_name: Intake }\n";
    const before = { ...files, "ops/email.yaml": SETUP, [TABLE]: table };
    const was = compile("cf", before);
    const targets = (s: typeof was) => [...[...s.email!.routes.exact.values(), ...s.email!.routes.patterns].map((r) => r.channel), s.email!.routes.catchAll?.channel];
    const m = moveChannel(before, "routines", "general");
    expect(m.changes[TABLE]).toBe("routes:\n  - { address: support, channel: general/routines }\n  - { pattern: 'scout*', channel: '#general/routines/scout' }\n  - { address: help, channel: general }\ncatch_all: { channel: general/routines/scout, display_name: Intake }\n");
    const after = compile("cf", applyChanges(before, m.changes), { fresh: true, prior: was });
    expect(targets(after)).toEqual(targets(was));
    // A parent move with a string catch-all: the routed channel is a sub-channel of the one moved.
    const flat = { ...before, [TABLE]: "catch_all: routines/scout\n" };
    const up = moveChannel(flat, "routines", "dev");
    expect(up.changes[TABLE]).toBe("catch_all: dev/routines/scout\n");
    expect(compile("cf", applyChanges(flat, up.changes), { fresh: true, prior: compile("cf", flat) }).email!.routes.catchAll!.channel).toBe(was.byPath.get("routines/scout")!);
    // Routes elsewhere, and a table with no route into the moved channels, are left byte for byte.
    expect(moveChannel({ ...before, [TABLE]: "catch_all: general\n" }, "routines", "dev").changes[TABLE]).toBeUndefined();
  });

  test("overlapping routes are errors naming the file and both routes", () => {
    const dup = errors({ "ops/email.yaml": SETUP, [TABLE]: "routes:\n  - { address: support, channel: general }\n  - { address: support, channel: routines }\n" });
    expect(dup).toContain("ops/email/mue.example.yaml: routes[0] and routes[1] are both the exact address support");
    const pat = errors({ "ops/email.yaml": SETUP, [TABLE]: "routes:\n  - { pattern: 'dev*', channel: general }\n  - { pattern: '*ops', channel: routines }\n" });
    expect(pat).toContain("ops/email/mue.example.yaml: routes[0] 'dev*' and routes[1] '*ops' have the same literal length (3) and both match devxops");
  });

  test("routes that change nothing are warnings, never refusals", () => {
    const snap = compile("cf", { ...files, "ops/email.yaml": SETUP, [TABLE]: "routes:\n  - { pattern: 'dev*', channel: general }\n  - { pattern: 'dev-*', channel: general }\n  - { pattern: 'x*', channel: routines }\ncatch_all: routines\n" });
    expect(snap.email!.routes.warnings).toEqual([
      "ops/email/mue.example.yaml: routes[1] 'dev-*' changes nothing: without it, every address it matches goes to #general through routes[0] 'dev*' with the same name and senders",
      "ops/email/mue.example.yaml: routes[2] 'x*' changes nothing: without it, every address it matches goes to #routines through catch_all with the same name and senders",
    ]);
  });

  test("an experiment router takes no mail", () => {
    const exp = Object.entries(files).find(([p, t]) => p.startsWith("channels/") && /experiment:/.test(t));
    if (!exp) return;
    const path = exp[0].slice("channels/".length, -"/channel.yaml".length);
    expect(errors({ "ops/email.yaml": SETUP, [TABLE]: `catch_all: ${path}\n` })).toMatch(/experiment router/);
  });
});

describe("a channel's ops.email: read from stored revisions, refused in new configuration", () => {
  const routines = (address: string) => ({ "channels/routines/channel.yaml": files["channels/routines/channel.yaml"]!.replace("ops:\n", `ops:\n  email: { address: ${address} }\n`) });
  const legacy = (): Files => ({ "ops/email.yaml": SETUP, ...general("ops:\n  email: { address: support, display_name: Support, senders: [acme.example] }\n"), ...routines("sales") });

  test("a revision from before routing compiles: each ops.email is an exact route with its name and senders", () => {
    const snap = compile("cf", { ...files, ...legacy() });
    const t = snap.email!.routes;
    expect(t.legacy).toBe(true);
    expect(t.exact.get("support")).toMatchObject({ channel: snap.byPath.get("general"), display_name: "Support", senders: ["acme.example"] });
    expect(t.exact.get("sales")!.channel).toBe(snap.byPath.get("routines")!);
    // P1's own checks still hold for it.
    expect(errors(general("ops:\n  email: { address: support }\n"))).toMatch(/needs the installation's ops\/email.yaml/);
    expect(errors({ ...legacy(), ...routines("support") })).toMatch(/already general's/);
    // Not inherited by sub-channels.
    expect(snap.channels.get(snap.byPath.get("routines/scout")!)!.ops.email).toBeUndefined();
  });

  test("new configuration that adds or changes one is refused, naming the table; no revision holds both shapes", () => {
    expect(errors(legacy(), { fresh: true })).toMatch(/channels\/general\/channel.yaml: ops.email moved to ops\/email\/mue.example.yaml \(ADR 0021\): an installation admin moves every channel's address there with mue email move-routes/);
    expect(errors({ ...legacy(), [TABLE]: "routes:\n  - { address: help, channel: general }\n" })).toMatch(/ops.email moved to ops\/email\/mue.example.yaml/);
    // Before the move, new configuration keeps the bindings the revision it replaces has: unrelated changes go through.
    const prior = compile("cf", { ...files, ...legacy() });
    expect(errors({ ...legacy(), "people/members/yan.yaml": "id: mb_emailyan\nname: Yan\nkind: human\nrole: member\n" }, { fresh: true, prior })).toBe("");
    expect(errors({ ...legacy(), ...routines("sales2") }, { fresh: true, prior })).toMatch(/channels\/routines\/channel.yaml: ops.email moved to/);
    expect(errors({ ...legacy(), ...general("ops:\n  email: { address: support }\n") }, { fresh: true, prior })).toMatch(/channels\/general\/channel.yaml: ops.email moved to/);
    expect(errors({ ...legacy(), "channels/dev/channel.yaml": files["channels/dev/channel.yaml"]!.replace("ops:\n", "ops:\n  email: { address: dev }\n") }, { fresh: true, prior })).toMatch(/channels\/dev\/channel.yaml: ops.email moved to/);
  });

  test("a draft that sets ops.email is refused (422) naming the table", async () => {
    const r = await createDraft(env.ctx, env.snap.byHandle.get("ada")!, { "ops/email.yaml": SETUP, ...general("ops:\n  email: { address: support }\n") }, "bind").catch((e) => e);
    expect(code(r)).toMatch(/^422 .*ops.email moved to ops\/email\/mue.example.yaml/);
  });
});

describe("authority, the pinned revision and the move (ADR 0021)", () => {
  /** Install a revision as an older Mue would have: no validation of new shapes (a pre-routing installation). */
  const installStored = async (f: Files) => {
    const cur = await active(env.ctx);
    const id = `cf_stored${Math.random().toString(36).slice(2, 10)}`;
    await env.sql`insert into config_revisions (id, parent_id, files, content_hash, actor_id, draft_id) values (${id}, ${cur.rev}, ${env.sql.json(f as never)}, ${contentHash(f)}, ${null}, ${null})`;
    await env.sql`update config_active set revision_id = ${id}`;
    return id;
  };

  test("only an installation admin changes the routing table: a channel admin's draft is refused", async () => {
    const zed = "people/members/zed.yaml";
    const d0 = await createDraft(env.ctx, env.snap.byHandle.get("ada")!, {
      [zed]: "id: mb_emailzed\nname: Zed\nkind: human\nrole: member\n", "ops/email.yaml": SETUP,
      ...general("access:\n  grants:\n    admin: [member:zed]\n"),
    }, "setup");
    await mergeDraft(env.ctx, env.actor("ada"), d0.id, d0.version, d0.diff_hash);
    const zedId = (await active(env.ctx)).byHandle.get("zed")!;
    const d = await createDraft(env.ctx, zedId, { [TABLE]: "routes:\n  - { address: support, channel: general }\n" }, "bind");
    const r = await mergeDraft(env.ctx, { memberId: zedId, sessionKind: "cli" }, d.id, d.version, d.diff_hash).catch((e) => e);
    expect(r instanceof Problem ? `${r.status} ${r.message}` : "merged").toMatch(/^403 .*ops\/email\/mue.example.yaml needs an installation admin/);
  });

  test("the table names channels, restricted ones included: only admins read the file; members see routes through status", async () => {
    const d = await createDraft(env.ctx, env.snap.byHandle.get("ada")!, { [TABLE]: "routes:\n  - { address: support, channel: general }\n" }, "table");
    await mergeDraft(env.ctx, env.actor("ada"), d.id, d.version, d.diff_hash);
    const app = buildApp(env.ctx);
    const read = async (handle: string, path: string) => {
      const token = await createSession(env.ctx, (await active(env.ctx)).byHandle.get(handle)!, "cli");
      return (await app.fetch(new Request(`http://test/v1/config/file?path=${encodeURIComponent(path)}`, { headers: { authorization: `Bearer ${token}` } }))).status;
    };
    expect(await read("ada", TABLE)).toBe(200);
    expect(await read("zed", TABLE)).toBe(404);
    expect(await read("zed", "ops/email.yaml")).toBe(200);
    const zed = { memberId: (await active(env.ctx)).byHandle.get("zed")!, sessionKind: "cli" as const };
    expect((await email.emailStatus(env.ctx, zed)).domains[0]!.routes.map((r) => r.address)).toEqual(["support@in.mue.example"]);
    const undo = await createDraft(env.ctx, env.snap.byHandle.get("ada")!, { [TABLE]: null }, "untable");
    await mergeDraft(env.ctx, env.actor("ada"), undo.id, undo.version, undo.diff_hash);
  });

  test("a pre-routing installation: its revision keeps compiling, drafts keep its bindings but add none until the move, and the move drafts the table", async () => {
    const before = (await active(env.ctx)).files;
    const routines = before["channels/routines/channel.yaml"]!.replace("ops:\n", "ops:\n  # the sales desk\n  email: { address: sales, display_name: Sales }\n");
    const old = { ...before, "ops/email.yaml": SETUP, "channels/general/channel.yaml": `${before["channels/general/channel.yaml"]}ops:\n  email: { address: support, senders: [acme.example] }\n`, "channels/routines/channel.yaml": routines };
    const rev = await installStored(old);
    env.ctx.snapshots.clear();
    // Threads pinned to it read it as it was.
    expect((await snapshotFor(env.ctx, rev)).email!.routes).toMatchObject({ legacy: true });
    const status = await email.emailStatus(env.ctx, env.actor("ada"));
    expect(status.move).toBe(true);
    expect(status.domains[0]!.routes.map((r) => [r.kind, r.address, r.channel])).toEqual([["exact", "support@in.mue.example", "general"], ["exact", "sales@in.mue.example", "routines"]]);
    // Until the move is merged, unrelated configuration still changes (People, attention, channels); a new binding does not.
    const unrelated = await createDraft(env.ctx, env.actor("ada"), { "people/members/yan.yaml": "id: mb_emailyan\nname: Yan\nkind: human\nrole: member\n" }, "yan");
    expect(unrelated.status).toBe("open");
    const bind = await createDraft(env.ctx, env.actor("ada"), { "channels/routines/channel.yaml": routines.replace("address: sales", "address: sales2") }, "rebind").catch((e) => e);
    expect(code(bind)).toMatch(/^422 .*channels\/routines\/channel.yaml.*ops.email moved to ops\/email\/mue.example.yaml/);
    // Admins only.
    const zedId = (await active(env.ctx)).byHandle.get("zed")!;
    expect(await email.moveRoutes(env.ctx, { memberId: zedId, sessionKind: "cli" }).then(() => "ok", (e) => (e as Problem).status)).toBe(403);
    const m = await email.moveRoutes(env.ctx, env.actor("ada"));
    expect(m).toMatchObject({ file: TABLE, moved: 2 });
    const [d] = await env.sql<{ files: Record<string, string | null> }[]>`select files from config_drafts where id = ${m.draft}`;
    expect(d!.files[TABLE]).toContain("routes:\n  - address: support\n    channel: general\n    senders:\n      - acme.example\n  - address: sales\n    channel: routines\n    display_name: Sales\n");
    expect(d!.files["channels/general/channel.yaml"]).toBe(before["channels/general/channel.yaml"]);
    expect(d!.files["channels/routines/channel.yaml"]).not.toContain("email");
    expect(d!.files["channels/routines/channel.yaml"]).toContain("ops:");
    await mergeDraft(env.ctx, env.actor("ada"), m.draft, m.version, m.diff_hash);
    const after = await active(env.ctx);
    expect(after.email!.routes.legacy).toBe(false);
    expect([...after.email!.routes.exact.keys()]).toEqual(["support", "sales"]);
    expect(after.email!.routes.exact.get("support")!.senders).toEqual(["acme.example"]);
    expect((await email.emailStatus(env.ctx, env.actor("ada"))).move).toBe(false);
    expect(await email.moveRoutes(env.ctx, env.actor("ada")).then(() => "ok", (e) => (e as Problem).code)).toBe("nothing_to_move");
    // The old revision still compiles after the move.
    env.ctx.snapshots.clear();
    expect((await snapshotFor(env.ctx, rev)).email!.routes.legacy).toBe(true);
  });
});

describe("the send grant", () => {
  test("nobody by default, as named, admins only in a restricted channel", () => {
    const snap = compile("cf", { ...files, ...general("access:\n  grants:\n    send: [member:ada]\n") });
    expect(snap.channels.get(snap.byPath.get("general")!)!.grants.send).toEqual(["member:ada"]);
    expect(snap.channels.get(snap.byPath.get("routines")!)!.grants.send).toEqual([]);
    const r = compile("cf", { ...files, ...general("access:\n  restricted: true\n  grants:\n    send: [all]\n") });
    expect(r.channels.get(r.byPath.get("general")!)!.grants.send).toEqual(["role:admin"]);
    expect(errors(general("access:\n  grants:\n    send: [project:lead]\n"))).toMatch(/claim grant only/);
  });

  test("an owner-run channel with a route and a send grant compiles, and its sub-channels take no runs_on", () => {
    const routines = files["channels/routines/channel.yaml"]!.replace("ops:\n", "ops:\n  runs_on: owner\n").replace("  grants:\n", "  grants:\n    send: [member:ada]\n");
    const snap = compile("cf", { ...files, "ops/email.yaml": SETUP, [TABLE]: "routes:\n  - { address: sales, channel: routines }\n", "channels/routines/channel.yaml": routines });
    const ch = snap.channels.get(snap.byPath.get("routines")!)!;
    expect(ch.ops.runs_on).toBe("owner");
    expect(ch.grants.send).toEqual(["member:ada"]);
    expect(snap.email!.routes.exact.get("sales")!.channel).toBe(ch.id);
    expect(snap.channels.get(snap.byPath.get("routines/scout")!)!.ops.runs_on).toBeUndefined();
  });
});

describe("migration 0047", () => {
  test("the five tables exist (and 0048's contact book, with 0059's tags, 0061's notes and 0064's proposals), external is a message kind, a file may have no uploader", async () => {
    const tables = await env.sql<{ table_name: string }[]>`select table_name from information_schema.tables where table_name like 'email\\_%' order by 1`;
    expect(tables.map((t) => t.table_name)).toEqual(["email_contact_notes", "email_contact_proposals", "email_contact_tags", "email_contacts", "email_events", "email_inbound", "email_messages", "email_outbound", "email_suppressions"]);
    const [c] = await env.sql<{ def: string }[]>`select pg_get_constraintdef(oid) def from pg_constraint where conname = 'messages_kind_check'`;
    expect(c!.def).toContain("external");
    const [n] = await env.sql<{ is_nullable: string }[]>`select is_nullable from information_schema.columns where table_name = 'files' and column_name = 'uploader_id'`;
    expect(n!.is_nullable).toBe("YES");
  });
});

describe("the live smoke script", () => {
  test("without AWS credentials it skips and exits 0", () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AWS_") && !k.startsWith("MUE_EMAIL")));
    const r = Bun.spawnSync(["bun", `${import.meta.dir}/../scripts/email-smoke.ts`], { env, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("skipped: no AWS credentials");
  });
});

describe("the move's edit of a channel file", () => {
  const cases: [string, string, string][] = [
    ["ops at the end", "id: ch_x\ntitle: X\nops:\n  email: { address: a }\n", "id: ch_x\ntitle: X\n"],
    ["ops in the middle, then another key", "id: ch_x\nops:\n  email: { address: a }\naccess:\n  grants:\n    send: [member:ada]\n", "id: ch_x\naccess:\n  grants:\n    send: [member:ada]\n"],
    ["a block email among other ops keys", "id: ch_x\nops:\n  priority: 5\n  email:\n    address: a\n    senders: [acme.example]\n  dispatch: manual\naccess:\n  grants: { send: [all] }\n", "id: ch_x\nops:\n  priority: 5\n  dispatch: manual\naccess:\n  grants: { send: [all] }\n"],
    ["no newline at the end", "id: ch_x\nops:\n  email: { address: a }", "id: ch_x\n"],
  ];
  for (const [name, before, after] of cases) test(name, () => expect(email.withoutOpsEmail(before)).toBe(after));
  test("a flow ops map is written out again, keeping the rest", () => {
    expect(email.withoutOpsEmail("id: ch_x\nops: { priority: 5, email: { address: a } }\naccess:\n  grants:\n    send: [all]\n")).toBe("id: ch_x\nops: {priority: 5}\naccess:\n  grants:\n    send: [all]\n");
  });
});
