// The hub's configuration: one env file, mode 0600, never in the repository (README: "Set it up"). Each Mue
// server's token is in its own file, also 0600.
import { statSync } from "node:fs";

/** One Mue server the hub acts on as the member: their CLI session (device `voice`) is in `tokenFile`, mode 0600. */
export interface ServerConfig { name: string; url: string; tokenFile: string }

/**
 * The phone line: the voice agent on a Twilio number, and what only it uses. Optional: without it the hub
 * serves the walk API only, never rings, and refuses `/calls/*` and `/tools/*`.
 */
export interface PhoneLine {
  /** Shared secret the platform sends on every tool and call-start webhook, as `x-mue-voice-secret`. */
  toolSecret: string;
  /** HMAC secret of the platform's post-call webhooks. */
  webhookSecret: string;
  /** The Mue channel (path or ID), on the first server, where the relay posts an alert when it turns calls in off after wrong PINs. */
  alertChannel: string;
  agentId: string;
  phoneNumberId: string;
  /** The voice agent's Twilio number and the member's, both E.164. */
  twilioNumber: string;
  memberNumber: string;
  pin: string;
}

export interface Config {
  port: number;
  /** Where the relay keeps its state file (walk window, briefing cursor, call log) and its paired devices. */
  home: string;
  /** The hub's public HTTPS base URL, as the voice platform and the app call it (pairing puts it in the QR code). */
  publicUrl: string;
  /** The Mue servers, in the order given; the first one gets the PIN alert. */
  servers: ServerConfig[];
  /** ElevenLabs API key: speech-to-text for walk-mode clips, and the phone line's calls out. Null: neither. */
  elevenlabsApiKey: string | null;
  phone: PhoneLine | null;
  /** Calls out only between these local times, in this time zone. */
  callHours: { start: number; end: number; timeZone: string };
  batchMs: number;
  minGapMs: number;
  retryMs: number;
  retries: number;
  maxCallMs: number;
  maxWalkMs: number;
}

/** Every key of the phone line: set one and all are needed (`ELEVENLABS_AGENT_ID` comes later, from agent:sync). */
export const PHONE_KEYS = ["ELEVENLABS_PHONE_NUMBER_ID", "TWILIO_NUMBER", "MEMBER_NUMBER", "MUE_VOICE_PIN", "MUE_VOICE_TOOL_SECRET", "ELEVENLABS_WEBHOOK_SECRET", "MUE_VOICE_ALERT_CHANNEL"] as const;

const MIN = 60_000;

/** Parse KEY=VALUE lines; `#` starts a comment line; one pair of surrounding quotes is dropped. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) value = value.slice(1, -1);
    out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

/** "HH:MM" → minutes after midnight. */
function clock(text: string, key: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  const minutes = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  if (!m || Number(m[2]) > 59 || minutes > 24 * 60) throw new Error(`${key}: expected HH:MM-HH:MM, got "${text}"`);
  return minutes;
}

/** An IANA time zone the runtime knows, or an error naming the key. */
function timeZone(text: string | undefined, key: string): string {
  const zone = text?.trim() || "America/Toronto";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
  } catch {
    throw new Error(`${key}: unknown time zone "${zone}" (expected an IANA name like America/Toronto)`);
  }
  return zone;
}

/** Whether a URL's host is this machine: `localhost`, 127.0.0.0/8 or ::1, as the URL parser spells them. */
const loopback = (host: string) => host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);

/** `name url tokenfile, name url tokenfile`: names are short slugs, unique; URLs https, or http on this machine. */
export function parseServers(text: string | undefined): ServerConfig[] {
  const key = "MUE_VOICE_SERVERS";
  const out: ServerConfig[] = [];
  for (const entry of (text ?? "").split(",").map((e) => e.trim()).filter(Boolean)) {
    const [name = "", url = "", tokenFile = "", ...rest] = entry.split(/\s+/);
    if (!tokenFile || rest.length) throw new Error(`${key}: expected "name url tokenfile" entries separated by commas, got "${entry}"`);
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new Error(`${key}: "${name}" is not a server name (lower-case letters, digits and dashes)`);
    if (!/^https?:\/\/\S+$/.test(url) || !URL.canParse(url)) throw new Error(`${key}: "${url}" is not an http(s) URL`);
    // The session token goes with every request.
    if (url.startsWith("http:") && !loopback(new URL(url).hostname)) throw new Error(`${key}: "${url}" would send your Mue session unencrypted: use https:// (http:// is only for a server on this machine)`);
    if (out.some((s) => s.name === name)) throw new Error(`${key}: the name "${name}" is used twice`);
    out.push({ name, url: url.replace(/\/+$/, ""), tokenFile });
  }
  return out;
}

