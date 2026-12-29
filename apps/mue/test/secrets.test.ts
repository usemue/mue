import { afterAll, beforeAll, expect, test } from "bun:test";
import { createBunWebSocket } from "hono/bun";
import { readFileSync } from "node:fs";
import { canonical } from "../src/domain/config.ts";
import { sha256 } from "../src/domain/ids.ts";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { migrate } from "../src/server/db.ts";
import { Tailer } from "../src/server/events.ts";
import { buildApp } from "../src/server/http.ts";
import { deleteSecret, deliverSecrets, listSecrets, revealSecret, scrubForClaim, secretEvents, setSecret } from "../src/server/secrets.ts";
import { invite } from "../src/server/people.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
});
afterAll(() => env.close());

const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof Problem ? e.code : String(e)));

test("define, set (write-only), reveal (audited), deliver to a live claim by grant ∩ channel", async () => {
  const snap = await active(env.ctx);
  const review = "channels/dev/review/channel.yaml";
  const d = await createDraft(env.ctx, ada.memberId, {
    "secrets.yaml": "gh-token:\n  description: GitHub token\n  delivery: env\n  agent_visible: true\n  grants: { use: [member:codex], reveal: [member:codex, member:ada], edit: [member:ada] }\nother:\n  grants: { use: [member:claude] }\n",
    [review]: snap.files[review]!.replace("  run: {", "  secrets: [gh-token]\n  run: {").replace("access:\n  grants:", "access:\n  secrets: [gh-token]\n  grants:"),
  }, "secrets");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  expect(await code(setSecret(env.ctx, env.actor("claude"), "gh-token", "x"))).toBe("forbidden");
  await setSecret(env.ctx, ada, "gh-token", "ghp_secret");
  const list = await listSecrets(env.ctx, ada);
  expect(list.find((s) => s.name === "gh-token")).toMatchObject({ set: true, version: 1, var: "GH_TOKEN" });
  expect(JSON.stringify(list)).not.toContain("ghp_secret");
  expect((await revealSecret(env.ctx, ada, "gh-token")).value).toBe("ghp_secret");
  expect(await code(revealSecret(env.ctx, env.actor("claude"), "gh-token"))).toBe("forbidden");
  // Delivery: the review claim (codex) gets it; values never land in events.
  const hostId = env.snap.byHandle.get("codex")!;
  await env.sql`insert into hosts (member_id, adverts) values (${hostId}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 2, runs: [{ provider: "codex", model: "gpt-6.1-sol", efforts: ["high"] }] } as never)})`;
  await w.postRoot(env.ctx, ada, "dev/review", { title: "needs a token", body: "" });
  const o = (await w.offer(env.ctx, hostId))!;
  expect(o.secrets).toEqual(["gh-token"]);
  expect(await code(deliverSecrets(env.ctx, hostId, o.claim_id))).toBe("forbidden"); // offered, not active yet
  await w.hostClaimActivate(env.ctx, hostId, o.claim_id);
  const r = await deliverSecrets(env.ctx, hostId, o.claim_id);
  expect(r.secrets).toEqual([{ name: "gh-token", var: "GH_TOKEN", value: "ghp_secret" }]);
  const [ev] = await env.sql`select payload::text p from events where kind = 'secret.delivered'`;
  expect(String(ev!["p"])).not.toContain("ghp_secret");
  // Rotation keeps a new version; the stored bytes are ciphertext.
  await setSecret(env.ctx, ada, "gh-token", "ghp_new");
  expect((await deliverSecrets(env.ctx, hostId, o.claim_id)).secrets[0]!.value).toBe("ghp_new");
  // A claim that echoes its secret has it scrubbed before the message is stored.
  const claimActor = { memberId: env.snap.byHandle.get("codex")!, sessionKind: "claim" as const, claimId: o.claim_id };
  await w.reply(env.ctx, claimActor, o.thread.id, "token is ghp_new, done");
  const [msg] = await env.sql`select body from messages where thread_id = ${o.thread.id} and kind = 'post'`;
  expect(msg!["body"]).toBe("token is [secret:gh-token], done");
  const raw = await env.sql`select ciphertext from secret_values`;
  expect(raw.every((x) => !Buffer.from(x["ciphertext"]).toString().includes("ghp_"))).toBe(true);
});

