#!/usr/bin/env bun
// The email series' shared benchmark (plan §7): the same corpus, mock and cases for every prototype, on a throwaway
// Postgres (the testkit's; keep TMPDIR under /var/tmp). Never against a live server.
//   bun test/email-bench.ts --out docs/iterate/email-bench/P1.json
import { cpus, totalmem } from "node:os";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import PostalMime from "postal-mime";
import { projection } from "../src/domain/email.ts";
import { active, createDraft as configDraft, mergeDraft } from "../src/server/config.ts";
import * as email from "../src/server/email.ts";
import { drain } from "../src/server/email-send.ts";
import { stopTestCluster, testEnv } from "../src/testkit.ts";
import { startSesMock } from "./ses-mock.ts";

const outArg = process.argv.indexOf("--out");
const out = outArg > 0 ? resolve(process.argv[outArg + 1]!) : null;
const SUPPORT = "support@in.mue.example";
const corpusDir = `${import.meta.dir}/fixtures/email`;
const corpus = readdirSync(corpusDir).filter((f) => f.endsWith(".eml")).sort()
  .map((f) => ({ name: f, raw: readFileSync(`${corpusDir}/${f}`, "utf8").replaceAll("{{TOKEN_ADDRESS}}", SUPPORT) }));

let peakRss = 0;
const sampler = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage().rss)), 20);
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? +s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!.toFixed(3) : 0;
};
const stats = (ms: number[], totalMs: number, n = ms.length) => ({ n, p50_ms: pct(ms, 50), p95_ms: pct(ms, 95), p99_ms: pct(ms, 99), per_s: +((n / totalMs) * 1000).toFixed(1) });

const env = await testEnv();
const mock = startSesMock();
env.ctx.emailOptions = mock.providerOptions();
const files = (await active(env.ctx)).files;
const d = await configDraft(env.ctx, env.snap.byHandle.get("ada")!, {
  // Limits up: the benchmark measures the pipeline, not the rate limiter.
  "ops/email.yaml": `${mock.emailYaml()}limits: { per_address_minute: 1000000, per_sender_hour: 1000000 }\n`,
  "people/members/bea.yaml": "id: mb_benchbea\nname: Bea\nkind: human\nrole: member\n",
  "ops/email/mue.example.yaml": "routes:\n  - address: support\n    channel: general\n",
  "channels/general/channel.yaml": `${files["channels/general/channel.yaml"]}access:\n  grants:\n    send: [member:bea]\n`,
}, "bench");
await mergeDraft(env.ctx, env.actor("ada"), d.id, d.version, d.diff_hash);
const snap = await active(env.ctx);
const bea = { memberId: snap.byHandle.get("bea")!, sessionKind: "cli" as const };
const p = (await email.provider(env.ctx, snap))!;

// ---- external baseline: postal-mime alone over the corpus ×100 -------------------------------------------------------
const parseUs: number[] = [];
const parsed: Awaited<ReturnType<typeof PostalMime.parse>>[] = [];
for (let i = 0; i < 100; i++) {
  for (const c of corpus) {
    const t = performance.now();
    const e = await PostalMime.parse(c.raw);
    parseUs.push((performance.now() - t) * 1000);
    if (i === 0) parsed.push(e);
  }
}

// ---- projection only: the corpus ×100 ---------------------------------------------------------------------------
const projUs: number[] = [];
for (let i = 0; i < 100; i++) {
  for (const e of parsed) {
    const t = performance.now();
    projection({
      from: { name: e.from && "name" in e.from ? e.from.name ?? "" : "", address: e.from && "address" in e.from ? e.from.address ?? "" : "" },
      to: [], cc: [], subject: e.subject ?? "", date: e.date ?? null, text: e.text ?? null, html: e.html ?? null, attachments: [], dropped: [],
    });
    projUs.push((performance.now() - t) * 1000);
  }
}

// ---- inbound end to end: signed SNS POST → S3 fetch → thread posted → object deleted ------------------------------
async function inbound(n: number, concurrency: number) {
  const ms: number[] = [];
  const dispositions: Record<string, number> = {};
  let next = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let i = next++; i < n; i = next++) {
      const c = corpus[i % corpus.length]!;
      const dl = mock.deliver(c.raw, { recipients: [SUPPORT] });
      const t = performance.now();
      const r = await email.snsPost(env.ctx, dl.body);
      ms.push(performance.now() - t);
      dispositions[r.disposition ?? "none"] = (dispositions[r.disposition ?? "none"] ?? 0) + 1;
    }
  }));
  return { ...stats(ms, performance.now() - t0), concurrency, dispositions, staged_left: [...mock.objects.keys()].filter((k) => k.startsWith(mock.prefix)).length };
}
const inbound1 = await inbound(1000, 1);
const inbound8 = await inbound(1000, 8);

