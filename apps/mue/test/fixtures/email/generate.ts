// Large inbound-mail fixtures, built at test time so the repo never carries
// multi-megabyte .eml files. Output is deterministic: same bytes on every call.

/** Mue's inbound size cap (25 MiB, the SES receiving limit). */
export const MAIL_SIZE_CAP_BYTES = 26_214_400;
/** Raw attachment size in largeAttachment(): 14.5 MiB, about 20 MB once base64-encoded. */
export const LARGE_ATTACHMENT_RAW_BYTES = 15_204_352;
/** Raw attachment size in overCap(): 20 MiB, about 28.7 MB once base64-encoded. */
export const OVER_CAP_RAW_BYTES = 20_971_520;
export const MANY_ATTACHMENTS_DEFAULT = 25;

type Attachment = { filename: string; contentType: string; content: Uint8Array };

const encoder = new TextEncoder();
const ALPHABET = encoder.encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const EQ = 61;
const CR = 13;
const LF = 10;

/** Deterministic pseudo-random bytes (xorshift32). */
function deterministicBytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** Base64 in 76-character lines, each ending in CRLF (57 input bytes per line). */
function base64Lines(src: Uint8Array): Uint8Array {
  const chars = Math.ceil(src.length / 3) * 4;
  const lines = Math.ceil(chars / 76);
  const out = new Uint8Array(chars + lines * 2);
  let o = 0;
  for (let i = 0; i < src.length; i += 57) {
    const end = Math.min(i + 57, src.length);
    let j = i;
    for (; j + 2 < end; j += 3) {
      const n = (src[j]! << 16) | (src[j + 1]! << 8) | src[j + 2]!;
      out[o++] = ALPHABET[n >>> 18]!;
      out[o++] = ALPHABET[(n >>> 12) & 63]!;
      out[o++] = ALPHABET[(n >>> 6) & 63]!;
      out[o++] = ALPHABET[n & 63]!;
    }
    if (end - j === 1) {
      const n = src[j]! << 16;
      out[o++] = ALPHABET[n >>> 18]!;
      out[o++] = ALPHABET[(n >>> 12) & 63]!;
      out[o++] = EQ;
      out[o++] = EQ;
    } else if (end - j === 2) {
      const n = (src[j]! << 16) | (src[j + 1]! << 8);
      out[o++] = ALPHABET[n >>> 18]!;
      out[o++] = ALPHABET[(n >>> 12) & 63]!;
      out[o++] = ALPHABET[(n >>> 6) & 63]!;
      out[o++] = EQ;
    }
    out[o++] = CR;
    out[o++] = LF;
  }
  return out;
}

function concat(parts: (string | Uint8Array)[]): Uint8Array {
  const chunks = parts.map((p) => (typeof p === "string" ? encoder.encode(p) : p));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function multipartMail(opts: {
  fixture: string;
  subject: string;
  messageId: string;
  date: string;
  sesDate: string;
  body: string;
  attachments: Attachment[];
}): Uint8Array {
  const boundary = `------------${opts.messageId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}`;
  const header = [
    "Return-Path: <bob@customer.example>",
    "Received: from mail.customer.example (mail.customer.example [198.51.100.23])",
    " by inbound-smtp.us-east-1.amazonaws.com with SMTP id k5l8m1n4o7p0q3r6s9t2u5v8w1x4y7z0a3b6c9d2",
    " for support@in.mue.example;",
    ` ${opts.sesDate}`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    `Message-ID: <${opts.messageId}>`,
    `Date: ${opts.date}`,
    "MIME-Version: 1.0",
    "User-Agent: Mozilla Thunderbird",
    "Content-Language: en-US",
    "To: support@in.mue.example",
    "From: Bob Customer <bob@customer.example>",
    `Subject: ${opts.subject}`,
    `X-Mue-Fixture: ${opts.fixture}`,
    "",
    "This is a multi-part message in MIME format.",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8; format=flowed",
    "Content-Transfer-Encoding: 7bit",
    "",
    opts.body.replace(/\r?\n/g, "\r\n"),
  ].join("\r\n");
  const parts: (string | Uint8Array)[] = [header];
  for (const a of opts.attachments) {
    parts.push(
      [
        `\r\n--${boundary}`,
        `Content-Type: ${a.contentType}; name="${a.filename}"`,
        `Content-Disposition: attachment; filename="${a.filename}"`,
        "Content-Transfer-Encoding: base64",
        "",
        "",
      ].join("\r\n"),
      base64Lines(a.content),
    );
  }
  parts.push(`\r\n--${boundary}--\r\n`);
  return concat(parts);
}

/** About 20 MB on the wire (14.5 MiB attachment), under MAIL_SIZE_CAP_BYTES: must be posted. */
export function largeAttachment(): Uint8Array {
  return multipartMail({
    fixture: "large mail (~20 MB, one 14.5 MiB attachment) that stays under the 25 MiB inbound cap",
    subject: "Site survey data",
    messageId: "f0e1d2c3-large-attachment-0001@customer.example",
    date: "Fri, 4 Dec 2026 12:30:00 -0500",
    sesDate: "Fri, 04 Dec 2026 17:30:04 +0000 (UTC)",
    body: "Hi,\n\nThe full site survey export is attached.\n\nBob\n",
    attachments: [
      {
        filename: "site-survey.bin",
        contentType: "application/octet-stream",
        content: deterministicBytes(LARGE_ATTACHMENT_RAW_BYTES, 0x5eed1),
      },
    ],
  });
}

/** Over MAIL_SIZE_CAP_BYTES (20 MiB attachment, ~28.7 MB on the wire): must be quarantined for size. */
export function overCap(): Uint8Array {
  return multipartMail({
    fixture: "mail over the 25 MiB inbound cap (one 20 MiB attachment, ~28.7 MB encoded)",
    subject: "Full backup export",
    messageId: "f0e1d2c3-over-cap-0001@customer.example",
    date: "Fri, 4 Dec 2026 12:45:00 -0500",
    sesDate: "Fri, 04 Dec 2026 17:45:06 +0000 (UTC)",
    body: "Hi,\n\nAttached is the full backup export you asked for.\n\nBob\n",
    attachments: [
      {
        filename: "backup-export.bin",
        contentType: "application/octet-stream",
        content: deterministicBytes(OVER_CAP_RAW_BYTES, 0x5eed2),
      },
    ],
  });
}

/** A mail with n small text attachments named note-01.txt .. note-NN.txt. */
export function manyAttachments(n = MANY_ATTACHMENTS_DEFAULT): Uint8Array {
  const width = String(n).length < 2 ? 2 : String(n).length;
  const attachments: Attachment[] = [];
  for (let i = 1; i <= n; i++) {
    const id = String(i).padStart(width, "0");
    attachments.push({
      filename: `note-${id}.txt`,
      contentType: "text/plain; charset=UTF-8",
      content: encoder.encode(`Note ${id} of ${n}\r\nSerial: WP-${10000 + i}\r\nStatus: returned\r\n`),
    });
  }
  return multipartMail({
    fixture: `mail with ${n} small text attachments (attachment-count limit)`,
    subject: "Return notes for every unit",
    messageId: `f0e1d2c3-many-attachments-${n}@customer.example`,
    date: "Fri, 4 Dec 2026 13:00:00 -0500",
    sesDate: "Fri, 04 Dec 2026 18:00:02 +0000 (UTC)",
    body: `Hi,\n\nOne note per returned unit, ${n} in total.\n\nBob\n`,
    attachments,
  });
}
