// HTTP/1.1 over byte streams (ADR 0022): a viewer's request, and the answer of a preview's app to it. Both come from
// someone Mue does not trust, so each length is capped before it is believed.

const HEAD_MAX = 64 * 1024;
/** Bun's `Headers` takes time in the square of its names: 200 are nothing, the 10,000 that fit in a head's bytes 0.4 s. */
const HEADERS_MAX = 200;
/** Interim (1xx) answers before the real one. */
const INTERIM_MAX = 10;
/** After this much without a wait for the network, every other request gets a turn. */
const TURN = 64 * 1024;

const latin1 = (s: string) => new Uint8Array(Buffer.from(s, "latin1"));

/** Bytes that come in pieces of any size, kept as one: many tiny pieces cost no more than their bytes. */
class Joined {
  length = 0;
  #buf = new Uint8Array(1024);
  add(b: Uint8Array): void {
    if (this.length + b.length > this.#buf.length) {
      const bigger = new Uint8Array(Math.max(2 * this.#buf.length, this.length + b.length));
      bigger.set(this.#buf.subarray(0, this.length));
      this.#buf = bigger;
    }
    this.#buf.set(b, this.length);
    this.length += b.length;
  }
  bytes(): Uint8Array {
    return this.#buf.subarray(0, this.length);
  }
}

/** Reads a byte stream by lines and by lengths. */
class Reader {
  #buf: Uint8Array = new Uint8Array(0);
  #run = 0;
  /** `what` it reads, for its errors. */
  constructor(private readonly next: () => Promise<Uint8Array | null>, readonly what: string) {}

  /** What came, at most `max` bytes of it; null at the end. */
  async some(max: number): Promise<Uint8Array | null> {
    while (!this.#buf.length) {
      if (this.#run >= TURN) {
        this.#run = 0;
        await new Promise((r) => setImmediate(r));
      }
      const b = await this.next();
      if (!b) return null;
      this.#run += b.length;
      this.#buf = b;
    }
    const out = this.#buf.subarray(0, max);
    this.#buf = this.#buf.subarray(out.length);
    return out;
  }

  /** All that is left, as it comes. */
  async *all(): AsyncGenerator<Uint8Array> {
    for (let b = await this.some(Infinity); b; b = await this.some(Infinity)) yield b;
  }

  /** A line without its end, of at most `max` bytes. */
  async line(max: number): Promise<string> {
    const all = new Joined();
    for (;;) {
      const b = await this.some(Infinity);
      if (!b) throw new Error(`${this.what} was cut short`);
      const at = b.indexOf(10);
      const part = at < 0 ? b : b.subarray(0, at);
      if (all.length + part.length > max + 1) throw new Error(`${this.what} has a line that is too long`);
      all.add(part);
      if (at < 0) continue;
      this.#buf = b.subarray(at + 1);
      const s = Buffer.from(all.bytes()).toString("latin1");
      return s.endsWith("\r") ? s.slice(0, -1) : s;
    }
  }
}

export interface Answer {
  status: number;
  headers: [string, string][];
  /** The body, decoded from its framing; null when the answer has none. */
  body: AsyncGenerator<Uint8Array> | null;
  /** What follows a 101. */
  rest: Reader;
}

export interface ViewerRequest {
  method: string;
  /** Path and query, as sent. */
  target: string;
  headers: [string, string][];
  /** The body, decoded from its framing; null when the request has none. */
  body: AsyncGenerator<Uint8Array> | null;
  /** What follows an upgrade. */
  rest: Reader;
}

/** A message's first bytes: its first line and its headers. */
export function head(first: string, headers: [string, string][]): Uint8Array {
  const lines = [first, ...headers.map(([k, v]) => `${k}: ${v}`)];
  if (lines.some((l) => /[\r\n\0]/.test(l))) throw new Error("a header holds a line break");
  return latin1(`${lines.join("\r\n")}\r\n\r\n`);
}

/** A chunk of a body whose length was not given. */
export const chunk = (b: Uint8Array) => new Uint8Array(Buffer.concat([latin1(`${b.length.toString(16)}\r\n`), b, latin1("\r\n")]));
export const LAST_CHUNK = latin1("0\r\n\r\n");

/** A body sent in chunks, to its last one. Each piece read gives one piece at most, however small the chunks in it are. */
async function* unchunked(r: Reader): AsyncGenerator<Uint8Array> {
  let left = 0; // of the chunk
  let line = ""; // the one being read, when `left` is 0
  let ended = false; // a chunk was: an empty line follows it
  for (;;) {
    const b = await r.some(Infinity);
    if (!b) throw new Error(`${r.what} was cut short`);
    const out = new Uint8Array(b.length);
    let n = 0;
    for (let at = 0; at < b.length;) {
      if (left) {
        const part = b.subarray(at, at + left);
        out.set(part, n);
        n += part.length;
        at += part.length;
        left -= part.length;
        ended = !left;
        continue;
      }
      const c = b[at++]!;
      if (c !== 10) {
        line += String.fromCharCode(c);
        if (line.length > (ended ? 1 : 1025)) throw new Error(`${r.what} has a bad chunk`);
        continue;
      }
      const l = line.endsWith("\r") ? line.slice(0, -1) : line;
      line = "";
      if (ended) {
        if (l) throw new Error(`${r.what} has a bad chunk`);
        ended = false;
        continue;
      }
      const size = /^\s*([0-9a-f]{1,12})\s*(?:;|$)/i.exec(l)?.[1];
      if (!size) throw new Error(`${r.what} has a bad chunk`);
      left = parseInt(size, 16);
      if (left) continue;
      if (n) yield out.subarray(0, n);
      return;
    }
    if (n) yield out.subarray(0, n);
  }
}

async function* body(r: Reader, headers: [string, string][]): AsyncGenerator<Uint8Array> {
  const all = (name: string) => headers.filter(([k]) => k === name).map(([, v]) => v.toLowerCase());
  if (all("transfer-encoding").join().split(",").at(-1)?.trim() === "chunked") return yield* unchunked(r);
  const lengths = new Set(all("content-length"));
  if (!lengths.size) return yield* r.all();
  for (let left = Number([...lengths][0]); left > 0;) {
    const b = await r.some(left);
    if (!b) throw new Error(`${r.what} was cut short`);
    left -= b.length;
    yield b;
  }
}

/** A message's first line and its headers, names in lower case. */
async function readHead(r: Reader): Promise<{ first: string; headers: [string, string][] }> {
  let room = HEAD_MAX;
  const line = async () => {
    const l = await r.line(room);
    room -= l.length + 1;
    if (room <= 0) throw new Error(`${r.what} has too many headers`);
    return l;
  };
  const first = await line();
  const headers: [string, string][] = [];
  for (let l = await line(); l; l = await line()) {
    if (headers.length === HEADERS_MAX) throw new Error(`${r.what} has too many headers`);
    const at = l.indexOf(":");
    const name = l.slice(0, Math.max(at, 0)).toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) || /[\r\0]/.test(l)) throw new Error(`${r.what} has a bad header`);
    headers.push([name, l.slice(at + 1).trim()]);
  }
  const lengths = new Set(headers.filter(([k]) => k === "content-length").map(([, v]) => v));
  if (lengths.size > 1 || [...lengths].some((n) => !/^\d{1,15}$/.test(n))) throw new Error(`${r.what} has a bad length`);
  return { first, headers };
}

/** Read an answer up to its body. */
export async function readAnswer(method: string, next: () => Promise<Uint8Array | null>): Promise<Answer> {
  const r = new Reader(next, "the app's answer");
  for (let interim = 0; ; interim++) {
    if (interim > INTERIM_MAX) throw new Error(`${r.what} does not come to an end`);
    const { first, headers } = await readHead(r);
    const status = Number(/^HTTP\/1\.[01] ([1-5]\d\d)(?: |$)/.exec(first)?.[1]);
    if (!status) throw new Error(`${r.what} is not HTTP/1.1`);
    if (status < 200 && status !== 101) continue; // an interim answer: the real one follows
    const none = method === "HEAD" || [101, 204, 205, 304].includes(status);
    return { status, headers, body: none ? null : body(r, headers), rest: r };
  }
}

/** Read a request up to its body. Whatever two readers could take for two different requests is refused. */
export async function readRequest(next: () => Promise<Uint8Array | null>): Promise<ViewerRequest> {
  const r = new Reader(next, "the request");
  const { first, headers } = await readHead(r);
  const [, method, target] = /^([A-Z]{1,20}) (\/[\x21-\x7e]*) HTTP\/1\.1$/.exec(first) ?? [];
  if (!method || !target) throw new Error(`${r.what} is not HTTP/1.1`);
  const count = (name: string) => headers.filter(([k]) => k === name).length;
  if (count("host") !== 1) throw new Error(`${r.what} does not name one host`);
  const coding = headers.filter(([k]) => k === "transfer-encoding").map(([, v]) => v.toLowerCase());
  if (coding.length && (coding.join() !== "chunked" || count("content-length"))) throw new Error(`${r.what} has a bad length`);
  return { method, target, headers, body: coding.length || count("content-length") ? body(r, headers) : null, rest: r };
}