test("a rotated secret's old versions stay redacted when a continued conversation re-uploads them", async () => {
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  try {
    const owner = e.actor("ada");
    const snap = await active(e.ctx);
    const implement = "channels/dev/implement/channel.yaml";
    const d = await createDraft(e.ctx, owner.memberId, {
      "secrets.yaml": "deploy-key:\n  delivery: env\n  agent_visible: true\n  grants: { use: [member:claude], reveal: [member:claude, member:ada], edit: [member:ada] }\n",
      [implement]: snap.files[implement]!.replace("  run: {", "  secrets: [deploy-key]\n  run: {").replace("access:\n  grants:", "access:\n  secrets: [deploy-key]\n  grants:"),
    }, "secrets");
    await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
    const hostId = e.snap.byHandle.get("claude")!;
    await e.sql`insert into hosts (member_id, adverts) values (${hostId}, ${e.sql.json({ workspaces: ["monorepo"], capacity: 2, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})`;
    const app = buildApp(e.ctx);
    const hostToken = await createSession(e.ctx, hostId, "host");
    const put = async (claimId: string, summary: string, transcript: string) => {
      const res = await app.fetch(new Request(`http://test/v1/claims/${claimId}/transcript`, {
        method: "PUT", headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json" }, body: JSON.stringify({ summary, transcript }),
      }));
      expect(res.status).toBe(200);
      const [r] = await e.sql<{ summary: string; transcript: string }[]>`select summary, transcript from session_summaries where claim_id = ${claimId}`;
      return r!;
    };
    // v2 contains v1: redacting the shorter value first would leave "-rotated" of v2 behind.
    const v1 = "dk_live_first";
    const v2 = "dk_live_first-rotated";
    await setSecret(e.ctx, owner, "deploy-key", v1);
    const th = await w.postRoot(e.ctx, owner, "dev/implement", { title: "deploy", body: "" });
    // Claim A gets v1, prints it, asks and parks; its upload is redacted.
    const a = (await w.offer(e.ctx, hostId))!;
    await w.hostClaimActivate(e.ctx, hostId, a.claim_id);
    expect((await deliverSecrets(e.ctx, hostId, a.claim_id)).secrets[0]!.value).toBe(v1);
    const aActor: Actor = { memberId: hostId, sessionKind: "claim", claimId: a.claim_id };
    await w.exitThread(e.ctx, aActor, th.id, { exit: "question", ask: { body: "Deploy now?", options: ["yes", "no"] } });
    const turnsA = `## agent\n\nkey is ${v1}`;
    const ra = await put(a.claim_id, `used ${v1}`, turnsA);
    expect(ra.transcript).toBe("## agent\n\nkey is [secret:deploy-key]");
    expect(ra.summary).toBe("used [secret:deploy-key]");
    // Rotation to v2, then the answer continues the same conversation as claim B.
    await setSecret(e.ctx, owner, "deploy-key", v2);
    const [q] = await e.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(e.ctx, owner, q!.id, "yes");
    const b = (await w.offer(e.ctx, hostId, th.id))!;
    expect(b.claim_id).not.toBe(a.claim_id);
    await w.hostClaimActivate(e.ctx, hostId, b.claim_id);
    expect((await deliverSecrets(e.ctx, hostId, b.claim_id)).secrets[0]!.value).toBe(v2);
    // B's transcript carries A's turns again (v1) plus its own (v2); neither is stored.
    const rb = await put(b.claim_id, `old ${v1}, new ${v2}`, `${turnsA}\n\n## agent\n\nnew key is ${v2}; not-a-secret-value stays`);
    expect(rb.transcript).toBe("## agent\n\nkey is [secret:deploy-key]\n\n## agent\n\nnew key is [secret:deploy-key]; not-a-secret-value stays");
    expect(rb.summary).toBe("old [secret:deploy-key], new [secret:deploy-key]");
    const stored = await e.sql`select summary || coalesce(transcript, '') s from session_summaries`;
    expect(stored.every((x) => !String(x["s"]).includes("dk_live"))).toBe(true);
    // Past its one-day delivery window, v1 is still redacted but neither delivered nor revealed.
    await e.sql`update secret_values set retired_at = now() - interval '1 minute' where name = 'deploy-key' and version = 1`;
    expect(await scrubForClaim(e.ctx, b.claim_id, `${v1} ${v2}`)).toBe("[secret:deploy-key] [secret:deploy-key]");
    expect((await deliverSecrets(e.ctx, hostId, b.claim_id)).secrets).toEqual([{ name: "deploy-key", var: "DEPLOY_KEY", value: v2 }]);
    expect((await revealSecret(e.ctx, owner, "deploy-key")).value).toBe(v2);
    // Control: with no rotation in play, an unrelated value is left alone.
    expect(await scrubForClaim(e.ctx, b.claim_id, "nothing secret here")).toBe("nothing secret here");
  } finally {
    await e.close();
  }
});

/** Tables holding what claims write (uploads, messages, exits and their asks, events): those holding `value`. */
async function leaks(e: TestEnv, value: string): Promise<string[]> {
  const rows = await e.sql<{ t: string; r: string }[]>`
    select 'session_summaries' t, x::text r from session_summaries x union all select 'messages', x::text from messages x
    union all select 'questions', x::text from questions x union all select 'events', x::text from events x union all select 'threads', x::text from threads x`;
  return rows.filter((x) => x.r.includes(value)).map((x) => x.t);
}

/**
 * Claim A on dev/implement is given deploy-key (`v1`) and reports T3 conversation `conv`. Each
 * scenario then fails the thread, merges a revision whose channel drops the secret and retries it
 * with --repin, as an operator would between two heartbeats.
 */
