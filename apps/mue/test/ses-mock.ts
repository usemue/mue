#!/usr/bin/env bun
// A mock of the AWS side of email (ADR 0019) for tests, the benchmark and demos, modelled on slack-mock.ts:
// - S3 (path style, as Bun's S3Client calls it): GET, HEAD and DELETE on objects, ListObjectsV2, CopyObject (a PUT with
//   x-amz-copy-source); `hang("list")` makes ListObjectsV2 never answer (S3 down);
// - SNS: its own self-signed certificate (served for the pinned `sns.<region>.amazonaws.com` URL through `fetcher`),
//   signature version 2 over the documented fields, subscription confirmations;
// - SES: receiving (`deliver` stages the raw mail in S3 with SES's own top headers and returns the signed inbound
//   notification) and SendRawEmail (records the raw MIME; scripted Throttling, MessageRejected, a 500, or `stall`: it
//   answers only after 2 s, though the mail is sent, as when a connection breaks after SES took it), and the configuration
//   set's delivery, bounce and complaint events as signed notifications.
// Run it alone with `bun test/ses-mock.ts` to poke at it.
import { createSign, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { snsHost } from "../src/server/email-ses.ts";

export interface SentMail { id: string; raw: string; source: string; destinations: string[]; configurationSet: string | null }
type Answer = "ok" | "throttle" | "reject" | "error500" | "stall";
export interface MockVerdicts { spam?: string; virus?: string; spf?: string; dkim?: string; dmarc?: string; dmarc_policy?: string }

/** A self-signed RSA certificate and its key, made with openssl (the mock's own CA). */
function makeCert(region: string): { cert: string; key: string } {
  const dir = mkdtempSync(`${tmpdir()}/ses-mock-`);
  try {
    const r = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${snsHost(region)}`, "-days", "2", "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`], { stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`openssl: ${r.stderr.toString()}`);
    return { cert: readFileSync(`${dir}/cert.pem`, "utf8"), key: readFileSync(`${dir}/key.pem`, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function startSesMock(opts: { region?: string; bucket?: string; prefix?: string; inboundTopic?: string; eventsTopic?: string; port?: number } = {}) {
  const region = opts.region ?? "ca-central-1";
  const bucket = opts.bucket ?? "mue-uploads";
  const prefix = opts.prefix ?? "email-in/";
  const account = "123456789012";
  const inboundTopic = opts.inboundTopic ?? `arn:aws:sns:${region}:${account}:mue-email-inbound`;
  const eventsTopic = opts.eventsTopic ?? `arn:aws:sns:${region}:${account}:mue-email-events`;
  const { cert, key } = makeCert(region);
  const certUrl = `https://${snsHost(region)}/SimpleNotificationService-mock${randomUUID().slice(0, 8)}.pem`;
  /** Bucket objects by key. */
  const objects = new Map<string, { bytes: Uint8Array; modified: Date }>();
  const sent: SentMail[] = [];
  const confirmed: string[] = [];
  const calls: { service: "s3" | "ses"; method: string; path: string }[] = [];
  /** Scripted answers for the next SendRawEmail calls, in order. */
  const script: Answer[] = [];
  /** S3 operations that never answer (until the mock stops). */
  const hanging = new Set<"list">();
  /** Hung requests, answered 503 when the hang is lifted or the mock stops (so the server can close). */
  const hung: (() => void)[] = [];
  const never = () => new Promise<Response>((resolve) => hung.push(() => resolve(new Response(null, { status: 503 }))));
  const release = () => hung.splice(0).forEach((f) => f());
  let seq = 0;

  const sign = (m: Record<string, string>): Record<string, string> => {
    const keys = m["Type"] === "Notification" ? ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"] : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
    const text = keys.flatMap((k) => (m[k] === undefined ? [] : [`${k}\n${m[k]}\n`])).join("");
    return { ...m, SignatureVersion: "2", SigningCertURL: certUrl, Signature: createSign("RSA-SHA256").update(text, "utf8").sign(key, "base64") };
  };
  const notification = (topic: string, message: unknown, extra: Record<string, string> = {}): string =>
    JSON.stringify(sign({ Type: "Notification", MessageId: randomUUID(), TopicArn: topic, Message: JSON.stringify(message), Timestamp: new Date().toISOString(), UnsubscribeURL: `https://${snsHost(region)}/?Action=Unsubscribe`, ...extra }));

  const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, { status, headers: { "content-type": "application/xml" } });
  const sesError = (code: string, message: string, status: number) => xml(`<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>${randomUUID()}</RequestId></ErrorResponse>`, status);

  const server = Bun.serve({
    port: opts.port ?? 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/ses") {
        calls.push({ service: "ses", method: req.method, path: url.pathname });
        if (!req.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) return sesError("MissingAuthenticationToken", "unsigned", 403);
        const form = new URLSearchParams(await req.text());
        if (form.get("Action") !== "SendRawEmail") return sesError("InvalidAction", "only SendRawEmail", 400);
        const next = script.shift();
        if (next === "throttle") return sesError("Throttling", "Maximum sending rate exceeded.", 400);
        if (next === "reject") return sesError("MessageRejected", "Email address is not verified.", 400);
        if (next === "error500") return sesError("InternalFailure", "oops", 500);
        if (next === "stall") await Bun.sleep(2_000);
        const destinations = [...form.entries()].filter(([k]) => k.startsWith("Destinations.member.")).map(([, v]) => v);
        const id = `0100018c${(seq++).toString(16).padStart(8, "0")}-${randomUUID()}-000000`;
        sent.push({ id, raw: Buffer.from(form.get("RawMessage.Data") ?? "", "base64").toString("utf8"), source: form.get("Source") ?? "", destinations, configurationSet: form.get("ConfigurationSetName") });
        return xml(`<SendRawEmailResponse xmlns="http://ses.amazonaws.com/doc/2010-12-01/"><SendRawEmailResult><MessageId>${id}</MessageId></SendRawEmailResult><ResponseMetadata><RequestId>${randomUUID()}</RequestId></ResponseMetadata></SendRawEmailResponse>`);
      }
      // S3, path style: /<bucket>/<key> and /<bucket>/?list-type=2.
      calls.push({ service: "s3", method: req.method, path: url.pathname });
      const [, b, ...rest] = url.pathname.split("/");
      if (b !== bucket) return xml("<Error><Code>NoSuchBucket</Code></Error>", 404);
      const k = decodeURIComponent(rest.join("/"));
      if (!k && req.method === "GET" && url.searchParams.get("list-type") === "2") {
        if (hanging.has("list")) return never();
        const p = url.searchParams.get("prefix") ?? "";
        const max = Number(url.searchParams.get("max-keys") ?? 1000);
        const items = [...objects.entries()].filter(([key]) => key.startsWith(p)).slice(0, max);
        return xml(`<ListBucketResult><Name>${bucket}</Name><Prefix>${p}</Prefix><KeyCount>${items.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>false</IsTruncated>${items.map(([key, o]) => `<Contents><Key>${key}</Key><LastModified>${o.modified.toISOString()}</LastModified><Size>${o.bytes.byteLength}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join("")}</ListBucketResult>`);
      }
      const source = req.headers.get("x-amz-copy-source");
      if (req.method === "PUT" && source) {
        if (!req.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) return xml("<Error><Code>AccessDenied</Code></Error>", 403);
        const [, b2, ...from] = decodeURI(source).split("/");
        const src = b2 === bucket ? objects.get(from.join("/")) : undefined;
        if (!src) return xml("<Error><Code>NoSuchKey</Code></Error>", 404);
        objects.set(k, { bytes: src.bytes, modified: new Date() });
        return xml(`<CopyObjectResult><LastModified>${new Date().toISOString()}</LastModified><ETag>"${seq}"</ETag></CopyObjectResult>`);
      }
      const o = objects.get(k);
      if (req.method === "DELETE") {
        objects.delete(k);
        return new Response(null, { status: 204 });
      }
      if (!o) return req.method === "HEAD" ? new Response(null, { status: 404 }) : xml("<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>", 404);
      const headers = { "content-length": String(o.bytes.byteLength), "last-modified": o.modified.toUTCString(), "content-type": "application/octet-stream", etag: `"${seq}"` };
      if (req.method === "HEAD") return new Response(null, { headers });
      if (req.method === "GET") return new Response(o.bytes as Uint8Array<ArrayBuffer>, { headers });
      return xml("<Error><Code>MethodNotAllowed</Code></Error>", 405);
    },
  });
  const base = `http://127.0.0.1:${server.port}`;

  /** The `fetch` the SES adapter gets: the pinned SNS host is answered here; everything else goes out as usual. */
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === snsHost(region)) {
      if (url.href === certUrl) return new Response(cert);
      if (url.searchParams.get("Action") === "ConfirmSubscription") {
        confirmed.push(url.searchParams.get("TopicArn") ?? "");
        return new Response("<ConfirmSubscriptionResponse/>");
      }
      return new Response("not found", { status: 404 });
    }
    return fetch(input as Request, init);
  }) as typeof fetch;

  /** The text SES writes at the top of a staged mail. */
  const sesHeaders = (v: Required<MockVerdicts>, source: string, recipients: string[]) => [
    `Return-Path: <${source}>`,
    `Received: from mail.example (mail.example [192.0.2.1]) by inbound-smtp.${region}.amazonaws.com with SMTP id ${randomUUID()} for ${recipients[0]}; ${new Date().toUTCString()}`,
    `X-SES-Spam-Verdict: ${v.spam}`,
    `X-SES-Virus-Verdict: ${v.virus}`,
    `Received-SPF: ${v.spf.toLowerCase()} (spfCheck: mock) client-ip=192.0.2.1;`,
    `Authentication-Results: amazonses.com; spf=${v.spf.toLowerCase()} smtp.mailfrom=${source}; dkim=${v.dkim.toLowerCase()} header.i=@mock; dmarc=${v.dmarc.toLowerCase()} header.from=mock;`,
    "",
  ].join("\r\n");

  /** Verdicts a fixture scripts with `X-Mue-Fixture-Verdicts: dmarc=FAIL dmarc_policy=reject`. */
  const fixtureVerdicts = (raw: Uint8Array): MockVerdicts => {
    const m = /^X-Mue-Fixture-Verdicts:\s*(.+)$/im.exec(new TextDecoder("latin1").decode(raw.subarray(0, 32_768)));
    return Object.fromEntries((m?.[1] ?? "").trim().split(/\s+/).filter(Boolean).map((p) => p.split("=") as [string, string]));
  };

  return {
    base, region, bucket, prefix, inboundTopic, eventsTopic, certUrl, objects, sent, confirmed, calls, fetcher,
    /** The next SendRawEmail calls are answered like this, in order (`ok` sends). */
    script(...answers: Answer[]) {
      script.push(...answers);
    },
    /** S3 ListObjectsV2 never answers (on) or answers again (off). */
    hang(op: "list", on = true) {
      if (on) hanging.add(op);
      else {
        hanging.delete(op);
        release();
      }
    },
    /**
     * SES receives a mail: the raw bytes are staged at `<prefix><messageId>` with SES's top headers, and the signed
     * inbound notification is returned (post it to Mue's /email/ses). `stage: false` leaves S3 empty (a lost object).
     */
    deliver(raw: Uint8Array | string, o: { recipients: string[]; source?: string; verdicts?: MockVerdicts; messageId?: string; stage?: boolean; modified?: Date }): { body: string; messageId: string; key: string } {
      const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
      const fv = { ...fixtureVerdicts(bytes), ...o.verdicts };
      const v = { spam: fv.spam ?? "PASS", virus: fv.virus ?? "PASS", spf: fv.spf ?? "PASS", dkim: fv.dkim ?? "PASS", dmarc: fv.dmarc ?? "PASS", dmarc_policy: fv.dmarc_policy ?? "" };
      const id = o.messageId ?? `mock${(seq++).toString(36)}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const key = `${prefix}${id}`;
      const source = o.source ?? "sender@customer.example";
      const top = new TextEncoder().encode(sesHeaders(v, source, o.recipients));
      const staged = new Uint8Array(top.byteLength + bytes.byteLength);
      staged.set(top);
      staged.set(bytes, top.byteLength);
      if (o.stage !== false) objects.set(key, { bytes: staged, modified: o.modified ?? new Date() });
      const status = (s: string) => ({ status: s });
      const message = {
        notificationType: "Received",
        receipt: {
          timestamp: new Date().toISOString(), processingTimeMillis: 400, recipients: o.recipients,
          spamVerdict: status(v.spam), virusVerdict: status(v.virus), spfVerdict: status(v.spf), dkimVerdict: status(v.dkim), dmarcVerdict: status(v.dmarc),
          ...(v.dmarc_policy ? { dmarcPolicy: v.dmarc_policy } : {}),
          action: { type: "S3", topicArn: inboundTopic, bucketName: bucket, objectKeyPrefix: prefix, objectKey: key },
        },
        mail: { timestamp: new Date().toISOString(), source, messageId: id, destination: o.recipients, headersTruncated: false, headers: [], commonHeaders: {} },
      };
      return { body: notification(inboundTopic, message, { Subject: "Amazon SES Email Receipt Notification" }), messageId: id, key };
    },
    /** A configuration-set event for a sent mail, signed (post it to Mue's /email/ses). */
    event(kind: "Delivery" | "Bounce" | "Complaint" | "Reject", providerMessageId: string, recipients: string[], bounceType: "Permanent" | "Transient" | "Undetermined" = "Permanent"): string {
      const mail = { timestamp: new Date().toISOString(), source: "support@in.mue.example", messageId: providerMessageId, destination: recipients };
      const detail = kind === "Bounce" ? { bounce: { bounceType, bounceSubType: "General", bouncedRecipients: recipients.map((emailAddress) => ({ emailAddress, action: "failed", status: "5.1.1" })), timestamp: new Date().toISOString() } }
        : kind === "Complaint" ? { complaint: { complainedRecipients: recipients.map((emailAddress) => ({ emailAddress })), complaintFeedbackType: "abuse", timestamp: new Date().toISOString() } }
        : kind === "Delivery" ? { delivery: { recipients, timestamp: new Date().toISOString(), smtpResponse: "250 ok" } }
        : { reject: { reason: "Bad content" } };
      return notification(eventsTopic, { eventType: kind, mail, ...detail });
    },
    /** A signed SubscriptionConfirmation for a topic. */
    subscription(topic: string): string {
      return JSON.stringify(sign({
        Type: "SubscriptionConfirmation", MessageId: randomUUID(), TopicArn: topic, Token: randomUUID(), Message: `You have chosen to subscribe to the topic ${topic}.`,
        SubscribeURL: `https://${snsHost(region)}/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(topic)}&Token=x`, Timestamp: new Date().toISOString(),
      }));
    },
    /** Sign any fields (tests forge and tamper with these). */
    sign,
    /** The ops/email.yaml this mock answers for. */
    emailYaml(domain = "mue.example") {
      return `domain: ${domain}\nbucket: ${bucket}\nprefix: ${prefix}\nregion: ${region}\ninbound_topic: ${inboundTopic}\nevents_topic: ${eventsTopic}\nconfiguration_set: mue-email\n`;
    },
    /** The SES adapter's options against this mock. */
    providerOptions() {
      return { s3Endpoint: base, sesEndpoint: `${base}/ses`, fetcher, credentials: async () => ({ accessKeyId: "AKIAMOCK", secretAccessKey: "mock", expires: Infinity }) };
    },
    stop: () => {
      release();
      return server.stop(true);
    },
  };
}

export type SesMock = ReturnType<typeof startSesMock>;

if (import.meta.main) {
  const m = startSesMock({ port: Number(process.env["PORT"] ?? 0) || undefined! });
  console.log(`ses mock on ${m.base} (S3 bucket ${m.bucket}, SES at ${m.base}/ses)\nops/email.yaml:\n${m.emailYaml()}`);
}
