// Files (ADR 0011): images and other files pasted into a thread. Bytes go to a FileStore keyed by
// the row's ID (never the uploaded name); the row holds the metadata and decides who reads it: the
// uploader until a message carries it, then whoever can read that message's thread.
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { S3Client } from "bun";
import { newId, sha256 } from "../domain/ids.ts";
import { can, type Actor } from "../domain/access.ts";
import { resolveChannelRef } from "../domain/config.ts";
import { invalid, notFound, Problem } from "../domain/problem.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { liveLeadClaim } from "./leadlane.ts";
import { liveClaim, scrubberForClaim } from "./secrets.ts";
import { channelOf, getThread } from "./work.ts";

import { formatBytes, INLINE_TYPES, MAX_FILE_BYTES, MAX_FILES_PER_MESSAGE, MAX_IMAGE_BYTES, type FileMeta } from "../domain/files.ts";

export { MAX_FILE_BYTES, type FileMeta };

export interface FileStore {
  readonly kind: "local" | "s3";
  put(key: string, bytes: Uint8Array, mime: string): Promise<void>;
  /** The bytes, or null when the store has no such key. */
  get(key: string): Promise<Uint8Array | null>;
  /** Whether the store holds the key, without reading its bytes. */
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

const KEY = /^fl_[0-9a-z]{26}$/;
const checkKey = (key: string): string => {
  if (!KEY.test(key)) throw new Error(`bad file key ${JSON.stringify(key)}`);
  return key;
};

/**
 * A folder only this server reads: 0700, files 0600, names are file IDs (checked, so nothing can
 * walk out of it). It is outside the web build and never served statically; bytes leave only
 * through the access-checked routes.
 */
export function localStore(dir: string): FileStore {
  let made = false;
  const ensure = () => {
    if (made) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    made = true;
  };
  return {
    kind: "local",
    async put(key, bytes) {
      ensure();
      // Written aside and renamed, so a cut-short write never sits under a file ID.
      const path = `${dir}/${checkKey(key)}`;
      try {
        writeFileSync(`${path}.part`, bytes, { mode: 0o600 });
        renameSync(`${path}.part`, path);
      } catch (e) {
        rmSync(`${path}.part`, { force: true });
        throw e;
      }
    },
    async get(key) {
      const f = Bun.file(`${dir}/${checkKey(key)}`);
      return (await f.exists()) ? new Uint8Array(await f.arrayBuffer()) : null;
    },
    async exists(key) {
      return Bun.file(`${dir}/${checkKey(key)}`).exists();
    },
    async delete(key) {
      rmSync(`${dir}/${checkKey(key)}`, { force: true });
    },
  };
}

export type Creds = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expires: number };

/**
 * The EC2 instance role's credentials over IMDSv2 (Bun's S3 client reads only static keys). Kept
 * until five minutes before they expire. Email's SES adapter (ADR 0019) reads them too.
 */
export async function instanceCreds(fetcher: typeof fetch = fetch): Promise<Creds> {
  const base = "http://169.254.169.254/latest";
  const token = await (await fetcher(`${base}/api/token`, { method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "300" } })).text();
  const h = { "x-aws-ec2-metadata-token": token };
  const role = (await (await fetcher(`${base}/meta-data/iam/security-credentials/`, { headers: h })).text()).split("\n")[0]!.trim();
  if (!role) throw new Error("no instance role for S3 uploads");
  const r = (await (await fetcher(`${base}/meta-data/iam/security-credentials/${role}`, { headers: h })).json()) as { AccessKeyId: string; SecretAccessKey: string; Token: string; Expiration: string };
  return { accessKeyId: r.AccessKeyId, secretAccessKey: r.SecretAccessKey, sessionToken: r.Token, expires: Date.parse(r.Expiration) };
}

/**
 * A private S3 bucket (public access blocked, encrypted, TLS only). The server
 * reads and writes it with its own credentials and never hands out bucket URLs. Static keys from
 * AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN) when set, else the instance role.
 */