async function repinScenario() {
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  const owner = e.actor("ada");
  const implement = "channels/dev/implement/channel.yaml";
  const merge = async (files: Record<string, string>) => {
    const d = await createDraft(e.ctx, owner.memberId, files, "change");
    await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
  };
  const snap = await active(e.ctx);
  await merge({
    "secrets.yaml": "deploy-key:\n  delivery: env\n  agent_visible: true\n  grants: { use: [member:claude], reveal: [member:claude, member:ada], edit: [member:ada] }\n",
    [implement]: snap.files[implement]!.replace("  run: {", "  secrets: [deploy-key]\n  run: {").replace("access:\n  grants:", "access:\n  secrets: [deploy-key]\n  grants:"),
  });
  const hostId = e.snap.byHandle.get("claude")!;
  await e.sql`insert into hosts (member_id, adverts) values (${hostId}, ${e.sql.json({ workspaces: ["monorepo"], capacity: 2, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})`;
  const app = buildApp(e.ctx);
  const hostToken = await createSession(e.ctx, hostId, "host");
  const put = async (claimId: string, summary: string, transcript: string) => {
    const res = await app.fetch(new Request(`http://test/v1/claims/${claimId}/transcript`, {
      method: "PUT", headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json" }, body: JSON.stringify({ summary, transcript }),
    }));
    expect(res.status).toBe(200);
  };
  const v1 = "dk_live_given_to_a";
  await setSecret(e.ctx, owner, "deploy-key", v1);
  const th = await w.postRoot(e.ctx, owner, "dev/implement", { title: "deploy", body: "" });
  const conv = crypto.randomUUID();
  const a = (await w.offer(e.ctx, hostId))!;
  expect(a.secrets).toEqual(["deploy-key"]);
  await w.hostClaimActivate(e.ctx, hostId, a.claim_id);
  await w.claimStarted(e.ctx, hostId, a.claim_id, conv);
  expect((await deliverSecrets(e.ctx, hostId, a.claim_id)).secrets[0]!.value).toBe(v1);
  const actor = (claimId: string): Actor => ({ memberId: hostId, sessionKind: "claim", claimId });
  /** Fail, merge a revision that drops the secret from the channel, retry --repin. */
  const failDropRepin = async () => {
    await w.threadVerb(e.ctx, owner, th.id, "fail", { reason: "operator" });
    const f = (await active(e.ctx)).files;
    await merge({ [implement]: f[implement]!.replaceAll("  secrets: [deploy-key]\n", "") });
    await w.threadVerb(e.ctx, owner, th.id, "retry", { repin: true });
  };
  /** Claim B, offered under the new pin; `continuing` reports A's conversation, as a continued run does. */
  const claimB = async (continuing: boolean) => {
    const b = (await w.offer(e.ctx, hostId, th.id))!;
    expect(b.secrets).toEqual([]); // delivery is unchanged: the new pin offers nothing
    await w.hostClaimActivate(e.ctx, hostId, b.claim_id);
    await w.claimStarted(e.ctx, hostId, b.claim_id, continuing ? conv : crypto.randomUUID());
    expect(await deliverSecrets(e.ctx, hostId, b.claim_id)).toEqual({ secrets: [], refused: [] });
    return b;
  };
  return { e, owner, th, a, v1, put, actor, failDropRepin, claimB };
}

test("repin, then continue: the continued claim's upload and exit are redacted with what A was given", async () => {
  const s = await repinScenario();
  try {
    await w.exitThread(s.e.ctx, s.actor(s.a.claim_id), s.th.id, { exit: "question", ask: { body: "Deploy now?", options: ["yes", "no"] } });
    const turnsA = `## agent\n\nkey is ${s.v1}`;
    await s.put(s.a.claim_id, `used ${s.v1}`, turnsA);
    await s.failDropRepin();
    const b = await s.claimB(true);
    // B's conversation still holds A's turns: it repeats the value in a reply, its exit and its upload.
    await w.reply(s.e.ctx, s.actor(b.claim_id), s.th.id, `still ${s.v1}`);
    await w.exitThread(s.e.ctx, s.actor(b.claim_id), s.th.id, { exit: "question", summary: `key was ${s.v1}`, ask: { body: `Rotate ${s.v1}?`, options: ["yes", "no"] } });
    await s.put(b.claim_id, `old ${s.v1}`, `${turnsA}\n\n## agent\n\nagain ${s.v1}`);
    expect(await leaks(s.e, s.v1)).toEqual([]);
    const [r] = await s.e.sql<{ transcript: string }[]>`select transcript from session_summaries where claim_id = ${b.claim_id}`;
    expect(r!.transcript).toBe("## agent\n\nkey is [secret:deploy-key]\n\n## agent\n\nagain [secret:deploy-key]");
  } finally {
    await s.e.close();
  }
});

