// Email (ADR 0019), the pure part: addresses, the reply token, the RFC 3834 loop guard, the SES verdict policy, and the
// one projection a mail is shown as (sanitised text in an untrusted fence). No I/O: the server feeds it parsed mail.
import { createHmac, timingSafeEqual } from "node:crypto";
import { DOMAIN_NAME } from "./config.ts";
import { formatBytes } from "./files.ts";
import { fenceUntrusted } from "./prompt.ts";

export type Verdict = "PASS" | "FAIL" | "GRAY" | "PROCESSING_FAILED" | "DISABLED";
export interface Verdicts { spam: Verdict; virus: Verdict; spf: Verdict; dkim: Verdict; dmarc: Verdict; dmarcPolicy: string | null }

/** A projection's text is clipped here, before it is fenced (§5.3). */
export const PROJECTION_MAX = 32 * 1024;
/** Attachments stored per mail; the rest are listed by name (§5.3). */
export const MAX_ATTACHMENTS = 20;
/** The HTML a projection reads at most: past it the rest is dropped before any parsing, so the work is bounded. */
const HTML_MAX = 256 * 1024;
/** Open elements the HTML scan tracks at most: past it the rest of the HTML is not read, and the text says so. */
const MAX_OPEN = 512;

// ---- addresses --------------------------------------------------------------------------------------------------

const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;

/**
 * An address Mue may write into a header: `local@domain`, at most 254 characters (RFC 5321), a dot-atom local part of at
 * most 64, a DNS domain. No display name, quotes, spaces, CR or LF can pass, so nothing can be injected around it.
 * Lower-cased (Mue compares addresses case-insensitively). Null when it is not one.
 */