export function s3Store(url: string, opts: { region?: string; endpoint?: string; env?: Record<string, string | undefined>; fetcher?: typeof fetch } = {}): FileStore {
  const m = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(url);
  if (!m) throw new Error(`MUE_UPLOADS must be s3://<bucket>[/prefix], got ${url}`);
  const bucket = m[1]!;
  const prefix = (m[2] ?? "").replace(/\/+$/, "");
  const env = opts.env ?? process.env;
  const region = opts.region ?? env["AWS_REGION"] ?? env["AWS_DEFAULT_REGION"] ?? "ca-central-1";
  const endpoint = opts.endpoint ?? env["MUE_UPLOADS_ENDPOINT"];
  const fixed = env["AWS_ACCESS_KEY_ID"] && env["AWS_SECRET_ACCESS_KEY"]
    ? { accessKeyId: env["AWS_ACCESS_KEY_ID"], secretAccessKey: env["AWS_SECRET_ACCESS_KEY"], ...(env["AWS_SESSION_TOKEN"] ? { sessionToken: env["AWS_SESSION_TOKEN"] } : {}), expires: Infinity }
    : null;
  let cached: { creds: Creds; client: S3Client } | null = null;
  const client = async (): Promise<S3Client> => {
    if (cached && cached.creds.expires - Date.now() > 5 * 60_000) return cached.client;
    const creds = fixed ?? (await instanceCreds(opts.fetcher));
    cached = { creds, client: new S3Client({ bucket, region, ...(endpoint ? { endpoint } : {}), accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}) }) };
    return cached.client;
  };
  const path = (key: string) => (prefix ? `${prefix}/${checkKey(key)}` : checkKey(key));
  return {
    kind: "s3",
    async put(key, bytes, mime) {
      await (await client()).write(path(key), bytes, { type: mime });
    },
    async get(key) {
      const c = await client();
      const f = c.file(path(key));
      if (!(await f.exists())) return null;
      return new Uint8Array(await f.arrayBuffer());
    },
    async exists(key) {
      return (await client()).file(path(key)).exists();
    },
    async delete(key) {
      await (await client()).delete(path(key));
    },
  };
}

/** The store `MUE_UPLOADS` names: unset is the local folder `<MUE_HOME>/uploads`; `s3://bucket[/prefix]` is S3. */
export function storeFrom(spec: string | undefined, home: string): FileStore {
  if (!spec) return localStore(`${home}/uploads`);
  if (spec.startsWith("s3://")) return s3Store(spec);
  if (spec.startsWith("/")) return localStore(spec);
  throw new Error(`MUE_UPLOADS is an absolute folder or s3://<bucket>[/prefix], got ${spec}`);
}

/** A shown name: no folders, no control characters, at most 255 characters. */
export function cleanName(raw: string | undefined | null): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const name = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
  return name && name !== "." && name !== ".." ? name : "file";
}

/** A declared type, kept only when it looks like one (else application/octet-stream). */
export function cleanMime(raw: string | undefined | null): string {
  const m = (raw ?? "").trim().toLowerCase();
  return /^[a-z0-9][\w.+-]*\/[\w.+-]+$/.test(m) && m.length <= 100 ? m : "application/octet-stream";
}

const tooLarge = (max = MAX_FILE_BYTES) => new Problem(413, "too_large", `${max === MAX_FILE_BYTES ? "files are" : "this body is"} at most ${formatBytes(max)}`);

/** A request body read as it streams, refused with 413 as soon as it passes `max` (the per-file cap; declared length or not). */
export async function readCapped(body: ReadableStream<Uint8Array> | null, declared: string | undefined, max = MAX_FILE_BYTES): Promise<Uint8Array> {
  if (Number(declared ?? 0) > max) throw tooLarge(max);
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge(max);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Unposted uploads one uploader may hold at once (a server mechanism: MUE_UPLOAD_PENDING_BYTES, MUE_UPLOAD_PENDING_FILES). */
export function pendingLimits(env: Record<string, string | undefined> = process.env): { bytes: number; files: number } {
  const n = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return { bytes: n(env["MUE_UPLOAD_PENDING_BYTES"], 100 * 1024 * 1024), files: n(env["MUE_UPLOAD_PENDING_FILES"], 50) };
}

/**
 * Where an upload may be posted, fixed when it is made: a thread the actor can read (for a reply)
 * or a channel it can read (for a new thread). Anything else is not found; neither or both is invalid.
 */
export async function uploadTarget(ctx: Ctx, actor: Actor, input: { thread?: string | null; channel?: string | null }): Promise<string> {
  if (!input.thread === !input.channel) throw invalid("missing_target", "an upload names the thread it is for, or the channel of a new thread", { missing: ["thread|channel"] });
  const snap = await active(ctx);
  if (input.thread) {
    channelOf(snap, actor, await getThread(ctx.sql, input.thread));
    return input.thread;
  }
  const chId = resolveChannelRef(snap, "", input.channel!);
  const ch = chId ? snap.channels.get(chId) : undefined;
  if (!ch || !can(snap, actor, "read", ch)) throw notFound("channel");
  return ch.id;
}

/** Whether bytes are text the scrubber can read: a text type, JSON, or UTF-8 without NULs. */
function textual(mime: string, bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json") || !text.includes("\u0000")) return text;
  } catch {
    // not UTF-8: binary, stored as it came
  }
  return null;
}