test("late upload after a repin: the old claim's own upload is redacted with what it was given", async () => {
  const s = await repinScenario();
  try {
    await s.failDropRepin();
    // A's run winds down after the repin; its upload arrives inside the 24 h window.
    await s.put(s.a.claim_id, `used ${s.v1}`, `## agent\n\nkey is ${s.v1}`);
    expect(await leaks(s.e, s.v1)).toEqual([]);
    // Control: a fresh claim B (its own conversation) was given nothing, so nothing of its own is masked.
    const b = await s.claimB(false);
    expect(await scrubForClaim(s.e.ctx, b.claim_id, "plain words")).toBe("plain words");
  } finally {
    await s.e.close();
  }
});

test("rotate, then continue after a repin: every version A could have seen stays redacted", async () => {
  const s = await repinScenario();
  try {
    await w.exitThread(s.e.ctx, s.actor(s.a.claim_id), s.th.id, { exit: "question", ask: { body: "Deploy now?", options: ["yes", "no"] } });
    const v2 = `${s.v1}-rotated`;
    await setSecret(s.e.ctx, s.owner, "deploy-key", v2);
    await s.failDropRepin();
    const b = await s.claimB(true);
    await s.put(b.claim_id, `old ${s.v1}`, `## agent\n\nkey is ${s.v1}\n\n## agent\n\nnew ${v2}`);
    expect(await leaks(s.e, s.v1)).toEqual([]);
    expect(await leaks(s.e, "dk_live")).toEqual([]);
  } finally {
    await s.e.close();
  }
});

test("an exit summary carrying serialised JSON of the value is stored redacted", async () => {
  const s = await repinScenario();
  try {
    // A value JSON escapes ("quote", backslash, newline): a pasted tool output spells it escaped.
    const v = 'dk"live\\given\nto_a';
    await setSecret(s.e.ctx, s.owner, "deploy-key", v);
    const pasted = JSON.stringify({ value: v });
    await w.exitThread(s.e.ctx, s.actor(s.a.claim_id), s.th.id, { exit: "question", summary: pasted, ask: { body: `Rotate? ${pasted}`, options: [pasted, "no"] } });
    const [t] = await s.e.sql<{ summary: string }[]>`select summary from threads where id = ${s.th.id}`;
    expect(JSON.parse(t!.summary)).toEqual({ value: "[secret:deploy-key]" });
    expect(await leaks(s.e, JSON.stringify(v).slice(1, -1))).toEqual([]);
    expect(await leaks(s.e, "given")).toEqual([]);
  } finally {
    await s.e.close();
  }
});

test("a literal value in any exit field (summary, fields, bodies) is redacted", async () => {
  const s = await repinScenario();
  try {
    await w.exitThread(s.e.ctx, s.actor(s.a.claim_id), s.th.id, {
      exit: "done", summary: `used ${s.v1}`, fields: { pr: `https://github.com/o/r/pull/1?k=${s.v1}` }, bodies: { review: `check ${s.v1}` },
    });
    expect(await leaks(s.e, s.v1)).toEqual([]);
    const [t] = await s.e.sql<{ summary: string }[]>`select summary from threads where id = ${s.th.id}`;
    expect(t!.summary).toBe("used [secret:deploy-key]");
  } finally {
    await s.e.close();
  }
});

test("a value starting with a newline: an exit with its escaped spelling is accepted and redacted", async () => {
  const s = await repinScenario();
  try {
    const v = "\ndk_newline_v2";
    await setSecret(s.e.ctx, s.owner, "deploy-key", v);
    // The literal text \ndk_newline_v2 (backslash, n): the escaped spelling of the value.
    const res = await w.exitThread(s.e.ctx, s.actor(s.a.claim_id), s.th.id, { exit: "question", summary: "pasted: \\ndk_newline_v2", ask: { body: "ok?", options: ["yes", "no"] } });
    expect(res.state).toBe("waiting");
    const [t] = await s.e.sql<{ summary: string }[]>`select summary from threads where id = ${s.th.id}`;
    expect(t!.summary).toBe("pasted: [secret:deploy-key]");
  } finally {
    await s.e.close();
  }
});

/** The argument text of each call to a function matching `name` (balanced parentheses). */
function callArgs(src: string, name: RegExp): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(new RegExp(`${name.source}\\s*\\(`, "g"))) {
    let depth = 0;
    let i = m.index! + m[0].length - 1;
    const start = i + 1;
    for (; i < src.length; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")" && --depth === 0) break;
    }
    out.push(src.slice(start, i));
  }
  return out;
}