export function normAddress(raw: string): string | null {
  const s = raw.trim();
  if (s.length > 254 || /[\s<>()",;:\\[\]\u0000-\u001f\u007f]/.test(s)) return null;
  const at = s.lastIndexOf("@");
  if (at < 1) return null;
  const local = s.slice(0, at), domain = s.slice(at + 1).toLowerCase();
  if (local.length > 64 || !LOCAL.test(local) || !DOMAIN_NAME.test(domain)) return null;
  return `${local.toLowerCase()}@${domain}`;
}

/** Addresses from a list (each item may hold several, comma separated): the valid ones, deduplicated, and the rest. */
export function addressList(raw: readonly string[] | string | undefined | null): { ok: string[]; bad: string[] } {
  const items = (typeof raw === "string" ? [raw] : raw ?? []).flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);
  const ok: string[] = [], bad: string[] = [];
  for (const it of items) {
    const a = normAddress(it);
    if (!a) bad.push(it);
    else if (!ok.includes(a)) ok.push(a);
  }
  return { ok, bad };
}

export const domainOf = (addr: string): string => addr.slice(addr.lastIndexOf("@") + 1).toLowerCase();

/** A recipient on the inbound domain, split into the channel's local part and a reply token (`support+<token>@…`). */
export function splitRecipient(rcpt: string, inbound: string): { local: string; token: string | null } | null {
  const a = normAddress(rcpt);
  if (!a || domainOf(a) !== inbound) return null;
  const local = a.slice(0, a.lastIndexOf("@"));
  const plus = local.indexOf("+");
  return plus < 0 ? { local, token: null } : { local: local.slice(0, plus), token: local.slice(plus + 1) || null };
}

// ---- the reply token (§5.6) -------------------------------------------------------------------------------------

const B32 = "0123456789abcdefghjkmnpqrstvwxyz";
function base32(bytes: Uint8Array): string {
  let out = "", bits = 0, v = 0;
  for (const b of bytes) {
    v = (v << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(v >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits ? out + B32[(v << (5 - bits)) & 31] : out;
}

const KEY_ID = "1";
const mac = (key: Uint8Array, threadId: string, address: string): Buffer =>
  createHmac("sha256", key).update(`mue-email-reply-v1\u0000${KEY_ID}\u0000${threadId}\u0000${address}`).digest().subarray(0, 8);

/**
 * The token mail sent before E6 dropped it carried in `Reply-To: <address>+<token>@<inbound>` (still accepted inbound, so
 * those conversations keep threading): the thread ID, the key ID and an HMAC-SHA256 tag
 * (8 bytes) bound to the thread **and** the channel address, so a token for one address never routes mail sent to another.
 */
export function replyToken(key: Uint8Array, threadId: string, address: string): string {
  return `${threadId}-${KEY_ID}${base32(mac(key, threadId, address))}`;
}

/** The thread a token names, when its tag verifies for this address (constant-time); else null. */
export function verifyToken(key: Uint8Array, token: string, address: string): string | null {
  const m = /^(th_[0-9a-z]{26})-([0-9])([0-9a-z]{13})$/.exec(token.toLowerCase());
  if (!m || m[2] !== KEY_ID) return null;
  const want = Buffer.from(base32(mac(key, m[1]!, address)));
  const got = Buffer.from(m[3]!);
  return got.length === want.length && timingSafeEqual(got, want) ? m[1]! : null;
}

// ---- the loop guard (RFC 3834, §5.11) and the verdict policy (§5.5, §5.12) --------------------------------------

export interface Header { key: string; value: string }
const first = (headers: readonly Header[], key: string): string | null => headers.find((h) => h.key.toLowerCase() === key)?.value ?? null;

/**
 * Why a mail is machine mail that must never start a thread, wake or notify, or null. `envelopeFrom` is the SMTP return
 * path SES saw (`<>` reads as empty).
 */
export function loopReason(headers: readonly Header[], envelopeFrom: string | null): string | null {
  const auto = first(headers, "auto-submitted")?.trim().toLowerCase();
  if (auto && !auto.startsWith("no")) return `auto-submitted: ${auto.split(";")[0]}`;
  const precedence = first(headers, "precedence")?.trim().toLowerCase();
  if (precedence && ["bulk", "junk", "list", "auto_reply"].includes(precedence)) return `precedence: ${precedence}`;
  if (first(headers, "list-id") !== null) return "list mail (List-Id)";
  if (first(headers, "list-unsubscribe") !== null) return "list mail (List-Unsubscribe)";
  if (first(headers, "x-autoreply") !== null || first(headers, "x-autorespond") !== null || first(headers, "x-auto-response-suppress")?.toLowerCase().includes("all")) return "auto-reply header";
  const type = first(headers, "content-type")?.toLowerCase() ?? "";
  if (type.startsWith("multipart/report")) return "delivery or feedback report";
  const rp = envelopeFrom ?? first(headers, "return-path");
  if (rp !== null && /^\s*<?\s*>?\s*$/.test(rp)) return "null return path";
  return null;
}

/**
 * Junk by SES's virus and spam verdicts alone, why or null: these need no read of the mail, so `ingest` quarantines it
 * before it takes one of the address's read slots (FR). Never a bounce: no backscatter.
 */
export function junkVerdict(v: Verdicts): string | null {
  if (v.virus !== "PASS") return v.virus === "FAIL" ? "virus" : `virus scan ${v.virus.toLowerCase()}`;
  return v.spam === "FAIL" ? "spam" : null;
}

/** What the authentication verdicts allow once the From is read: post it, or quarantine it with why. */
export function verdictPolicy(v: Verdicts, fromDomain: string | null, ownDomain: string): { quarantine: string } | null {
  const policy = (v.dmarcPolicy ?? "").toLowerCase();
  if (v.dmarc === "FAIL" && (policy === "reject" || policy === "quarantine")) return { quarantine: `DMARC fail (p=${policy})` };
  // Mail claiming to come from this installation's own domain must prove it.
  if (fromDomain && (fromDomain === ownDomain || fromDomain.endsWith(`.${ownDomain}`)) && v.dmarc !== "PASS") return { quarantine: "claims this installation's domain without DMARC pass" };
  return null;
}

/** Senders a channel takes mail from: `anyone`, or these domains (and their subdomains). */
export function senderAllowed(senders: "anyone" | readonly string[] | undefined, fromDomain: string | null): boolean {
  if (!senders || senders === "anyone") return true;
  return !!fromDomain && senders.some((d) => fromDomain === d || fromDomain.endsWith(`.${d}`));
}

// ---- the projection (§5.4) --------------------------------------------------------------------------------------

/**
 * Zero-width, bidi controls, soft hyphens, C0/C1 controls (tab and newline kept), interlinear annotation, musical
 * formatting, shorthand format controls, tag characters and the unassigned default-ignorables around them
 * (U+E0000–E00FF, U+E01F0–E0FFF; the ideographic variation selectors U+E0100–E01EF stay out): what can hide or reorder
 * text. By code point (`u`), so astral ones match whole (FI, FQ).
 * Only the three RGI subdivision flags (England, Scotland, Wales) match first and are kept (FP): any other tag run, other
 * subdivision flags included, could chain into hidden text, so it loses its tags and degrades to a bare U+1F3F4.
 */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /(\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f})|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e00ff}\u{e01f0}-\u{e0fff}]/gu;

/**
 * What plain text needs of `INVISIBLE` (Fable P2-14): the joiners (ZWNJ in Persian, ZWJ in emoji and Indic conjuncts),
 * variation selectors (most emoji) and the implicit bidi marks (LRM, RLM, ALM), none of which reorders text or moves a
 * terminal's cursor. (The ideographic variation selectors, U+E0100–E01EF, are not in `INVISIBLE` at all.)
 */
const PLAIN = /[\u200c-\u200f\u061c\ufe00-\ufe0f]/;

/** The line and paragraph separators: a line end in a body, refused in a one-line field. */
const SEPARATORS = /[\u2028\u2029]/g;

/**
 * Lone surrogates made U+FFFD first: Bun's `u`-mode regexes skip the code point after a lone high surrogate when it is
 * above U+FDFF (U+FEFF, U+FFF9, the variation selectors), so `INVISIBLE` would miss it.
 */
const wellFormed = (text: string) => text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");

/**
 * The first code point a draft refuses (FC, FI): a control (C0 but tab and newline, DEL, C1), a bidi embedding,
 * override or isolate, or a hidden one, tag characters outside an RGI subdivision flag included.
 */
export function hiddenChar(text: string): string | null {
  for (const [c, flag] of wellFormed(text).matchAll(INVISIBLE)) if (!flag && !PLAIN.test(c)) return c;
  return null;
}

/** Text with everything invisible or reordering removed and line ends (CRLF, CR, U+2028, U+2029) made `\n`. */
export function sanitize(text: string): string {
  return wellFormed(text).replace(/\r\n?/g, "\n").replace(SEPARATORS, "\n").replace(INVISIBLE, (_: string, flag?: string) => flag ?? "");
}

/** One line of at most `max` characters: a display name, a subject, a file name. */
export function oneLine(text: string, max = 200): string {
  const s = sanitize(text).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", bull: "•", zwj: "", zwnj: "", shy: "", lrm: "", rlm: "" };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});?/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const SKIP = new Set(["script", "style", "head", "title", "template", "noscript", "svg", "math", "object", "iframe", "select", "textarea", "button"]);
const IMPLIED = new Set(["p", "li", "dt", "dd", "tr", "td", "th", "option"]);
const BLOCK = new Set(["p", "div", "section", "article", "header", "footer", "blockquote", "table", "tr", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "center", "form", "hr"]);

/** Regexes by source, compiled once: the scan looks up the same few attributes and style properties on every tag. */
const compiled = new Map<string, RegExp>();
const re = (source: string, flags = ""): RegExp => {
  let r = compiled.get(source + flags);
  if (!r) compiled.set(source + flags, (r = new RegExp(source, flags)));
  return r;
};

const attr = (attrs: string, name: string): string | null => {
  const m = re(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "") : re(`(?:^|\\s)${name}(?:\\s|$)`, "i").test(attrs) ? "" : null;
};

/** Whether an element hides what it holds: `hidden`, `display:none`, `visibility:hidden`, zero size, zero opacity. */
function hides(attrs: string): boolean {
  if (!attrs.trim()) return false;
  if (attr(attrs, "hidden") !== null || attr(attrs, "aria-hidden") === "true") return true;
  const style = (attr(attrs, "style") ?? "").toLowerCase().replace(/\s+/g, "");
  const num = (prop: string): number | null => {
    const m = re(`(?:^|;)${prop}:(-?[\\d.]+)`).exec(style);
    return m ? Number(m[1]) : null;
  };
  const tiny = (prop: string, below: number) => {
    const n = num(prop);
    return n !== null && Number.isFinite(n) && n < below;
  };
  return /(^|;)display:none/.test(style) || /(^|;)visibility:hidden/.test(style) || tiny("font-size", 2) || tiny("opacity", 0.1)
    || ((tiny("max-height", 1) || tiny("height", 1) || tiny("width", 1)) && /overflow:hidden/.test(style)) || tiny("width", 1) && tiny("height", 1);
}

/** A link's shown form: its text, and where it really goes when that is not what the text shows. */
function linkText(text: string, href: string | null): string {
  const t = text.trim();
  if (!href || /^(mailto:|#|cid:)/i.test(href)) return t;
  const host = (u: string) => {
    try {
      return new URL(u.includes("://") ? u : `https://${u}`).host.toLowerCase();
    } catch {
      return null;
    }
  };
  if (!t) return `[link: ${href}]`;
  if (t === href || t === href.replace(/\/$/, "")) return t;
  const looksLikeUrl = /^(https?:\/\/)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(t);
  if (looksLikeUrl && host(t) !== host(href)) return `${t} [link goes to ${href}]`;
  return `${t} (${href})`;
}

/**
 * Mail HTML as plain text: what a reader sees, never what is hidden. Scripts, styles and hidden elements are dropped with
 * their content, images become nothing (a 1×1 tracking pixel included) or `[image: alt]`, a link whose text shows another
 * host says where it really goes. A small tag scanner, not a DOM: malformed HTML still ends. Each tag costs O(1) stack
 * work (a closing tag nothing opened is a counter lookup, and each element is closed once), at most `MAX_OPEN` elements
 * are open, and the input is cut at `HTML_MAX` first.
 */
export function htmlToText(html: string): string {
  const src = html.length > HTML_MAX ? html.slice(0, HTML_MAX) : html;
  const out: string[] = [];
  // Open elements: their name and whether they hide or skip their content; and how many of each name are open.
  const stack: { name: string; drop: boolean; href?: string | null; start?: number }[] = [];
  const open = new Map<string, number>();
  let dropping = 0;
  /** Close the innermost open `name` and everything opened inside it (the caller knows one is open). */
  const closeTo = (name: string) => {
    for (;;) {
      const s = stack.pop()!;
      open.set(s.name, open.get(s.name)! - 1);
      if (s.drop) dropping--;
      // A link is never nested (an `a` closes the open one, as browsers do), so its text is joined once.
      if (s.name === "a" && !s.drop && s.start !== undefined && !dropping) out.splice(s.start, out.length - s.start, linkText(out.slice(s.start).join(""), s.href ?? null));
      if (s.name === name) return;
    }
  };
  // A plain scan, every step moving forward: a tag ends at the next `>` (a `>` inside a quoted attribute ends it early,
  // which shows more text, never less), a comment at `-->`, and text runs to the next `<`.
  const text = (s: string) => {
    if (!dropping && s) out.push(decodeEntities(s).replace(/\s+/g, " "));
  };
  for (let i = 0; i < src.length;) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      text(src.slice(i));
      break;
    }
    text(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    const gt = src.indexOf(">", lt + 1);
    const tag = /^<(\/?)([a-zA-Z][\w:-]*)/.exec(src.slice(lt, lt + 64));
    if (gt < 0 || (!tag && !/^<[!?]/.test(src.slice(lt, lt + 2)))) {
      // Not a tag: a lone `<` is text (and with no `>` left, every later `<` is too).
      if (gt < 0) {
        text(src.slice(lt));
        break;
      }
      text("<");
      i = lt + 1;
      continue;
    }
    i = gt + 1;
    if (!tag) continue; // a doctype, CDATA or processing instruction
    const name = tag[2]!.toLowerCase();
    const closing = tag[1] === "/";
    const raw = src.slice(lt + tag[0].length, gt);
    const selfClosing = /\/\s*$/.test(raw);
    const attrs = raw.replace(/\/\s*$/, "");
    if (closing) {
      if (!open.get(name)) continue;
      closeTo(name);
      if (!dropping && (BLOCK.has(name) || name === "li" || name === "td" || name === "th")) out.push(name === "td" || name === "th" ? " " : "\n");
      continue;
    }
    if (VOID.has(name) || selfClosing) {
      if (dropping) continue;
      if (name === "br") out.push("\n");
      else if (name === "hr") out.push("\n---\n");
      else if (name === "img" && !hides(attrs)) {
        const w = Number(attr(attrs, "width") ?? "9"), h = Number(attr(attrs, "height") ?? "9");
        const alt = oneLine(attr(attrs, "alt") ?? "", 100);
        if (w > 1 && h > 1 && alt) out.push(`[image: ${alt}]`);
      }
      continue;
    }
    // HTML's implied end tags: a `p`, `li`, cell or row closes the same one just before it, and an `a` closes the open one.
    if (name === "a" ? open.get("a") : IMPLIED.has(name) && stack.at(-1)?.name === name) closeTo(name);
    if (stack.length >= MAX_OPEN) {
      // Nested deeper than any real mail: stop reading here, and say so (what follows is not shown, never half shown).
      out.push(`\n[the rest of this mail's HTML is nested too deeply to show; the full mail is the .eml file]`);
      break;
    }
    const drop = SKIP.has(name) || hides(attrs);
    if (drop) dropping++;
    if (!dropping && (BLOCK.has(name) || name === "li")) out.push(name === "li" ? "\n- " : "\n");
    stack.push({ name, drop, ...(name === "a" ? { href: attr(attrs, "href"), start: out.length } : {}) });
    open.set(name, (open.get(name) ?? 0) + 1);
  }
  return out.join("").replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Quoted history folded: `>` lines and an "On … wrote:" line before them become one marker with a count. */
export function foldQuotes(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let folded = 0;
  const flush = () => {
    if (folded) out.push(`[${folded} quoted line${folded === 1 ? "" : "s"} folded]`);
    folded = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const wrote = /^\s*(On .{4,200} wrote:|Le .{4,200} a écrit\s?:|-----\s*Original Message\s*-----|From: .{1,200}Sent: .*)$/i.test(l) && /^\s*>/.test(lines[i + 1] ?? lines[i + 2] ?? "");
    if (/^\s*>/.test(l) || wrote) folded++;
    else if (folded && !l.trim() && /^\s*>/.test(lines[i + 1] ?? "")) folded++;
    else {
      flush();
      out.push(l);
    }
  }
  flush();
  return out.join("\n");
}

const words = (s: string): Set<string> => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
/** Whether two renderings of one mail say the same thing (word overlap); alternative parts that disagree both show. */
function agree(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return x.size === y.size;
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / (x.size + y.size - common) >= 0.6;
}

export interface ProjectionInput {
  from: { name: string; address: string };
  to: string[];
  cc: string[];
  subject: string;
  date: string | null;
  text: string | null;
  html: string | null;
  attachments: { name: string; size: number }[];
  /** Attachments not stored (over the count), by name. */
  dropped: string[];
  notParticipant?: boolean;
}

/** Bytes of text at most `max`, cut on a character and said. */
function clipBytes(s: string, max: number): string {
  if (Buffer.byteLength(s) <= max) return s;
  let cut = s.slice(0, max);
  while (Buffer.byteLength(cut) > max - 64) cut = cut.slice(0, Math.floor(cut.length * 0.95));
  return `${cut}\n[clipped: the full mail is the .eml file on this message]`;
}

/**
 * The one shown form of an inbound mail, for people and agents alike: a header block and the body as sanitised text with
 * quoted history folded, clipped to 32 KB, then fenced as untrusted (`fenceUntrusted`, whose fence outlasts any
 * backtick run inside). The raw `.eml` stays a file, served as a download only.
 */
export function projection(p: ProjectionInput): string {
  const name = oneLine(p.from.name, 100);
  const head = [
    `From: ${name ? `${name} <${p.from.address}>` : p.from.address}`,
    `To: ${p.to.map((x) => oneLine(x, 254)).join(", ") || "(none)"}`,
    ...(p.cc.length ? [`Cc: ${p.cc.map((x) => oneLine(x, 254)).join(", ")}`] : []),
    `Subject: ${oneLine(p.subject, 300) || "(no subject)"}`,
    ...(p.date ? [`Date: ${oneLine(p.date, 100)}`] : []),
    ...(p.attachments.length ? [`Attachments: ${p.attachments.map((a) => `${oneLine(a.name, 120)} (${formatBytes(a.size)})`).join(", ")}`] : []),
    ...(p.dropped.length ? [`Not stored (over ${MAX_ATTACHMENTS} attachments): ${p.dropped.map((n) => oneLine(n, 120)).join(", ")}`] : []),
    ...(p.notParticipant ? ["Note: the sender is not on this thread (they replied with a valid reply address)"] : []),
  ].join("\n");
  const plain = p.text ? foldQuotes(sanitize(p.text)).trim() : "";
  const fromHtml = p.html ? foldQuotes(sanitize(htmlToText(p.html))).trim() : "";
  let body = plain || fromHtml || "(no text)";
  if (plain && fromHtml && !agree(plain, fromHtml)) body = `${plain}\n\n[the HTML part of this mail says something else:]\n${fromHtml}`;
  return fenceUntrusted(clipBytes(`${head}\n\n${body}`, PROJECTION_MAX));
}

/**
 * The mail's text from a stored projection, or from the start of one (a list row reads a prefix): without the untrusted
 * fence or the header block (From, To, Subject, …), for one-line previews. Empty when the prefix ends in the headers.
 */
export function projectionBody(stored: string): string {
  const open = /^(`{3,})untrusted\n/.exec(stored);
  if (!open) return stored;
  const inner = stored.slice(open[0].length);
  const cut = inner.indexOf("\n\n");
  if (cut < 0) return "";
  const rest = inner.slice(cut + 2);
  return rest.endsWith(`\n${open[1]}`) ? rest.slice(0, -open[1]!.length - 1) : rest;
}

/**
 * A one-line preview of a stored projection (or its start): its text, cut to `max` characters by code point (never half a
 * surrogate pair); the mail's subject (as stored on its email_messages row) when the prefix ends in the header block;
 * `(no text)` when it has neither.
 */
export function projectionPreview(stored: string, max: number, subject?: string | null): string {
  const body = projectionBody(stored).trim() || subject?.trim() || "(no text)";
  return Array.from(body).slice(0, max).join("");
}

/** A thread title from a subject: one line, `Re:`/`Fwd:` prefixes off. */
export function titleOf(subject: string, from: string): string {
  const s = oneLine(subject, 200).replace(/^((re|fwd?|tr|aw|sv)\s*:\s*)+/i, "").trim();
  return s || `Email from ${from}`;
}

/**
 * Message-IDs from a `Message-ID`, `In-Reply-To` or `References` value, without angle brackets, last first (the nearest
 * parent). Kept as received (replies quote them byte for byte; Mue matches them case-insensitively), with control
 * characters removed (a NUL is not storable text).
 */
export function messageIds(value: string | null | undefined): string[] {
  // eslint-disable-next-line no-control-regex
  return [...(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").matchAll(/<([^<>\s]{1,250})>/g)].map((m) => m[1]!).reverse().slice(0, 50);
}

// ---- follow-ups (P2a) -----------------------------------------------------------------------------------------------

/** How far ahead a follow-up may be set. */
export const FOLLOW_UP_MAX_MS = 366 * 86_400_000;

/**
 * A follow-up as a draft carries it, checked: `<n>h`, `<n>d` or `<n>w` after sending (the web's 1 day, 3 days, 1 week),
 * or a moment (ISO 8601; a bare date is 09:00 UTC that day: the web and the CLI send the sender's own 09:00), either
 * one in the future and within FOLLOW_UP_MAX_MS of now. Null for none (`none`, empty). Throws a sentence a 422 can carry.
 */
export function followUpSpec(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new Error("follow_up is 1d, 3d, 1w (any <n>h, <n>d, <n>w) or a date");
  const s = raw.trim();
  if (!s || s === "none") return null;
  if (!/^\d{1,4}[hdw]$/.test(s) && Number.isNaN(Date.parse(dateOnly(s)))) throw new Error(`follow_up ${JSON.stringify(s.slice(0, 40))} is not 1d, 3d, 1w or a date`);
  followUpAt(s, new Date());
  return s;
}

const dateOnly = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T09:00:00Z` : s);

/** When a follow-up set at `from` is due: in the future and within FOLLOW_UP_MAX_MS, or it throws. */
export function followUpAt(spec: string, from: Date): Date {
  const rel = /^(\d{1,4})([hdw])$/.exec(spec);
  const at = rel ? new Date(from.getTime() + Number(rel[1]) * { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[rel[2] as "h" | "d" | "w"]) : new Date(dateOnly(spec));
  if (Number.isNaN(at.getTime())) throw new Error(`follow_up ${JSON.stringify(spec.slice(0, 40))} is not a date`);
  if (at.getTime() <= from.getTime()) throw new Error("a follow-up is due after the mail is sent");
  if (at.getTime() - from.getTime() > FOLLOW_UP_MAX_MS) throw new Error("a follow-up is due within a year");
  return at;
}
