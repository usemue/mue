// The preview tunnel's wire (ADR 0022): byte streams over one WebSocket between a wrapper and the server, the same code
// at both ends. The server opens a stream by a preview's ID; what a stream carries, and where it goes, the wire does not say.
// A frame is a type (1 byte), a stream's number (4 bytes) and a payload.

const OPEN = 1, DATA = 2, END = 3, RESET = 4, CREDIT = 5, PING = 6;

/** The most bytes of one DATA frame. */
const CHUNK = 64 * 1024;
/** How much of a stream may be sent and not yet read at the other end: a slow reader holds its own sender, no one else's. */
const WINDOW = 256 * 1024;
/** Frames smaller than this are joined as they come: the window counts bytes, and an object for each byte costs hundreds. */
const SMALL = 4 * 1024;
/** Sent to the socket and not yet on the network: above it, streams wait (Bun drops a server socket's frames past 1 MB). */
const SOCKET_HIGH = 512 * 1024;
/** Streams one tunnel carries at once. */
export const MAX_STREAMS = 256;
/** Both ends say they are there this often, and take the other for gone after three times as long. */
export const PING_MS = 20_000;

/** The WebSocket under a tunnel. */
export interface Wire {
  send(frame: Uint8Array): void;
  /** Bytes handed to it and not yet sent. */
  buffered(): number;
  close(reason: string): void;
}

/** One byte stream. Whichever end closes first ends it for both; the other still reads what was sent before. */
export class Stream {
  /** Bytes written here and not yet sent. */
  pending = 0;
  #credit = WINDOW;
  #in: Uint8Array[] = [];
  /** The last piece of `#in`, when small frames may still be added to it: its whole buffer. */
  #joining: Uint8Array | null = null;
  #unread = 0;
  #owed = 0;
  #over: "end" | "reset" | null = null;
  #why = "";
  /** The other end is told, or told us: nothing more is sent. */
  #closed = false;
  #wakeRead: (() => void) | null = null;
  #wakeWrite: (() => void) | null = null;
  #tail: Promise<unknown> = Promise.resolve();

  #left: (() => void)[] = [];

  constructor(private readonly id: number, private readonly wire: Wire, drop: () => void) {
    this.onClose(drop);
  }