export function configFrom(env: Record<string, string | undefined>): Config {
  const missing: string[] = [];
  const need = (key: string) => {
    const v = env[key]?.trim();
    if (!v) missing.push(key);
    return v ?? "";
  };
  const num = (key: string, fallback: number) => {
    const v = env[key]?.trim();
    if (!v) return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${key}: expected a number, got "${v}"`);
    return n;
  };
  const whole = (key: string, fallback: number) => {
    const n = num(key, fallback);
    if (!Number.isInteger(n)) throw new Error(`${key}: expected a whole number, got "${n}"`);
    return n;
  };
  const e164 = (key: string) => {
    const v = need(key);
    if (v && !/^\+[1-9]\d{6,14}$/.test(v)) throw new Error(`${key}: expected an E.164 number like +15145550100`);
    return v;
  };
  const apiKey = env["ELEVENLABS_API_KEY"]?.trim() || null;
  // The phone line is all or nothing: one of its keys set means it is wanted, and then every key is needed.
  let phone: PhoneLine | null = null;
  if (PHONE_KEYS.some((k) => env[k]?.trim())) {
    const pin = need("MUE_VOICE_PIN");
    if (pin && !/^\d{6,8}$/.test(pin)) throw new Error("MUE_VOICE_PIN: expected 6 to 8 digits");
    if (!apiKey) missing.push("ELEVENLABS_API_KEY");
    phone = {
      toolSecret: need("MUE_VOICE_TOOL_SECRET"),
      webhookSecret: need("ELEVENLABS_WEBHOOK_SECRET"),
      alertChannel: need("MUE_VOICE_ALERT_CHANNEL"),
      agentId: env["ELEVENLABS_AGENT_ID"]?.trim() ?? "",
      phoneNumberId: need("ELEVENLABS_PHONE_NUMBER_ID"),
      twilioNumber: e164("TWILIO_NUMBER"),
      memberNumber: e164("MEMBER_NUMBER"),
      pin,
    };
  }
  const servers = parseServers(env["MUE_VOICE_SERVERS"]);
  if (!servers.length) missing.push("MUE_VOICE_SERVERS");
  const [start = "", end = ""] = (env["MUE_VOICE_CALL_HOURS"] ?? "09:00-21:00").split("-");
  const cfg: Config = {
    port: num("MUE_VOICE_PORT", 7431),
    home: env["MUE_VOICE_HOME"]?.trim() || `${env["HOME"] ?? "."}/.mue-voice`,
    publicUrl: need("MUE_VOICE_PUBLIC_URL").replace(/\/+$/, ""),
    servers,
    elevenlabsApiKey: apiKey,
    phone,
    callHours: { start: clock(start, "MUE_VOICE_CALL_HOURS"), end: clock(end, "MUE_VOICE_CALL_HOURS"), timeZone: timeZone(env["MUE_VOICE_TZ"], "MUE_VOICE_TZ") },
    batchMs: num("MUE_VOICE_BATCH_MINUTES", 10) * MIN,
    minGapMs: num("MUE_VOICE_MIN_GAP_MINUTES", 30) * MIN,
    retryMs: num("MUE_VOICE_RETRY_MINUTES", 15) * MIN,
    retries: whole("MUE_VOICE_RETRIES", 3),
    maxCallMs: num("MUE_VOICE_MAX_CALL_MINUTES", 30) * MIN,
    maxWalkMs: num("MUE_VOICE_MAX_WALK_HOURS", 12) * 60 * MIN,
  };
  if (missing.length) throw new Error(`missing in the env file: ${missing.join(", ")}${phone ? ` (the phone line needs all of ${PHONE_KEYS.join(", ")} and ELEVENLABS_API_KEY, or none)` : ""}`);
  if (phone && (phone.toolSecret.length < 32 || phone.webhookSecret.length < 16)) throw new Error("MUE_VOICE_TOOL_SECRET needs at least 32 characters, ELEVENLABS_WEBHOOK_SECRET at least 16");
  return cfg;
}

/** A file only its owner may read (it holds a Mue session or the keys). */
export function ownerOnly(path: string): void {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`${path} is mode ${mode.toString(8)}: chmod 600 it first`);
}

/** A server's Mue token, from its token file (written by `bun run login --server <name>`). */
export async function readToken(s: ServerConfig): Promise<string> {
  ownerOnly(s.tokenFile);
  const token = (await Bun.file(s.tokenFile).text()).trim();
  if (!token) throw new Error(`${s.tokenFile} is empty: run \`bun run login --server ${s.name} --ticket …\``);
  return token;
}

/** Read the env file, refusing one that anyone but its owner can read (it holds the Mue session and the keys). */
export async function loadConfig(path: string): Promise<Config> {
  ownerOnly(path);
  return configFrom(parseEnv(await Bun.file(path).text()));
}
