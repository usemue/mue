// A viewer's connection to the preview gateway (ADR 0022). A socket of the gateway's own, because a WebSocket
// is passed on as bytes and `Bun.serve` ends one itself, giving out whole messages. (`node:http` would do on Bun 1.4.4; the
// ADR says why it is not used.) Here little more is read than was asked for, and a write says when the viewer has room
// again. That needs Bun 1.4.4 (PREVIEW_BUN), and the gateway starts on no older one: `node:net` on Bun 1.3 goes on reading a
// paused socket for as long as its sender keeps up, into a buffer that nothing here sees.
import type { Socket } from "node:net";

export const VIEWER_WAITS = {
  /** How long a viewer that is still sending when its answer is over has to see that. */
  linger: 2_000,
  /** How long a viewer has to close its side once all is written and ours is closed. What the kernel still holds for it by then goes on to it. */
  close: 5_000,
};
/** How much is read from a viewer only to be thrown away. */
const WASTE_MAX = 256 * 1024;

export class Viewer {
  gone = false;
  /** Cut it off once it says nothing for this long while it is read; 0: never. */
  idle = 0;
  #in: Uint8Array[] = [];
  /** More of its request may come. */
  #sending = true;
  #taken = false;
  #ending = false;
  #closing = false;
  #dropping = false;
  /** What comes now is of no use to anyone, and how much of that came. */
  #useless = false;
  #wasted = 0;
  #wakeRead: (() => void) | null = null;
  #wakeWrite: (() => void) | null = null;

  constructor(private readonly socket: Socket, private readonly waits = VIEWER_WAITS) {
    socket.on("data", (b: Uint8Array) => {
      if (this.#useless && (this.#wasted += b.length) > WASTE_MAX) {
        // One that was to send no more is cut off. Any other is read no further, and closed once it had time to see its answer.
        if (this.#sending) socket.pause();
        else this.cut();
        return;
      }
      if (this.#dropping) return;
      socket.pause();
      this.#in.push(b);
      this.#wakeRead?.();
    });
    socket.on("drain", () => this.#wakeWrite?.());
    socket.on("error", () => {}); // "close" follows
    const over = () => {
      this.gone = true;
      this.#wakeRead?.();
      this.#wakeWrite?.();
    };
    // Bun holds "close" back while a write waits for a viewer that is not there to take it.
    socket.on("end", () => (over(), this.cut())).on("close", over);
  }

  /** Call `fn` once the connection is over. */
  onGone(fn: () => void): void {
    this.socket.on("close", fn);
  }

  /** The next bytes, null once the viewer left. */
  async read(): Promise<Uint8Array | null> {
    for (;;) {
      const b = this.#in.shift();
      if (b) return b;
      if (this.gone) return null;
      const late = this.idle ? setTimeout(() => this.cut(), this.idle) : undefined;
      await new Promise<void>((r) => {
        this.#wakeRead = r;
        this.socket.resume();
      });
      clearTimeout(late);
    }
  }

  /** Read ahead, one piece at most, to notice the viewer leaving before anything is asked of it. */
  watch(): void {
    if (!this.#in.length) this.socket.resume();
  }

  /** Read a request's body, once: each piece goes to `to`. Without one it was refused, and little of it is read. */
  async take(body: AsyncIterable<Uint8Array> | null, to?: (b: Uint8Array) => Promise<unknown>): Promise<void> {
    if (this.#taken) return;
    this.#taken = true;
    if (!to) this.#useless = true;
    try {
      for await (const b of body ?? []) await to?.(b);
    } finally {
      this.done();
    }
  }

  /** It has nothing more to say: read on only to notice it leaving, and throw away what comes. */
  done(): void {
    this.#sending = false;
    this.#drop();
    if (this.#ending) this.#close();
  }

  #drop(): void {
    this.#dropping = this.#useless = true;
    this.#in = [];
    this.socket.resume();
  }

  /** Send bytes; settles once there is room for more, or the viewer left (false). One at a time. */
  async write(b: Uint8Array): Promise<boolean> {
    if (this.gone) return false;
    if (!this.socket.write(b)) await new Promise<void>((r) => (this.#wakeWrite = r));
    return !this.gone;
  }

  /**
   * All is said: close, once it is sent. Bytes that come once the connection is gone, or that were never read, make it a
   * reset, which can overtake the answer. So one in the middle of an upload is given a little longer, and WASTE_MAX is read.
   */
  end(): void {
    this.#ending = this.#useless = true;
    if (!this.#sending) return this.#close();
    if (!this.#taken) this.#drop();
    const late = setTimeout(() => this.#close(), this.waits.linger);
    this.socket.on("close", () => clearTimeout(late));
  }

  /**
   * Say that nothing more comes, and let go of the connection soon after the last byte is out, whatever the viewer does: one
   * that never closes would hold it for good, and one that left is not noticed while nothing is read from it. Not before: what
   * still waits here for a slow viewer would be lost.
   */
  #close(): void {
    if (this.#closing) return;
    this.#closing = true;
    let late: ReturnType<typeof setTimeout> | undefined;
    this.socket.on("close", () => clearTimeout(late));
    this.socket.end(() => {
      late = setTimeout(() => this.cut(), this.waits.close);
    });
  }

  /** Close now, in the middle of whatever was being said. */
  cut(): void {
    this.socket.destroy();
  }
}
