// The wrapper's end of the preview tunnel (ADR 0022): it dials the server, never the other way round, and only while it
// has a live preview. The server names a preview by ID; the bytes go to the port this wrapper gave that ID, on 127.0.0.1,
// and nowhere else.
import { Tunnel, type Stream } from "../domain/tunnel.ts";

/** `flush`: how long an app may take nothing of what a stream that ended still has for it. */
export const TUNNEL_TIMING = { retryMin: 500, retryMax: 30_000, flush: 60_000 };

/**
 * Carry a stream to 127.0.0.1:port and back, until either side closes. Bun's own socket, not `node:net`'s: only its
 * `terminate` also drops what the kernel still holds for an app that does not read, about 4 MB each.
 */
function pipe(s: Stream, port: number, flush: number): void {
  let over = false;
  let wake = () => {};
  const closed = () => {
    over = true;
    wake();
    void s.end();
  };
  const carry = async (sock: Bun.Socket): Promise<void> => {
    let late: ReturnType<typeof setTimeout> | undefined;
    const drop = () => (clearTimeout(late), sock.terminate(), closed());
    // Ended, what was sent before still goes to the app, as long as it takes it. Broken off, nothing does.
    const patience = () => {
      clearTimeout(late);
      if (s.closed && !over) late = setTimeout(drop, flush);
    };
    const left = () => (s.broken ? drop() : patience());
    s.onClose(left);
    if (s.closed) left();
    try {
      for (let b = await s.read(); b; b = await s.read()) {
        for (let at = 0; !over;) {
          at += Math.max(0, sock.write(b.subarray(at)));
          if (at >= b.length) break;
          await new Promise<void>((r) => (wake = r));
          patience();
        }
      }
      sock.end();
    } catch {
      drop();
    }
    clearTimeout(late);
  };
  Bun.connect({
    hostname: "127.0.0.1", port,
    socket: {
      data: (sock, d) => {
        sock.pause();
        // What was read already still comes although it is paused (all an app can send, before PREVIEW_BUN): it goes on once all of it was sent.
        void s.write(d).then(() => void (s.pending || over || sock.resume()));
      },
      drain: () => wake(),
      error: (_sock, e) => s.reset(e.message),
      close: closed,
    },
  }).then(carry).catch((e: unknown) => s.reset(e instanceof Error ? e.message : "it cannot be reached"));
}

/** `portOf`: the port of a preview of this wrapper that may be reached now, null for any other ID. */
export function tunnelTo(d: { server: string; token: () => string | undefined; portOf: (id: string) => number | null; log: (...a: unknown[]) => void; timing?: Partial<typeof TUNNEL_TIMING> }) {
  const timing = { ...TUNNEL_TIMING, ...d.timing };
  let wanted = false;
  let ws: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let wait = timing.retryMin;

  const dial = (): void => {
    const url = new URL("/v1/host/tunnel", d.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Bun's WebSocket takes headers: the session goes in one, as on every call, never in the address.
    const sock = new WebSocket(url, { headers: { authorization: `Bearer ${d.token()}` } } as unknown as string[]) as WebSocket & { terminate(): void };
    sock.binaryType = "arraybuffer";
    ws = sock;
    const tunnel = new Tunnel({
      send: (f) => void (sock.readyState === WebSocket.OPEN && sock.send(f as Uint8Array<ArrayBuffer>)),
      buffered: () => sock.bufferedAmount,
      // Not a close handshake: a server that went quiet would never answer one.
      close: (reason) => (sock.terminate(), down(reason)),
    }, (s, id) => {
      const port = d.portOf(id);
      if (port === null) s.reset("no such preview here");
      else pipe(s, port, timing.flush);
    });
    const down = (why: string) => {
      tunnel.shut();
      if (ws !== sock) return; // closed on purpose, or down already
      ws = null;
      // Said once per outage, not on every try.
      if (wait === timing.retryMin) d.log(`preview tunnel closed (${why}); connecting again`);
      retry = setTimeout(dial, wait * (0.5 + Math.random() / 2));
      wait = Math.min(wait * 2, timing.retryMax);
    };
    sock.onopen = () => void (wait = timing.retryMin);
    sock.onmessage = (e) => tunnel.receive(e.data);
    sock.onclose = (e) => down(e.reason || String(e.code));
  };

  return {
    /** Keep the tunnel open, or close it. */
    want: (on: boolean): void => {
      if (on === wanted) return;
      wanted = on;
      if (on) return void dial();
      clearTimeout(retry);
      const old = ws;
      ws = null;
      old?.close(1000, "no live preview");
    },
  };
}
