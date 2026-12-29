#!/usr/bin/env bun
// Email's live smoke test (ADR 0019, plan §6 step 8): sends one real mail through SES from a channel address to another
// address on the inbound domain, waits for SES's receipt rule to store it under the email prefix, checks it is the mail
// that was sent, and deletes it. It changes no configuration, DNS or Mue data. Without AWS credentials it does nothing.
//
//   AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… [AWS_SESSION_TOKEN=…] (or MUE_EMAIL_SMOKE_INSTANCE_ROLE=1 on the host)
//   MUE_EMAIL_DOMAIN=usemue.com MUE_EMAIL_BUCKET=<uploads bucket> MUE_EMAIL_CONFIGURATION_SET=mue-email
//   [MUE_EMAIL_FROM=support] [MUE_EMAIL_TO=smoke] [MUE_EMAIL_REGION=ca-central-1] bun scripts/email-smoke.ts
import type { EmailSetup } from "../src/domain/config.ts";
import { SesProvider } from "../src/server/email-ses.ts";

const env = process.env;
const staticKeys = !!(env["AWS_ACCESS_KEY_ID"] && env["AWS_SECRET_ACCESS_KEY"]);
if (!staticKeys && env["MUE_EMAIL_SMOKE_INSTANCE_ROLE"] !== "1") {
  console.log("skipped: no AWS credentials");
  process.exit(0);
}
const need = (k: string) => env[k] ?? (console.error(`email-smoke: ${k} is required`), process.exit(2));
const region = env["MUE_EMAIL_REGION"] ?? "ca-central-1";
const domain = need("MUE_EMAIL_DOMAIN");
const inbound = `${env["MUE_EMAIL_INBOUND_SUBDOMAIN"] ?? "in"}.${domain}`;
const setup: EmailSetup = {
  domain, inbound, region, bucket: need("MUE_EMAIL_BUCKET"), prefix: env["MUE_EMAIL_PREFIX"] ?? "email-in/",
  inbound_topic: "", events_topic: "", configuration_set: need("MUE_EMAIL_CONFIGURATION_SET"), secret: null,
  limits: { per_address_minute: 60, per_sender_hour: 30, max_bytes: 25 * 1024 * 1024 }, routes: { file: "", legacy: false, exact: new Map(), patterns: [], catchAll: null, reserved: new Set(), warnings: [] },
};
const p = new SesProvider(setup, staticKeys ? {
  credentials: async () => ({ accessKeyId: env["AWS_ACCESS_KEY_ID"]!, secretAccessKey: env["AWS_SECRET_ACCESS_KEY"]!, ...(env["AWS_SESSION_TOKEN"] ? { sessionToken: env["AWS_SESSION_TOKEN"] } : {}), expires: Infinity }),
} : {});
const from = `${env["MUE_EMAIL_FROM"] ?? "support"}@${inbound}`;
const to = `${env["MUE_EMAIL_TO"] ?? "smoke"}@${inbound}`;
const marker = `mue-smoke-${crypto.randomUUID()}`;
const raw = new TextEncoder().encode([
  `From: Mue smoke test <${from}>`, `To: ${to}`, `Subject: Mue email smoke ${marker}`, `Message-ID: <${marker}@${domain}>`,
  `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", `Smoke test ${marker}.`, "",
].join("\r\n"));

console.log(`sending ${marker} from ${from} to ${to} through SES ${region}`);
const sent = await p.send(raw, { from, to: [to] });
if (!sent.ok) {
  console.error(`email-smoke: send failed (${sent.kind}): ${sent.error}`);
  process.exit(1);
}
console.log(`sent: SES message ${sent.providerMessageId}; waiting for the receipt rule to store it`);
const deadline = Date.now() + 120_000;
while (Date.now() < deadline) {
  for (const o of await p.list(200)) {
    const bytes = await p.get(o.key, setup.limits.max_bytes);
    if (!bytes || !new TextDecoder().decode(bytes).includes(marker)) continue;
    await p.delete(o.key);
    console.log(`received: ${o.key} (${bytes.byteLength} bytes), deleted. Email works both ways.`);
    process.exit(0);
  }
  await Bun.sleep(3_000);
}
console.error("email-smoke: sent, but nothing arrived within 2 minutes (check the MX record, the receipt rule set and SES sandbox limits)");
process.exit(1);