test("no server code scrubs a serialisation it made, or re-parses a scrubbed string", () => {
  const offenders: string[] = [];
  for (const file of new Bun.Glob("src/**/*.ts").scanSync({ cwd: `${import.meta.dir}/..` })) {
    const src = readFileSync(`${import.meta.dir}/../${file}`, "utf8");
    for (const a of callArgs(src, /\bscrub\w*/)) if (/JSON\.stringify|\.toString\(|Buffer\.from/.test(a)) offenders.push(`${file}: scrub(${a.slice(0, 80)})`);
    for (const a of callArgs(src, /\bJSON\.parse/)) if (/\bscrub/.test(a)) offenders.push(`${file}: JSON.parse(${a.slice(0, 80)})`);
  }
  expect(offenders).toEqual([]);
});

test("undefined secrets and unavailable delivery modes are refused at compile time", async () => {
  const d = createDraft(env.ctx, ada.memberId, { "secrets.yaml": "x:\n  delivery: egress\n" }, "bad");
  expect(await code(d)).toBe("config_invalid");
});

test("the list's can flags are the routes' own checks: who sees a secret, who may set it, who may reveal it", async () => {
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  try {
    const owner = e.actor("ada");
    await invite(e.ctx, owner, { handle: "boss", name: "Boss", role: "admin" });
    for (const h of ["keeper", "reader", "runner", "outsider"]) await invite(e.ctx, owner, { handle: h, name: h });
    const d = await createDraft(e.ctx, owner.memberId, {
      "secrets.yaml": "api-key:\n  description: An API key\n  grants: { use: [member:runner, member:reader], reveal: [member:reader], edit: [member:keeper] }\n",
    }, "secrets");
    await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
    const ids = (await active(e.ctx)).byHandle;
    const as = (h: string, sessionKind: Actor["sessionKind"] = "browser"): Actor => ({ memberId: ids.get(h)!, sessionKind });
    const row = async (a: Actor) => (await listSecrets(e.ctx, a)).find((s) => s.name === "api-key");
    await setSecret(e.ctx, as("keeper"), "api-key", "k3y-value");
    const cases: [string, Actor, { seen: boolean; set: boolean; reveal: boolean }][] = [
      ["an admin with no grant", as("boss"), { seen: true, set: true, reveal: false }],
      ["the edit holder", as("keeper"), { seen: true, set: true, reveal: false }],
      ["the reveal holder", as("reader"), { seen: true, set: false, reveal: true }],
      ["a use-only member", as("runner"), { seen: true, set: false, reveal: false }],
      ["a member with no grant", as("outsider"), { seen: false, set: false, reveal: false }],
      ["the reveal holder's claim", { ...as("reader"), sessionKind: "claim" as const }, { seen: true, set: false, reveal: false }],
      ["the reveal holder, untrusted", { ...as("reader"), untrusted: true }, { seen: true, set: false, reveal: false }],
      // ADR 0009: a lead gets no secrets. Its agent's lead session neither reveals nor sets one, whatever its grants or role.
      ["the reveal holder's lead session", { ...as("reader", "cli"), leadSession: true }, { seen: true, set: false, reveal: false }],
      ["the edit holder's lead session", { ...as("keeper", "cli"), leadSession: true }, { seen: true, set: false, reveal: false }],
      ["the reveal holder's lead session in a wake", { ...as("reader", "cli"), leadSession: true, claimChannel: "ch_any", leadWake: "cl_wake" }, { seen: true, set: false, reveal: false }],
      ["an admin's own CLI session", as("boss", "cli"), { seen: true, set: true, reveal: false }],
      ["the reveal holder's own CLI session", as("reader", "cli"), { seen: true, set: false, reveal: true }],
    ];
    for (const [who, a, want] of cases) {
      const r = await row(a);
      const set = await code(setSecret(e.ctx, a, "api-key", "other"));
      const reveal = await code(revealSecret(e.ctx, a, "api-key"));
      const audit = await code(secretEvents(e.ctx, a, "api-key"));
      const cleared = await code(deleteSecret(e.ctx, a, "api-key"));
      if (cleared === "ok") await setSecret(e.ctx, as("keeper"), "api-key", "k3y-value");
      expect({ who, seen: !!r, can: r?.can ?? null, set, reveal, audit, cleared }).toEqual({
        who, seen: want.seen, can: want.seen ? { set: want.set, reveal: want.reveal, audit: want.set || want.reveal } : null,
        set: want.set ? "ok" : "forbidden", reveal: want.reveal ? "ok" : "forbidden",
        audit: want.set || want.reveal ? "ok" : "forbidden", cleared: want.set ? "ok" : "forbidden",
      });
      expect(JSON.stringify(r ?? null)).not.toContain("k3y-value");
    }
  } finally {
    await e.close();
  }
});

test("a set over HTTP leaves nothing of the value in the request cache, even with an Idempotency-Key", async () => {
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  try {
    const owner = e.actor("ada");
    const d = await createDraft(e.ctx, owner.memberId, { "secrets.yaml": "db-pass:\n  grants: { reveal: [member:ada], edit: [member:ada] }\n" }, "secrets");
    await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
    const app = buildApp(e.ctx);
    const token = await createSession(e.ctx, owner.memberId, "browser");
    const call = (method: string, path: string, body?: unknown) => app.fetch(new Request(`http://test${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `k-${path}` }, body: JSON.stringify(body ?? {}),
    }));
    const set = await call("PUT", "/v1/secrets/db-pass", { value: "hunter2" });
    expect(await set.json()).toEqual({ name: "db-pass", version: 1 });
    const reveal = await call("POST", "/v1/secrets/db-pass/reveal");
    expect(await reveal.json()).toEqual({ name: "db-pass", value: "hunter2" });
    expect((await e.sql`select route from requests where route like 'secrets.%'`).length).toBe(0);
    const [ev] = await e.sql`select payload::text p from events where kind = 'secret.revealed'`;
    expect(JSON.parse(String(ev!["p"]))).toEqual({ name: "db-pass" });
  } finally {
    await e.close();
  }
});

test("clearing a value no run was given deletes it; the version count goes on; an undefined secret's value is an administrator's to clear", async () => {
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  try {
    const owner = e.actor("ada");
    await invite(e.ctx, owner, { handle: "keeper", name: "Keeper" });
    const merge = async (text: string | null) => {
      const d = await createDraft(e.ctx, owner.memberId, { "secrets.yaml": text }, "secrets");
      await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
    };
    await merge("api-key:\n  grants: { reveal: [member:keeper], edit: [member:keeper] }\n");
    const keeper: Actor = { memberId: (await active(e.ctx)).byHandle.get("keeper")!, sessionKind: "browser" };
    const rows = async () => (await e.sql`select version from secret_values where name = 'api-key'`).length;
    expect(await code(deleteSecret(e.ctx, keeper, "api-key"))).toBe("not_found"); // nothing set
    await setSecret(e.ctx, keeper, "api-key", "first-value");
    await setSecret(e.ctx, keeper, "api-key", "second-value");
    expect(await deleteSecret(e.ctx, keeper, "api-key")).toEqual({ name: "api-key", deleted: 2, kept: 0 });
    expect(await rows()).toBe(0);
    expect((await listSecrets(e.ctx, keeper))[0]).toMatchObject({ set: false, version: null, set_at: null });
    expect(await code(revealSecret(e.ctx, keeper, "api-key"))).toBe("not_found");
    expect(await code(deleteSecret(e.ctx, keeper, "api-key"))).toBe("not_found");
    // A version names one value for good, so the history never says v1 for two of them.
    expect(await setSecret(e.ctx, keeper, "api-key", "third-value")).toEqual({ name: "api-key", version: 3 });
    expect((await revealSecret(e.ctx, keeper, "api-key")).value).toBe("third-value");
    const kinds = (await secretEvents(e.ctx, keeper, "api-key")).map((x) => [x.kind, x.actor, x.version]);
    expect(kinds).toEqual([["secret.revealed", "keeper", null], ["secret.set", "keeper", 3], ["secret.deleted", "keeper", 2], ["secret.set", "keeper", 2], ["secret.set", "keeper", 1]]);
    // Its definition removed: the value is still stored, and only an administrator clears it or reads its history.
    await merge(null);
    expect(await code(deleteSecret(e.ctx, keeper, "api-key"))).toBe("not_found");
    expect(await code(secretEvents(e.ctx, keeper, "api-key"))).toBe("not_found");
    expect(await code(deleteSecret(e.ctx, { ...owner, sessionKind: "claim" }, "api-key"))).toBe("not_found");
    expect(await deleteSecret(e.ctx, owner, "api-key")).toMatchObject({ deleted: 1, kept: 0 });
    expect((await secretEvents(e.ctx, owner, "api-key", { limit: 1 })).map((x) => x.kind)).toEqual(["secret.deleted"]);
  } finally {
    await e.close();
  }
});

test("a value left with no definition: an administrator's own session lists and clears it, nobody else learns of it, and a new holder never gets a cleared one", async () => {
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  try {
    const owner = e.actor("ada");
    for (const h of ["keeper", "newcomer"]) await invite(e.ctx, owner, { handle: h, name: h });
    const merge = async (text: string | null) => {
      const d = await createDraft(e.ctx, owner.memberId, { "secrets.yaml": text }, "secrets");
      await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
    };
    const as = async (h: string): Promise<Actor> => ({ memberId: (await active(e.ctx)).byHandle.get(h)!, sessionKind: "browser" });
    await merge("api-key:\n  grants: { reveal: [member:keeper], edit: [member:keeper] }\n");
    const keeper = await as("keeper"), newcomer = await as("newcomer");
    const names = async (a: Actor) => (await listSecrets(e.ctx, a)).map((s) => s.name);
    await setSecret(e.ctx, keeper, "api-key", "old-value-1");
    await setSecret(e.ctx, keeper, "api-key", "old-value-2");
    await merge(null);
    const list = await listSecrets(e.ctx, owner);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: "api-key", defined: false, set: true, version: 2, can: { set: false, reveal: false, audit: true } });
    expect(JSON.stringify(list)).not.toContain("old-value");
    for (const a of [keeper, newcomer, { ...owner, sessionKind: "claim" as const }, { ...owner, leadSession: true }, { ...owner, untrusted: true }]) expect(await names(a)).toEqual([]);
    // Kept, the value is the new definition's holders'.
    const again = "api-key:\n  grants: { reveal: [member:newcomer] }\n";
    await merge(again);
    expect(await listSecrets(e.ctx, owner)).toMatchObject([{ name: "api-key", defined: true, set: true }]);
    expect((await revealSecret(e.ctx, newcomer, "api-key")).value).toBe("old-value-2");
    // Cleared before the name is defined again, it is gone from the list and nobody gets it.
    await merge(null);
    await deleteSecret(e.ctx, owner, "api-key");
    expect(await names(owner)).toEqual([]);
    await merge(again);
    expect(await code(revealSecret(e.ctx, newcomer, "api-key"))).toBe("not_found");
  } finally {
    await e.close();
  }
});

test("the list names the connections a secret serves, to administrators' own sessions only", async () => {
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  try {
    const owner = e.actor("ada");
    await invite(e.ctx, owner, { handle: "keeper", name: "Keeper" });
    const d = await createDraft(e.ctx, owner.memberId, {
      "secrets.yaml": "db-pass:\n  grants: { edit: [member:keeper] }\nslack-token: {}\nslack-app: {}\nspare: {}\n",
      "databases/sales.yaml": "engine: postgres\nconnection: { host: db.example.com, database: sales, admin_user: mue, admin_secret: db-pass }\nroles:\n  read: { access: read, members: [member:ada] }\n",
      "ops/connectors.yaml": "slack:\n  config_token: slack-token\n  apps:\n    helper: { secret: slack-app, kind: helper }\n",
    }, "connections");
    await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
    const of = async (a: Actor) => Object.fromEntries((await listSecrets(e.ctx, a)).map((s) => [s.name, s.connections]));
    expect(await of(owner)).toEqual({
      "db-pass": ["database sales"], "slack-token": ["slack configuration token"], "slack-app": ["slack app helper (Mue then creates a second app for it)"], spare: [],
    });
    expect(await of({ memberId: (await active(e.ctx)).byHandle.get("keeper")!, sessionKind: "browser" })).toEqual({ "db-pass": null });
  } finally {
    await e.close();
  }
});

test("a cleared value a run was given is never delivered or revealed again, and stays redacted from what the run writes", async () => {
  const s = await repinScenario();
  try {
    const { e, owner } = s;
    const host = e.snap.byHandle.get("claude")!;
    // v2 is set while the run is live and never delivered: kept too, as the run may be asking for it right now.
    await setSecret(e.ctx, owner, "deploy-key", "dk_live_second");
    expect(await deleteSecret(e.ctx, owner, "deploy-key")).toEqual({ name: "deploy-key", deleted: 0, kept: 2 });
    expect((await listSecrets(e.ctx, owner))[0]).toMatchObject({ set: false, version: null });
    expect(await code(revealSecret(e.ctx, owner, "deploy-key"))).toBe("not_found");
    expect(await deliverSecrets(e.ctx, host, s.a.claim_id)).toEqual({ secrets: [], refused: [{ name: "deploy-key", reason: "no value set" }] });
    await w.reply(e.ctx, s.actor(s.a.claim_id), s.th.id, `key ${s.v1}`);
    await w.exitThread(e.ctx, s.actor(s.a.claim_id), s.th.id, { exit: "question", ask: { body: "Deploy now?", options: ["yes", "no"] } });
    await s.put(s.a.claim_id, `used ${s.v1}`, `## agent\n\nkey is ${s.v1}`);
    expect(await leaks(e, "dk_live")).toEqual([]);
    // The run over: the version it was given is kept, the ones nobody was given go.
    await setSecret(e.ctx, owner, "deploy-key", "dk_live_third");
    expect(await deleteSecret(e.ctx, owner, "deploy-key")).toEqual({ name: "deploy-key", deleted: 2, kept: 1 });
    expect((await e.sql`select version, retired_at <= now() retired from secret_values`).map((r) => ({ ...r }))).toEqual([{ version: 1, retired: true }]);
    expect(await scrubForClaim(e.ctx, s.a.claim_id, s.v1)).toBe("[secret:deploy-key]");
    // The history names the machine, the version and why, and no value.
    const history = await secretEvents(e.ctx, owner, "deploy-key");
    expect(history.map((x) => x.kind)).toEqual(["secret.deleted", "secret.set", "secret.refused", "secret.deleted", "secret.set", "secret.delivered", "secret.set"]);
    expect(history.find((x) => x.kind === "secret.delivered")).toMatchObject({ actor: "claude", host: "claude", version: 1 });
    expect(history.find((x) => x.kind === "secret.refused")).toMatchObject({ actor: "claude", reason: "no value set" });
    expect(JSON.stringify(history)).not.toContain("dk_live");
  } finally {
    await s.e.close();
  }
});

test("clear and history over HTTP: grants, limits, and no value in either answer", async () => {
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  try {
    const owner = e.actor("ada");
    await invite(e.ctx, owner, { handle: "outsider", name: "Outsider" });
    const d = await createDraft(e.ctx, owner.memberId, { "secrets.yaml": "db-pass:\n  grants: { reveal: [member:ada] }\n" }, "secrets");
    await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
    const app = buildApp(e.ctx);
    const call = async (as: string, method: string, path: string, body?: unknown) => {
      const token = await createSession(e.ctx, (await active(e.ctx)).byHandle.get(as)!, "cli");
      const r = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) }));
      return { status: r.status, text: await r.text() };
    };
    for (let i = 0; i < 3; i++) await call("ada", "PUT", "/v1/secrets/db-pass", { value: `hunter${i}` });
    await call("ada", "POST", "/v1/secrets/db-pass/reveal");
    expect((await call("outsider", "GET", "/v1/secrets/db-pass/events")).status).toBe(403);
    expect((await call("outsider", "DELETE", "/v1/secrets/db-pass")).status).toBe(403);
    expect((await call("ada", "GET", "/v1/secrets/nope/events")).status).toBe(200); // an administrator, nothing recorded
    expect((await call("outsider", "GET", "/v1/secrets/nope/events")).status).toBe(404);
    for (const bad of ["0", "101", "x"]) expect((await call("ada", "GET", `/v1/secrets/db-pass/events?limit=${bad}`)).status).toBe(422);
    const two = await call("ada", "GET", "/v1/secrets/db-pass/events?limit=2");
    expect(JSON.parse(two.text).map((x: { kind: string }) => x.kind)).toEqual(["secret.revealed", "secret.set"]);
    const cleared = await call("ada", "DELETE", "/v1/secrets/db-pass");
    expect(JSON.parse(cleared.text)).toEqual({ name: "db-pass", deleted: 3, kept: 0 });
    expect((await call("ada", "DELETE", "/v1/secrets/db-pass")).status).toBe(404);
    expect((await call("ada", "GET", "/v1/secrets/db-pass/events")).text + cleared.text).not.toContain("hunter");
    expect(await leaks(e, "hunter")).toEqual([]);
  } finally {
    await e.close();
  }
});