/**
 * Store an upload, bound to its target: the uploader's alone until a message there carries it.
 * A claim's upload goes through its secret scrubber first (the name always, the body when it is text).
 */
export async function upload(ctx: Ctx, actor: Actor, input: { name?: string | null; mime?: string | null; bytes: Uint8Array; target: string }): Promise<FileMeta> {
  const mime = cleanMime(input.mime);
  let name = cleanName(input.name);
  let bytes = input.bytes;
  if (actor.claimId) {
    const scrub = await scrubberForClaim(ctx, actor.claimId);
    name = cleanName(scrub(name));
    const text = textual(mime, bytes);
    if (text !== null) bytes = new TextEncoder().encode(scrub(text));
  }
  const size = bytes.byteLength;
  if (size === 0) throw invalid("empty_file", "the file is empty");
  if (size > MAX_FILE_BYTES) throw tooLarge();
  if (mime.startsWith("image/") && size > MAX_IMAGE_BYTES) throw new Problem(413, "too_large", `images are at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  const id = newId("fl");
  const limits = pendingLimits();
  const full = async (q: Ctx["sql"] | Tx): Promise<boolean> => {
    const [p] = await q<{ n: number; bytes: number }[]>`select count(*)::int n, coalesce(sum(size), 0)::bigint bytes from files where uploader_id = ${actor.memberId} and message_id is null`;
    return p!.n + 1 > limits.files || Number(p!.bytes) + size > limits.bytes;
  };
  const refused = () => new Problem(429, "too_many_uploads", `at most ${limits.files} files and ${formatBytes(limits.bytes)} may wait unposted: post or wait for them to expire`);
  // Already full: refused before anything is stored.
  if (await full(ctx.sql)) throw refused();
  // The bytes are stored outside any transaction: a slow store must not hold a connection, the
  // uploader's lock or an open transaction (which Postgres ends after 10 s idle).
  try {
    await ctx.files.put(id, bytes, mime);
    await tx(ctx.sql, async (t) => {
      // One uploader's uploads queue here, so two at once cannot both slip under the cap.
      await t`select pg_advisory_xact_lock(hashtext(${`files:${actor.memberId}`}))`;
      if (await full(t)) throw refused();
      await t`insert into files (id, uploader_id, target, name, mime, size, sha256) values (${id}, ${actor.memberId}, ${input.target}, ${name}, ${mime}, ${size}, ${sha256(bytes)})`;
    });
  } catch (e) {
    // Not stored in full, refused or not recorded: its bytes go too (a crash first leaves an orphaned blob, never a row without bytes).
    await ctx.files.delete(id).catch((err) => console.error(`file ${id} not removed`, err));
    throw e;
  }
  return { id, name, mime, size };
}

/** The file IDs a post or reply carries: a list of up to 20 strings (absent is none). */
export function fileIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) throw invalid("bad_files", "files is a list of file IDs");
  const ids = [...new Set(raw as string[])];
  if (ids.length > MAX_FILES_PER_MESSAGE) throw invalid("bad_files", `a message carries at most ${MAX_FILES_PER_MESSAGE} files`);
  return ids;
}

/**
 * Attach the actor's own unattached uploads made for `target` (the thread replied to, or the channel
 * of a new thread) to a message; any other ID refuses the whole post.
 */
export async function attach(t: Tx, actor: Actor, target: string, threadId: string, messageId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const rows = await t<{ id: string }[]>`
    update files set thread_id = ${threadId}, message_id = ${messageId}
    where id = any(${ids}) and uploader_id = ${actor.memberId} and target = ${target} and message_id is null returning id`;
  if (rows.length !== ids.length) {
    const got = new Set(rows.map((r) => r.id));
    throw invalid("bad_files", "some files are not your unposted uploads for this thread", { invalid: ids.filter((i) => !got.has(i)).map((i) => ({ path: "files", message: i })) });
  }
}

/** Files on these messages, by message, oldest first. */
export async function filesOf(q: Ctx["sql"] | Tx, messageIds: string[], uploaders?: string[]): Promise<Map<string, FileMeta[]>> {
  const out = new Map<string, FileMeta[]>();
  if (!messageIds.length) return out;
  // `uploaders`: only their files (a lead's wake takes files from trusted uploaders only, ADR 0009).
  const rows = await q<(FileMeta & { message_id: string })[]>`
    select id, name, mime, size, message_id from files where message_id = any(${messageIds})
      ${uploaders ? q`and uploader_id = any(${uploaders})` : q``} order by id`;
  for (const { message_id, ...f } of rows) out.set(message_id, [...(out.get(message_id) ?? []), f]);
  return out;
}

type FileRow = FileMeta & { uploader_id: string; thread_id: string | null };

/** A file the actor may read: its own unposted upload, or one on a thread it can read. Else not found. */
export async function readable(ctx: Ctx, actor: Actor, id: string): Promise<FileRow> {
  const [f] = await ctx.sql<FileRow[]>`select id, name, mime, size, uploader_id, thread_id from files where id = ${id}`;
  if (!f) throw notFound("file");
  if (!f.thread_id) {
    if (f.uploader_id !== actor.memberId) throw notFound("file");
    return f;
  }
  try {
    channelOf(await active(ctx), actor, await getThread(ctx.sql, f.thread_id));
  } catch (e) {
    if (e instanceof Problem) throw notFound("file");
    throw e;
  }
  return f;
}

/**
 * A file on the thread of the host's own live claim, for the wrapper to hand to the model: the same
 * guard as secrets (liveClaim). Any refusal is not found.
 */
export async function forClaim(ctx: Ctx, hostId: string, claimId: string, id: string): Promise<FileRow> {
  let threadId: string;
  // A lead's wake (ADR 0009, I11) has no thread claim and no work grant: its own guard, and trusted uploaders only.
  let uploaders: string[] | null = null;
  try {
    const [own] = await ctx.sql<{ kind: string }[]>`select kind from claims where id = ${claimId} and host_id = ${hostId}`;
    if (own?.kind === "lead") ({ thread_id: threadId, trusted: uploaders } = await liveLeadClaim(ctx, hostId, claimId));
    else threadId = (await liveClaim(ctx, hostId, claimId)).thread_id;
  } catch (e) {
    if (e instanceof Problem) throw notFound("file");
    throw e;
  }
  const [f] = await ctx.sql<FileRow[]>`select id, name, mime, size, uploader_id, thread_id from files where id = ${id} and thread_id = ${threadId}`;
  if (!f || (uploaders && !uploaders.includes(f.uploader_id))) throw notFound("file");
  return f;
}

/**
 * The response for a file's bytes. Only raster images keep their type and show inline; everything
 * else is an octet-stream download. Nothing may sniff, script or frame it.
 */
export async function respond(ctx: Ctx, f: FileMeta): Promise<Response> {
  const bytes = await ctx.files.get(f.id);
  if (!bytes) throw notFound("file");
  const inline = INLINE_TYPES.includes(f.mime);
  const ascii = f.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    headers: {
      "content-type": inline ? f.mime : "application/octet-stream",
      "content-length": String(bytes.byteLength),
      "content-disposition": `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "private, max-age=3600",
    },
  });
}

/** Drop uploads no message took within a day, rows first (a crash leaves an orphan blob, not a dangling row). */
export async function sweepFiles(ctx: Ctx, olderThan = "1 day"): Promise<number> {
  const gone = await ctx.sql<{ id: string }[]>`
    delete from files where message_id is null and created_at < now() - ${olderThan}::interval returning id`;
  for (const { id } of gone) await ctx.files.delete(id).catch((e) => console.error(`file sweep ${id}`, e));
  return gone.length;
}