// ---- outbound drain: 500 approved drafts, 10% throttled once ------------------------------------------------------
const [th] = await env.sql<{ id: string }[]>`select thread_id id from email_inbound where disposition = 'posted' and thread_id is not null limit 1`;
const ids: string[] = [];
for (let i = 0; i < 500; i++) {
  const dr = await email.createDraft(env.ctx, bea, th!.id, { body: `Bench reply ${i}`, to: ["bob@customer.example"] });
  ids.push(dr.id);
}
// Approved as sendDraft does (the gate is not what this case measures, and its immediate drain would race the timer).
await env.sql`update email_outbound set state = 'approved', approved_by = ${bea.memberId}, next_attempt_at = now(), from_header = 'support@in.mue.example',
              reply_to = 'support+x@in.mue.example', message_id_header = id || '@mue.example' where id = any(${ids})`;
mock.script(...Array.from({ length: 500 }, (_, i) => (i % 10 === 3 ? "throttle" as const : "ok" as const)));
// Each row's time: from one provider call to the next (claim, compose, send, record), timed through a wrapping transport.
const sendMs: number[] = [];
let last = 0;
const timed = { send: async (raw: Uint8Array, envelope: { from: string; to: string[] }) => {
  const now = performance.now();
  if (last) sendMs.push(now - last);
  last = now;
  return p.send(raw, envelope);
} };
let retries = 0;
const tOut = performance.now();
for (let round = 0; round < 10; round++) {
  last = 0;
  const r = await drain(env.ctx, timed, 1000);
  retries += r.retried;
  if (!r.retried) break;
  await env.sql`update email_outbound set next_attempt_at = now() where state = 'approved'`;
}
// `n` counts sends; the percentiles are over every provider call, throttled ones included (`calls`).
const outbound = { ...stats(sendMs, performance.now() - tOut, 500), calls: sendMs.length + 1, retries, sent: (await env.sql`select count(*)::int n from email_outbound where state = 'sent' and id = any(${ids})`)[0]!["n"] };

// ---- events: 500 mixed delivery / bounce / complaint notifications -------------------------------------------------
const sent = await env.sql<{ provider_message_id: string }[]>`select provider_message_id from email_outbound where state = 'sent' and id = any(${ids})`;
const evMs: number[] = [];
const tEv = performance.now();
for (let i = 0; i < 500; i++) {
  const pm = sent[i % sent.length]!.provider_message_id;
  const kind = i % 10 === 0 ? "Complaint" : i % 5 === 0 ? "Bounce" : "Delivery";
  const body = mock.event(kind, pm, [`r${i}@customer.example`], i % 20 === 5 ? "Transient" : "Permanent");
  const t = performance.now();
  await email.snsPost(env.ctx, body);
  evMs.push(performance.now() - t);
}
const events = { ...stats(evMs, performance.now() - tEv), suppressions_created: (await env.sql`select count(*)::int n from email_suppressions`)[0]!["n"] };

clearInterval(sampler);
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: import.meta.dir, stdout: "pipe" }).stdout.toString().trim();
const result = {
  prototype: "P1", commit: head, bun: Bun.version, machine: { cpu: cpus()[0]?.model ?? "?", cores: cpus().length, mem_gb: Math.round(totalmem() / 2 ** 30) }, at: new Date().toISOString(),
  corpus: corpus.map((c) => c.name),
  baseline_postal_mime: { n: parseUs.length, us_per_message: +(parseUs.reduce((a, b) => a + b, 0) / parseUs.length).toFixed(1), max_us: +Math.max(...parseUs).toFixed(1) },
  projection_only: { n: projUs.length, us_per_message: +(projUs.reduce((a, b) => a + b, 0) / projUs.length).toFixed(1), max_us: +Math.max(...projUs).toFixed(1) },
  inbound_c1: inbound1, inbound_c8: inbound8, outbound, events,
  peak_rss_mb: Math.round(peakRss / 2 ** 20),
};
const json = JSON.stringify(result, null, 2);
if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${json}\n`);
}
console.log(json);
await mock.stop();
await env.close();
stopTestCluster();