test("migration 0031 purges the set hashes cached before secrets.set left the request cache, and nothing else", async () => {
  const e = await testEnv();
  try {
    const ada = e.snap.byHandle.get("ada")!;
    // The legacy shape: an unsalted hash of the path and the value, kept with the route's answer.
    const legacy = sha256(canonical({ path: "/v1/secrets/db-pass", body: { value: "hunter2" } }));
    await e.sql`insert into requests (member_id, key, request_id, route, body_hash, status, response) values
      (${ada}, 'k-set', 'rq_set', 'secrets.set', ${legacy}, 200, ${e.sql.json({ name: "db-pass", version: 1 } as never)}),
      (${ada}, 'k-reply', 'rq_reply', 'threads.reply', 'h', 200, ${e.sql.json({} as never)})`;
    await e.sql`delete from schema_migrations where name = '0031_purge_cached_secret_sets.sql'`;
    await migrate(e.sql);
    expect((await e.sql`select key from requests where route = 'secrets.set'`).length).toBe(0);
    expect((await e.sql`select key from requests where route = 'threads.reply'`).map((r) => r["key"])).toEqual(["k-reply"]);
  } finally {
    await e.close();
  }
});

test("live sync tells open Configuration pages that a secret was set or cleared, with no name", async () => {
  // A pane that is not told keeps showing "Not set" and would overwrite the live value without asking to rotate.
  process.env["MUE_LOG"] = "0";
  const e = await testEnv();
  const tailer = new Tailer(e.sql, 25);
  await tailer.start();
  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const server = Bun.serve({ port: 0, fetch: buildApp(e.ctx, { tailer, upgradeWebSocket }).fetch, websocket });
  try {
    const owner = e.actor("ada");
    const d = await createDraft(e.ctx, owner.memberId, { "secrets.yaml": "db-pass:\n  grants: { edit: [member:ada] }\n" }, "secrets");
    await mergeDraft(e.ctx, owner, d.id, d.version, d.diff_hash);
    await Bun.sleep(300);
    const got: string[] = [];
    const ws = new WebSocket(`ws://localhost:${server.port}/v1/sync?token=${await createSession(e.ctx, e.snap.byHandle.get("claude")!, "cli")}`);
    ws.onmessage = (m) => got.push(String(m.data));
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    await setSecret(e.ctx, owner, "db-pass", "hunter2");
    for (let i = 0; i < 120 && !got.length; i++) await Bun.sleep(25);
    expect(got.map((m) => JSON.parse(m))).toContainEqual(expect.objectContaining({ type: "changed", config: true }));
    expect(got.join()).not.toContain("db-pass");
    expect(got.join()).not.toContain("hunter2");
    got.length = 0;
    await deleteSecret(e.ctx, owner, "db-pass");
    for (let i = 0; i < 120 && !got.length; i++) await Bun.sleep(25);
    expect(got.map((m) => JSON.parse(m))).toContainEqual(expect.objectContaining({ type: "changed", config: true }));
    expect(got.join()).not.toContain("db-pass");
    ws.close();
  } finally {
    server.stop(true);
    tailer.stop();
    await e.close();
  }
}, 15_000);
