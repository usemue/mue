// Email's SES adapter (ADR 0019, E2): SNS message authenticity and subscription confirmation, the S3 staging prefix
// (head, get, delete, list), and SendRawEmail with the configuration set. The pipeline sees only `InboundEmail`,
// `ProviderEvent` and `EmailTransport`, so another provider is another adapter. This module reads no thread and no
// message, and imports nothing that does (the wall, §5.8).
import { createVerify } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { S3Client } from "bun";
import type { EmailSetup } from "../domain/config.ts";
import type { Verdict, Verdicts } from "../domain/email.ts";
import { Problem } from "../domain/problem.ts";
import { instanceCreds, type Creds } from "./files.ts";
import { putCapped } from "./ratelimit.ts";

/** A delivered mail, as the pipeline takes it whatever the provider. */
export interface InboundEmail {
  provider: "ses";
  providerMessageId: string;
  /** Envelope recipients, in the provider's order. */
  recipients: string[];
  /** The SMTP return path; empty for a null one (`<>`). */
  envelopeFrom: string | null;
  verdicts: Verdicts;
  receivedAt: Date;
  /** Where the raw mail waits (deleted once ingested). */
  key: string;
}

/** A delivery, bounce, complaint or reject the provider reports for a sent mail. */
export interface ProviderEvent {
  id: string;
  kind: "delivery" | "bounce" | "complaint" | "reject" | "other";
  /** `permanent`, `transient` or `undetermined` for a bounce. */
  bounceType: string | null;
  recipients: string[];
  providerMessageId: string | null;
  payload: unknown;
}

/**
 * What a send came to. `later`: nothing went out (an explicit throttle, or the request never reached SES), so it is
 * retried. `undeliverable`: SES refused it. `unknown`: it may have gone (the connection broke after the request was
 * written, a 5xx, an answer without a MessageId), so it is never sent again on its own.
 */
export type SendResult = { ok: true; providerMessageId: string } | { ok: false; kind: "later" | "undeliverable" | "unknown"; error: string };

/** What sends mail. Only the drain (email-send.ts) calls `send` (§5.8, pinned by a test). */
export interface EmailTransport {
  send(raw: Uint8Array, envelope: { from: string; to: string[] }): Promise<SendResult>;
}

/** A verified SNS message (signature version 2). */
export interface SnsMessage {
  Type: "Notification" | "SubscriptionConfirmation" | "UnsubscribeConfirmation";
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  Subject?: string;
  SubscribeURL?: string;
  Token?: string;
}

/** The only host SNS certificates and subscription confirmations are fetched from (§5.1). */
export const snsHost = (region: string) => `sns.${region}.amazonaws.com`;

/** The size SNS bodies may have: SNS messages are at most 256 KB, and the envelope adds little. */
export const MAX_SNS_BODY = 300 * 1024;

/** Where a quarantined mail's bytes are kept (30 days, by the bucket's lifecycle rule), beside the staging prefix. */
export const QUARANTINE_PREFIX = "email-quarantine/";

/** SNS signs with one certificate at a time and rotates it rarely: a handful covers every topic and rotation. */
const MAX_CERTS = 16;

/** Every call to AWS ends within this: the email tick runs under the sweeper's lock. */
const CALL_MS = 15_000;

/** `p`, or a rejection once `ms` pass (`p` itself is not cancelled: callers bound their own work). */
export function within<T>(p: Promise<T>, what: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms < 10_000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`}`)), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** SES throttling: nothing was sent, so it is retried with backoff. */
const THROTTLED = ["Throttling", "ThrottlingException", "TooManyRequestsException"];
/** Errors fetch raises before a request is written: refused, unresolvable or unreachable host, a TLS failure. */
const PRE_CONNECT = /^(ConnectionRefused|ECONNREFUSED|FailedToOpenSocket|ENOTFOUND|EAI_AGAIN|DNS|EHOSTUNREACH|ENETUNREACH|UNABLE_TO_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|ERR_TLS_CERT)/;
const errorCode = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? "");

export interface SesOptions {
  /** Credentials: static keys, else the instance role (as files.ts). */
  credentials?: () => Promise<Creds>;
  /** Test endpoints (the mock): S3 and SES. Certificates still come only from the pinned SNS host, through `fetcher`. */
  s3Endpoint?: string;
  /** How long one AWS call may take (tests shorten it). */
  callMs?: number;
  sesEndpoint?: string;
  fetcher?: typeof fetch;
}