  /** Call `fn` once it is over, whoever ended it. */
  onClose(fn: () => void): void {
    this.#left.push(fn);
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** It was broken off, at either end: nobody wants what is left of it. */
  get broken(): boolean {
    return this.#over === "reset";
  }

  /** The next bytes, null once the other end closed it and all was read. Throws when it broke. */
  async read(): Promise<Uint8Array | null> {
    for (;;) {
      if (this.#over === "reset") throw new Error(this.#why);
      const b = this.#in.shift();
      if (b) {
        if (!this.#in.length) this.#joining = null;
        this.#unread -= b.length;
        this.#owed += b.length;
        if (this.#owed >= WINDOW / 2 && !this.#closed) {
          const n = new Uint8Array(4);
          new DataView(n.buffer).setUint32(0, this.#owed);
          this.#owed = 0;
          this.wire.send(frame(CREDIT, this.id, n));
        }
        return b;
      }
      if (this.#over || this.#closed) return null;
      await new Promise<void>((r) => (this.#wakeRead = r));
    }
  }

  /** Send bytes, in the order asked; settles once they left, or the stream closed (false). Never rejects. */
  write(bytes: Uint8Array): Promise<boolean> {
    this.pending += bytes.length;
    const sent = this.#tail.then(() => this.#send(bytes)).finally(() => (this.pending -= bytes.length));
    this.#tail = sent;
    return sent;
  }

  async #send(bytes: Uint8Array): Promise<boolean> {
    for (let at = 0; at < bytes.length;) {
      while (!this.#closed && this.#credit === 0) await new Promise<void>((r) => (this.#wakeWrite = r));
      while (!this.#closed && this.wire.buffered() > SOCKET_HIGH) await new Promise((r) => setTimeout(r, 5));
      if (this.#closed) return false;
      const n = Math.min(bytes.length - at, CHUNK, this.#credit);
      this.#credit -= n;
      this.wire.send(frame(DATA, this.id, bytes.subarray(at, at + n)));
      at += n;
    }
    return !this.#closed;
  }

  /** Close it, once what was written is sent. */
  async end(): Promise<void> {
    await this.#tail;
    this.#leave(END, "");
  }

  /** Break it off now: what is unsent and unread is lost, and a read throws `why`, at both ends. */
  reset(why = "closed"): void {
    this.#leave(RESET, why);
  }

  #leave(type: number, why: string): void {
    if (this.#closed) return;
    this.wire.send(frame(type, this.id, new TextEncoder().encode(why.slice(0, 200))));
    this.over(type === RESET ? "reset" : null, why);
  }

  /** Bytes from the other end. */
  got(bytes: Uint8Array): void {
    this.#unread += bytes.length;
    if (this.#unread > WINDOW) throw new Error("sent past its window");
    if (bytes.length) this.#keep(bytes);
    this.#wake();
  }

  #keep(bytes: Uint8Array): void {
    const last = this.#in.at(-1);
    if (last && this.#joining && last.length + bytes.length <= SMALL) {
      this.#joining.set(bytes, last.length);
      this.#in[this.#in.length - 1] = this.#joining.subarray(0, last.length + bytes.length);
      return;
    }
    this.#joining = bytes.length < SMALL ? new Uint8Array(SMALL) : null;
    this.#joining?.set(bytes);
    this.#in.push(this.#joining?.subarray(0, bytes.length) ?? bytes);
  }

  granted(n: number): void {
    this.#credit = Math.min(this.#credit + n, WINDOW);
    this.#wake();
  }

  /** It is over: ended at this end (null) or by the other, or broken off by either. */
  over(how: "end" | "reset" | null, why: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#over = how;
    this.#why = why;
    for (const fn of this.#left) fn();
    this.#wake();
  }

  #wake(): void {
    this.#wakeRead?.();
    this.#wakeWrite?.();
    this.#wakeRead = this.#wakeWrite = null;
  }
}

function frame(type: number, id: number, payload?: Uint8Array): Uint8Array {
  const f = new Uint8Array(5 + (payload?.length ?? 0));
  f[0] = type;
  new DataView(f.buffer).setUint32(1, id);
  if (payload) f.set(payload, 5);
  return f;
}

/** One end of a tunnel. Only the end with `accept` (the wrapper) is asked for streams; it gets what each was opened for. */
export class Tunnel {
  readonly #streams = new Map<number, Stream>();
  #next = 1;
  #shut = false;
  #heard = Date.now();
  readonly #beat: ReturnType<typeof setInterval>;

  constructor(private readonly wire: Wire, private readonly accept?: (s: Stream, target: string) => void, ping = PING_MS) {
    this.#beat = setInterval(() => {
      if (Date.now() - this.#heard > 3 * ping) this.wire.close("the other end went quiet");
      else this.wire.send(frame(PING, 0));
    }, ping);
    this.#beat.unref?.();
  }

  /** Open a stream to `target`; null when it carries as many as it may. */
  open(target: string): Stream | null {
    if (this.#shut || this.#streams.size >= MAX_STREAMS) return null;
    const id = this.#next++;
    const s = this.#add(id);
    this.wire.send(frame(OPEN, id, new TextEncoder().encode(target)));
    return s;
  }

  #add(id: number): Stream {
    const s = new Stream(id, this.wire, () => void this.#streams.delete(id));
    this.#streams.set(id, s);
    return s;
  }

  /** A frame from the socket. What breaks the protocol closes the tunnel: neither end takes the other's word for its limits. */
  receive(data: unknown): void {
    if (this.#shut) return;
    this.#heard = Date.now();
    try {
      this.#take(data);
    } catch (e) {
      this.wire.close(e instanceof Error ? e.message : "bad frame");
      this.shut("the tunnel broke");
    }
  }

  #take(data: unknown): void {
    const f = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
    if (!f || f.length < 5 || f.length > 5 + CHUNK) throw new Error("bad frame");
    const view = new DataView(f.buffer, f.byteOffset, f.byteLength);
    const id = view.getUint32(1);
    const payload = f.subarray(5);
    if (f[0] === PING) return;
    if (f[0] === OPEN) {
      if (!this.accept || this.#streams.has(id) || this.#streams.size >= MAX_STREAMS) throw new Error("stream refused");
      this.accept(this.#add(id), new TextDecoder().decode(payload));
      return;
    }
    // One closed here a moment ago: the other end has not heard yet.
    const s = this.#streams.get(id);
    if (f[0] === DATA) s?.got(payload);
    else if (f[0] === END) s?.over("end", "");
    else if (f[0] === RESET) s?.over("reset", new TextDecoder().decode(payload) || "reset");
    else if (f[0] === CREDIT && payload.length === 4) s?.granted(view.getUint32(5));
    else throw new Error("bad frame");
  }

  /** The socket is gone, and with it every stream. */
  shut(why = "the tunnel closed"): void {
    this.#shut = true;
    clearInterval(this.#beat);
    for (const s of [...this.#streams.values()]) s.over("reset", why);
  }
}