const fields = (m: Record<string, string | undefined>, keys: string[]) => keys.flatMap((k) => (m[k] === undefined ? [] : [`${k}\n${m[k]}\n`])).join("");

/** The SES adapter for one email setup. */
export class SesProvider implements EmailTransport {
  private certs = new Map<string, Promise<string>>();
  private cached: { creds: Creds; aws: AwsClient; s3aws: AwsClient; s3: S3Client } | null = null;
  private readonly fetcher: typeof fetch;
  private readonly callMs: number;

  constructor(readonly setup: EmailSetup, private readonly opts: SesOptions = {}) {
    this.fetcher = opts.fetcher ?? fetch;
    this.callMs = opts.callMs ?? CALL_MS;
  }

  /** One AWS call, bounded. */
  private bounded<T>(p: Promise<T>, what: string): Promise<T> {
    return within(p, what, this.callMs);
  }

  private async clients(): Promise<{ aws: AwsClient; s3aws: AwsClient; s3: S3Client }> {
    if (this.cached && this.cached.creds.expires - Date.now() > 5 * 60_000) return this.cached;
    const creds = await this.bounded((this.opts.credentials ?? (() => instanceCreds(this.fetcher)))(), "AWS credentials");
    const keys = { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}) };
    this.cached = {
      creds,
      aws: new AwsClient({ ...keys, region: this.setup.region, service: "ses", retries: 0 }),
      s3aws: new AwsClient({ ...keys, region: this.setup.region, service: "s3", retries: 0 }),
      s3: new S3Client({ bucket: this.setup.bucket, region: this.setup.region, ...(this.opts.s3Endpoint ? { endpoint: this.opts.s3Endpoint } : {}), ...keys }),
    };
    return this.cached;
  }

  // ---- SNS (§5.1) ------------------------------------------------------------------------------------------------

  /**
   * An SNS POST body, verified: signature version 2 over the documented fields with the certificate from the pinned
   * HTTPS host (cached by normalised URL, capped), from one of the two configured topics. Anything else is 403 and is not recorded.
   */
  async verifySns(body: string): Promise<SnsMessage> {
    const refuse = (why: string) => new Problem(403, "bad_sns", why);
    let m: Record<string, string | undefined>;
    try {
      const v = JSON.parse(body) as unknown;
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
      m = Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string>;
    } catch {
      throw refuse("not an SNS message");
    }
    if (m["SignatureVersion"] !== "2") throw refuse("SignatureVersion must be 2");
    if (m["TopicArn"] !== this.setup.inbound_topic && m["TopicArn"] !== this.setup.events_topic) throw refuse("not a configured topic");
    const type = m["Type"];
    if (type !== "Notification" && type !== "SubscriptionConfirmation" && type !== "UnsubscribeConfirmation") throw refuse("unknown message type");
    for (const k of ["MessageId", "Message", "Timestamp", "Signature", "SigningCertURL"]) if (!m[k]) throw refuse(`missing ${k}`);
    if (!this.pinned(m["SigningCertURL"]!, true)) throw refuse("certificate URL is not the region's SNS host");
    const signed = type === "Notification"
      ? fields(m, ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"])
      : fields(m, ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"]);
    const cert = await this.cert(m["SigningCertURL"]!).catch(() => null);
    if (!cert) throw refuse("certificate unavailable");
    let ok = false;
    try {
      ok = createVerify("RSA-SHA256").update(signed, "utf8").verify(cert, m["Signature"]!, "base64");
    } catch {
      ok = false;
    }
    if (!ok) throw refuse("signature does not verify");
    return m as unknown as SnsMessage;
  }

  /**
   * `https://sns.<region>.amazonaws.com/…`, and for a certificate a `.pem` path with no query and no fragment: the
   * certificate is fetched and cached before the signature is checked, so a URL with free parts would let anyone fill
   * the cache. A SubscribeURL keeps its query (it carries the action and token).
   */
  private pinned(raw: string, pem: boolean): boolean {
    try {
      const u = new URL(raw);
      return u.protocol === "https:" && u.hostname === snsHost(this.setup.region) && u.port === "" && !u.username && !u.password
        && (!pem || (u.pathname.endsWith(".pem") && !u.search && !u.hash && !raw.includes("?") && !raw.includes("#")));
    } catch {
      return false;
    }
  }

  /** A certificate by its normalised URL (origin and path); at most `MAX_CERTS` are kept, the oldest going first. */
  private cert(raw: string): Promise<string> {
    const u = new URL(raw);
    const url = u.origin + u.pathname;
    let p = this.certs.get(url);
    if (!p) {
      p = (async () => {
        const r = await this.fetcher(url, { redirect: "error", signal: AbortSignal.timeout(this.callMs) });
        const text = await r.text();
        if (!r.ok || !text.includes("BEGIN CERTIFICATE") || text.length > 16_384) throw new Error("bad certificate");
        return text;
      })();
      putCapped(this.certs, url, p, MAX_CERTS);
      p.catch(() => {
        if (this.certs.get(url) === p) this.certs.delete(url);
      });
    }
    return p;
  }

  /** How many certificates are cached (tests). */
  get cachedCerts(): number {
    return this.certs.size;
  }

  /** Confirm a subscription to a configured topic: only by fetching its SubscribeURL on the pinned host. */
  async confirm(m: SnsMessage): Promise<void> {
    if (m.Type !== "SubscriptionConfirmation" || !m.SubscribeURL || !this.pinned(m.SubscribeURL, false)) throw new Problem(403, "bad_sns", "not a confirmable subscription");
    const r = await this.fetcher(m.SubscribeURL, { redirect: "error", signal: AbortSignal.timeout(this.callMs) });
    if (!r.ok) throw new Problem(502, "confirm_failed", `SNS answered ${r.status} to the subscription confirmation`);
  }

  /** An inbound topic notification as a delivery; null when it is not one this setup takes (§5.2). */
  receipt(m: SnsMessage): InboundEmail | null {
    const n = parseJson(m.Message) as { notificationType?: string; receipt?: Record<string, unknown>; mail?: Record<string, unknown> } | null;
    if (n?.notificationType !== "Received" || !n.receipt || !n.mail) return null;
    const action = n.receipt["action"] as Record<string, unknown> | undefined;
    const key = String(action?.["objectKey"] ?? "");
    if (action?.["type"] !== "S3" || action["bucketName"] !== this.setup.bucket || !this.inPrefix(key)) return null;
    const id = String(n.mail["messageId"] ?? "");
    if (!/^[\w.-]{1,128}$/.test(id)) return null;
    const verdict = (k: string): Verdict => {
      const s = String((n.receipt![k] as { status?: string } | undefined)?.status ?? "PROCESSING_FAILED").toUpperCase();
      return (["PASS", "FAIL", "GRAY", "PROCESSING_FAILED", "DISABLED"].includes(s) ? s : "PROCESSING_FAILED") as Verdict;
    };
    const recipients = Array.isArray(n.receipt["recipients"]) ? (n.receipt["recipients"] as unknown[]).map(String).slice(0, 100) : [];
    return {
      provider: "ses", providerMessageId: id, recipients, key,
      envelopeFrom: typeof n.mail["source"] === "string" ? n.mail["source"] : null,
      verdicts: { spam: verdict("spamVerdict"), virus: verdict("virusVerdict"), spf: verdict("spfVerdict"), dkim: verdict("dkimVerdict"), dmarc: verdict("dmarcVerdict"), dmarcPolicy: typeof n.receipt["dmarcPolicy"] === "string" ? n.receipt["dmarcPolicy"] : null },
      receivedAt: new Date(String(n.mail["timestamp"] ?? m.Timestamp)),
    };
  }

  /** An events topic notification (configuration set) as a provider event; null when it is not one. */
  event(m: SnsMessage): ProviderEvent | null {
    const n = parseJson(m.Message) as Record<string, unknown> | null;
    const type = String(n?.["eventType"] ?? n?.["notificationType"] ?? "");
    if (!n || !type) return null;
    const mail = (n["mail"] ?? {}) as Record<string, unknown>;
    const addrs = (list: unknown, key = "emailAddress") => (Array.isArray(list) ? list : []).map((x) => String(typeof x === "string" ? x : (x as Record<string, unknown>)?.[key] ?? "")).filter(Boolean).slice(0, 100);
    const bounce = n["bounce"] as Record<string, unknown> | undefined;
    const kinds: Record<string, ProviderEvent["kind"]> = { Delivery: "delivery", Bounce: "bounce", Complaint: "complaint", Reject: "reject" };
    const kind = kinds[type] ?? "other";
    return {
      id: m.MessageId, kind,
      bounceType: bounce ? String(bounce["bounceType"] ?? "").toLowerCase() || null : null,
      recipients: kind === "bounce" ? addrs(bounce?.["bouncedRecipients"]) : kind === "complaint" ? addrs((n["complaint"] as Record<string, unknown> | undefined)?.["complainedRecipients"])
        : kind === "delivery" ? addrs((n["delivery"] as Record<string, unknown> | undefined)?.["recipients"]) : addrs(mail["destination"]),
      providerMessageId: typeof mail["messageId"] === "string" ? mail["messageId"] : null,
      payload: n,
    };
  }

  // ---- the staging prefix (§5.2, §5.3) ---------------------------------------------------------------------------

  /** A key under the configured prefix, with no `..` and nothing that walks: the only keys fetched or deleted. */
  inPrefix(key: string): boolean {
    return key.startsWith(this.setup.prefix) && key.length > this.setup.prefix.length && key.length <= 1024 && !key.includes("..") && !/[\u0000-\u001f\\]/.test(key) && !key.slice(this.setup.prefix.length).includes("/");
  }

  private scoped(key: string): string {
    if (!this.inPrefix(key)) throw new Problem(403, "bad_key", "an object outside the email prefix");
    return key;
  }

  /** Its size, or null when it is gone. */
  async size(key: string): Promise<number | null> {
    const f = (await this.clients()).s3.file(this.scoped(key));
    return (await this.bounded(f.exists(), "S3 head")) ? (await this.bounded(f.stat(), "S3 head")).size : null;
  }

  /** The raw mail, read only up to `max` bytes (the caller checked the size first; this checks the bytes too). */
  async get(key: string, max: number): Promise<Uint8Array | null> {
    const f = (await this.clients()).s3.file(this.scoped(key));
    if (!(await this.bounded(f.exists(), "S3 head"))) return null;
    const bytes = new Uint8Array(await this.bounded(f.arrayBuffer(), "S3 get"));
    if (bytes.byteLength > max) throw new Problem(413, "too_large", "mail over the size cap");
    return bytes;
  }

  async delete(key: string): Promise<void> {
    await this.bounded((await this.clients()).s3.delete(this.scoped(key)), "S3 delete");
  }

  /**
   * Keep a staged mail's bytes: a server-side copy to `email-quarantine/<message id>` (S3 CopyObject), before the staged
   * object is dropped. Returns the copy's key; throws when the copy fails, so the mail stays staged and is retried.
   */
  async keep(key: string): Promise<string> {
    const from = this.scoped(key);
    const to = `${QUARANTINE_PREFIX}${this.messageIdOf(from)}`;
    const url = this.opts.s3Endpoint ? `${this.opts.s3Endpoint}/${this.setup.bucket}/${to}` : `https://${this.setup.bucket}.s3.${this.setup.region}.amazonaws.com/${to}`;
    const r = await (await this.clients()).s3aws.fetch(url, { method: "PUT", headers: { "x-amz-copy-source": encodeURI(`/${this.setup.bucket}/${from}`) }, signal: AbortSignal.timeout(this.callMs) });
    // CopyObject can answer 200 with an error in its body.
    const text = await r.text();
    if (!r.ok || /<Error>/.test(text)) throw new Error(`S3 copy to ${QUARANTINE_PREFIX} answered ${r.status}: ${text.slice(0, 200)}`);
    return to;
  }

  /** The first `limit` objects under the prefix in key order (S3 lists by key, not by age), then sorted oldest first. */
  async list(limit = 100): Promise<{ key: string; lastModified: Date }[]> {
    const r = await this.bounded((await this.clients()).s3.list({ prefix: this.setup.prefix, maxKeys: Math.min(limit, 1000) }), "S3 list");
    return (r.contents ?? []).filter((o) => this.inPrefix(o.key)).map((o) => ({ key: o.key, lastModified: new Date(o.lastModified ?? 0) }))
      .sort((a, b) => a.lastModified.getTime() - b.lastModified.getTime()).slice(0, limit);
  }

  /** The SES message ID a staged object holds: the S3 action names it after the message. */
  messageIdOf(key: string): string {
    return key.slice(this.setup.prefix.length);
  }

  // ---- sending -----------------------------------------------------------------------------------------------------

  /**
   * SendRawEmail with the configuration set. Only what certainly sent nothing is `later`: an explicit throttle (429,
   * `Throttling`), or a failure before the request was written (credentials, a refused or unresolvable host). A break
   * after that, a 5xx or a 200 without a MessageId is `unknown` (SES has no idempotency key); a 4xx refusal is
   * `undeliverable`.
   */
  async send(raw: Uint8Array, envelope: { from: string; to: string[] }): Promise<SendResult> {
    const form = new URLSearchParams({ Action: "SendRawEmail", Version: "2010-12-01", ConfigurationSetName: this.setup.configuration_set, Source: envelope.from, "RawMessage.Data": Buffer.from(raw).toString("base64") });
    envelope.to.forEach((to, i) => form.set(`Destinations.member.${i + 1}`, to));
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
    let aws: AwsClient;
    try {
      aws = (await this.clients()).aws;
    } catch (e) {
      return { ok: false, kind: "later", error: `credentials: ${why(e)}` };
    }
    let r: Response;
    try {
      r = await aws.fetch(this.opts.sesEndpoint ?? `https://email.${this.setup.region}.amazonaws.com/`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString(), signal: AbortSignal.timeout(this.callMs),
      });
    } catch (e) {
      return { ok: false, kind: PRE_CONNECT.test(errorCode(e)) ? "later" : "unknown", error: `network: ${why(e)}` };
    }
    let text: string;
    try {
      text = await r.text();
    } catch (e) {
      return { ok: false, kind: "unknown", error: `network: SES's answer (HTTP ${r.status}) was cut off: ${why(e)}` };
    }
    const tag = (name: string) => new RegExp(`<${name}>([^<]{0,1000})</${name}>`).exec(text)?.[1] ?? null;
    if (r.ok) {
      const id = tag("MessageId");
      return id ? { ok: true, providerMessageId: id } : { ok: false, kind: "unknown", error: "SES answered without a MessageId" };
    }
    const code = tag("Code") ?? `HTTP ${r.status}`;
    const message = `${code}: ${tag("Message") ?? text.slice(0, 200)}`;
    if (r.status === 429 || THROTTLED.includes(code)) return { ok: false, kind: "later", error: message };
    return { ok: false, kind: r.status >= 500 ? "unknown" : "undeliverable", error: message };
  }
}

function parseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** The verdicts SES wrote at the top of a staged mail (the first of each header is SES's own), for the backstop sweep. */
export function stagedVerdicts(raw: Uint8Array): { verdicts: Verdicts; envelopeFrom: string | null } {
  const head = new TextDecoder("latin1").decode(raw.subarray(0, 64 * 1024)).split(/\r?\n\r?\n/)[0] ?? "";
  const lines = head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  const firstOf = (name: string) => lines.find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`))?.slice(name.length + 1).trim() ?? null;
  const v = (s: string | null): Verdict => {
    const x = (s ?? "").split(/\s/)[0]!.toUpperCase();
    return (["PASS", "FAIL", "GRAY", "PROCESSING_FAILED"].includes(x) ? x : "PROCESSING_FAILED") as Verdict;
  };
  const auth = firstOf("Authentication-Results") ?? "";
  const res = (k: string): Verdict => {
    const m = new RegExp(`\\b${k}=(\\w+)`, "i").exec(auth);
    return !m ? "PROCESSING_FAILED" : m[1]!.toLowerCase() === "pass" ? "PASS" : m[1]!.toLowerCase() === "fail" ? "FAIL" : "GRAY";
  };
  const returnPath = firstOf("Return-Path");
  return {
    verdicts: { spam: v(firstOf("X-SES-Spam-Verdict")), virus: v(firstOf("X-SES-Virus-Verdict")), spf: res("spf"), dkim: res("dkim"), dmarc: res("dmarc"), dmarcPolicy: null },
    envelopeFrom: returnPath === null ? null : returnPath.replace(/^<|>$/g, ""),
  };
}
