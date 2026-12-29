// The preview tunnel's wire (ADR 0022): byte streams in order, held back by a slow reader without holding up the others,
// ended from either side, and a peer that breaks the protocol cut off. And the gateway's HTTP and WebSocket client, which
// reads what any app answers.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { MAX_STREAMS, Tunnel, type Stream, type Wire } from "../src/domain/tunnel.ts";
import { tunnelTo } from "../src/host/tunnel.ts";
import { head, readAnswer, readRequest } from "../src/server/preview-wire.ts";

/** This machine's connections to a local port, seen from the end that opened them: what the kernel still holds for each. */
const held = (port: number) => readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1).map((l) => l.trim().split(/\s+/))
  .filter((f) => f[2]?.endsWith(`:${port.toString(16).toUpperCase().padStart(4, "0")}`) && f[3] !== "06") // 06: closed, and only remembered
  .map((f) => ({ queued: parseInt(f[4]!.split(":")[0]!, 16) }));
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const tunnels: Tunnel[] = [];
afterEach(() => tunnels.splice(0).forEach((t) => t.shut()));

/** Two ends joined in memory. `sent`: DATA bytes the first end put on the wire. */
function pair(accept: (s: Stream, target: string) => void, ping?: number) {
  const closed: string[] = [];
  const count = { data: 0 };
  let server!: Tunnel;
  let host!: Tunnel;
  const wire = (to: () => Tunnel): Wire => ({
    send: (f) => {
      if (f[0] === 2) count.data += f.length - 5;
      const copy = f.slice();
      queueMicrotask(() => to().receive(copy));
    },
    buffered: () => 0, close: (why) => void closed.push(why),
  });
  server = new Tunnel(wire(() => host), undefined, ping);
  host = new Tunnel(wire(() => server), accept, ping);
  tunnels.push(server, host);
  return { server, host, closed, count };
}
const all = async (s: Stream) => {
  const parts: Uint8Array[] = [];
  for (let b = await s.read(); b; b = await s.read()) parts.push(b);
  return new Uint8Array(Buffer.concat(parts));
};

describe("streams", () => {
  test("carry bytes both ways, in order, past their window", async () => {
    const big = crypto.getRandomValues(new Uint8Array(60_000));
    const { server } = pair((s, target) => void (async () => {
      expect(target).toBe("pv_a");
      let n = 0;
      while (n < 20 * big.length) n += (await s.read())!.length;
      for (let i = 0; i < 20; i++) void s.write(big);
      await s.end();
    })());
    const s = server.open("pv_a")!;
    for (let i = 0; i < 20; i++) void s.write(big);
    const got = await all(s);
    expect(got.length).toBe(20 * big.length);
    expect(Buffer.from(got.subarray(19 * big.length)).equals(Buffer.from(big))).toBe(true);
    expect(s.closed).toBe(true);
    expect(await s.write(big)).toBe(false);
  });

  test("one nobody reads stops its own sender at the window, and no other stream", async () => {
    const { server, count } = pair((s, target) => void (target === "echo" ? s.read().then((b) => s.write(b!)).then(() => s.end()) : null));
    const stuck = server.open("stuck")!;
    void stuck.write(new Uint8Array(5_000_000));
    await Bun.sleep(20);
    expect(count.data).toBe(256 * 1024);
    expect(stuck.pending).toBe(5_000_000);
    const echo = server.open("echo")!;
    void echo.write(bytes("hello"));
    expect(text(await all(echo))).toBe("hello");
    stuck.reset();
    await Bun.sleep(1);
    expect(stuck.pending).toBe(0);
  });

  test("a reset loses what is unread and says why; a lost tunnel resets them all", async () => {
    const { server, host } = pair((s, target) => void (target === "no" ? s.reset("no such preview here") : null));
    await expect(server.open("no")!.read()).rejects.toThrow("no such preview here");
    const mine = server.open("mine")!;
    mine.reset("the app stopped reading");
    await expect(mine.read()).rejects.toThrow("the app stopped reading");
    const waiting = server.open("wait")!;
    const read = waiting.read();
    server.shut();
    await expect(read).rejects.toThrow("the tunnel closed");
    expect(server.open("late")).toBeNull();
    host.shut();
  });

  test("as many as the limit, and one more once one ends", () => {
    const { server } = pair(() => {});
    const open = Array.from({ length: MAX_STREAMS }, () => server.open("x")!);
    expect(server.open("x")).toBeNull();
    open[0]!.reset();
    expect(server.open("x")).not.toBeNull();
  });
});

describe("a peer that breaks the protocol, or is gone, is cut off", () => {
  const end = (accept?: () => void) => {
    const closed: string[] = [];
    const t = new Tunnel({ send: () => {}, buffered: () => 0, close: (why) => void closed.push(why) }, accept);
    tunnels.push(t);
    return { t, closed };
  };
  test("frames that are not frames, and streams the server never asked for", () => {
    for (const bad of ["text", new Uint8Array(3), new Uint8Array(70_000), new Uint8Array([9, 0, 0, 0, 1]), new Uint8Array([1, 0, 0, 0, 1, 65]), new Uint8Array([5, 0, 0, 0, 1])]) {
      const { t, closed } = end();
      t.receive(bad);
      expect(closed).toHaveLength(1);
    }
  });
  test("more bytes than its window, more streams than the limit", () => {
    const { t, closed } = end();
    t.open("x");
    const f = new Uint8Array(5 + 64 * 1024);
    f.set([2, 0, 0, 0, 1]);
    for (let i = 0; i < 4; i++) t.receive(f);
    expect(closed).toEqual([]);
    t.receive(f);
    expect(closed).toEqual(["sent past its window"]);
    const host = end(() => {});
    for (let i = 1; i <= MAX_STREAMS + 1; i++) host.t.receive(new Uint8Array([1, 0, 0, i >> 8, i & 255, 65]));
    expect(host.closed).toEqual(["stream refused"]);
  });
  test("a window full of tiny frames costs its bytes, not an object each, and empty ones nothing", async () => {
    const { t, closed } = end();
    const s = t.open("x")!;
    for (let i = 0; i < 256 * 1024; i++) {
      t.receive(new Uint8Array([2, 0, 0, 0, 1, i % 251]));
      t.receive(new Uint8Array([2, 0, 0, 0, 1]));
    }
    t.receive(new Uint8Array([3, 0, 0, 0, 1]));
    expect(closed).toEqual([]);
    let [pieces, n, wrong] = [0, 0, 0];
    for (let b = await s.read(); b; b = await s.read()) {
      pieces++;
      for (const x of b) if (x !== n++ % 251) wrong++;
    }
    expect([pieces, n, wrong]).toEqual([64, 256 * 1024, 0]);
    // What was read already is not written over by what comes after it.
    const u = t.open("y")!;
    const frame = (...b: number[]) => t.receive(new Uint8Array([2, 0, 0, 0, 2, ...b]));
    frame(1);
    const first = await u.read();
    frame(2);
    frame(...Array<number>(5_000).fill(3));
    frame(4);
    expect([[...first!], [...(await u.read())!], (await u.read())!.length, [...(await u.read())!]]).toEqual([[1], [2], 5_000, [4]]);
  });
  test("one that says nothing for three pings", async () => {
    const closed: string[] = [];
    tunnels.push(new Tunnel({ send: () => {}, buffered: () => 0, close: (why) => void closed.push(why) }, undefined, 10));
    await Bun.sleep(120);
    expect(closed[0]).toBe("the other end went quiet");
    // Two that ping stay up, also when this process stands still for a moment.
    const both = pair(() => {}, 100);
    await Bun.sleep(250);
    Bun.sleepSync(100);
    await Bun.sleep(250);
    expect(both.closed).toEqual([]);
  });
});

describe("the wrapper's end", () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => cleanup.splice(0).forEach((f) => f()));
  /** A wrapper on a real socket, and an app that reads only when told. `ends`: say a stream ended, whatever it still sends. */
  const wrapper = async () => {
    const app = { calls: [] as Socket[], got: 0, reads: false, hash: new Bun.CryptoHasher("sha256") };
    const listener = createServer((c) => {
      app.calls.push(c);
      c.on("error", () => {}).on("data", (b: Buffer) => {
        if (!app.reads) c.pause();
        app.got += b.length;
        app.hash.update(b);
      });
    });
    await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
    const port = (listener.address() as { port: number }).port;
    let end: Tunnel | undefined;
    let ws: Bun.ServerWebSocket<unknown>;
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1", fetch: (req, srv) => void srv.upgrade(req) as never,
      websocket: {
        open: (w) => void ((ws = w), (end = new Tunnel({ send: (f) => void w.send(f), buffered: () => w.getBufferedAmount(), close: () => w.close() }))),
        message: (_w, m) => end!.receive(m),
        close: () => end!.shut(),
      },
    });
    const t = tunnelTo({ server: `http://127.0.0.1:${server.port}`, token: () => "x", portOf: () => port, log: () => {}, timing: { flush: 700 } });
    t.want(true);
    cleanup.push(() => (t.want(false), app.calls.forEach((c) => c.destroy()), listener.close(), void server.stop(true)));
    await until(() => !!end, "the tunnel");
    /** An upload the app takes nothing of, once no more of it fits anywhere. */
    const stuck = async () => {
      const s = end!.open("x")!;
      void s.write(new Uint8Array(40_000_000));
      const queued = () => Math.max(0, ...held(port).map((h) => h.queued));
      for (let was = 0; was < 1_000_000 || was !== queued(); await Bun.sleep(300)) was = queued(); // full once it grows no more
      return s;
    };
    return { app, port, t, listener, open: () => end!.open("x")!, stuck, ends: (id: number) => ws.send(new Uint8Array([3, 0, 0, 0, id])) };
  };
  const until = async (check: () => boolean, what: string, ms = 5_000) => {
    for (const end = Date.now() + ms; !check(); await Bun.sleep(10)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  };

  test.skipIf(process.platform !== "linux")("a stream broken off, or its tunnel lost, leaves no socket to the app and nothing queued for it", async () => {
    const w = await wrapper();
    const s = await w.stuck();
    s.reset("given up");
    await until(() => !held(w.port).length, "the socket to go");
    await w.stuck();
    w.t.want(false);
    await until(() => !held(w.port).length, "the socket to go with its tunnel");
  }, 20_000);

  test.skipIf(process.platform !== "linux")("one that ended still gives the app what was sent, unless the app takes nothing of it", async () => {
    const w = await wrapper();
    const s = w.open();
    void s.write(new Uint8Array(3_000_000));
    await s.end();
    await Bun.sleep(200);
    w.app.reads = true;
    w.app.calls[0]!.resume();
    await until(() => w.app.got === 3_000_000, "all of it");
    w.app.reads = false;
    await w.stuck();
    w.ends(2);
    await Bun.sleep(200);
    expect(held(w.port)).toHaveLength(1);
    await until(() => !held(w.port).length, "the app to be given up");
  }, 20_000);

  test("an upload many times what fits on the way arrives whole at an app that reads late", async () => {
    const w = await wrapper();
    const big = new Uint8Array(20_000_000);
    for (let at = 0; at < big.length; at += 65_536) crypto.getRandomValues(big.subarray(at, at + 65_536));
    const s = w.open();
    const sent = s.write(big);
    await until(() => w.app.got > 0, "the upload to begin");
    await Bun.sleep(500);
    expect(s.pending).toBeGreaterThan(0); // the app fell behind
    w.app.reads = true;
    w.app.calls[0]!.resume();
    expect(await sent).toBe(true);
    await s.end();
    await until(() => w.app.got >= big.length, "all of it", 15_000);
    expect([w.app.got, w.app.hash.digest("hex")]).toEqual([big.length, new Bun.CryptoHasher("sha256").update(big).digest("hex")]);
  }, 30_000);

  test("one whose app is not there says so", async () => {
    const w = await wrapper();
    await new Promise((r) => w.listener.close(r));
    await expect(w.open().read()).rejects.toThrow("connect");
  });
});

/** Read an answer that arrives `size` bytes at a time. */
const from = (raw: string | Uint8Array, size = 3) => {
  const b = typeof raw === "string" ? new Uint8Array(Buffer.from(raw, "latin1")) : raw;
  let at = 0;
  return async () => (at >= b.length ? null : b.subarray(at, (at += size)));
};
const read = async (raw: string, method = "GET", size?: number) => {
  const a = await readAnswer(method, from(raw, size));
  const parts: Uint8Array[] = [];
  for await (const b of a.body ?? []) parts.push(b);
  return { status: a.status, headers: a.headers, body: a.body && Buffer.concat(parts).toString("latin1") };
};

describe("an app's HTTP answer", () => {
  test("by length, by chunks, to the end, and none", async () => {
    for (const size of [1, 3, 1000]) {
      expect(await read("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nSet-Cookie: a=1\r\nset-cookie: b=2\r\n\r\nhelloEXTRA", "GET", size)).toEqual({ status: 200, headers: [["content-length", "5"], ["set-cookie", "a=1"], ["set-cookie", "b=2"]], body: "hello" });
      expect((await read("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;x=y\r\nhello\r\n1\r\n!\r\n0\r\nTrailer: x\r\n\r\n", "GET", size)).body).toBe("hello!");
      expect((await read("HTTP/1.0 404\nx: y\n\nto the end", "GET", size))).toEqual({ status: 404, headers: [["x", "y"]], body: "to the end" });
      expect((await read("HTTP/1.1 103 Early Hints\r\nlink: x\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n", "GET", size))).toEqual({ status: 204, headers: [], body: null });
      expect((await read("HTTP/1.1 200 OK\r\ncontent-length: 900\r\n\r\n", "HEAD", size)).body).toBeNull();
    }
  });
  test("small chunks are joined, and what came is not held back for the rest of a chunk", async () => {
    const h = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n";
    const pieces = [h, "1\r\na\r\n".repeat(1_000), "2\r\nbc\r", "\n3;x\r\nd", "ef\r\n0", "\r\n\r\n"].map((s) => bytes(s));
    const got: string[] = [];
    for await (const b of (await readAnswer("GET", async () => pieces.shift() ?? null)).body!) got.push(text(b));
    expect(got).toEqual(["a".repeat(1_000), "bc", "d", "ef"]);
  });
  test("one that is cut short or malformed is an error, never a short answer", async () => {
    for (const bad of [
      "", "HTTP/1.1 200 OK\r\n", "hello\r\n\r\n", "HTTP/1.1 999 X\r\n\r\n", "HTTP/2 200\r\n\r\n",
      "HTTP/1.1 200 OK\r\ncontent-length: 9\r\n\r\nhello", "HTTP/1.1 200 OK\r\ncontent-length: -1\r\n\r\n", "HTTP/1.1 200 OK\r\ncontent-length: 1\r\ncontent-length: 2\r\n\r\nab",
      "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhel", "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nzz\r\n", "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nhello\r\n",
      "HTTP/1.1 200 OK\r\nbad header: x\r\n\r\n", "HTTP/1.1 200 OK\r\n: x\r\n\r\n", "HTTP/1.1 200 OK\r\n folded\r\n\r\n",
    ]) await expect(read(bad)).rejects.toThrow();
    for (const [n, size] of [[201, 1], [20_000, 5_000]] as const) await expect(read(`HTTP/1.1 200 OK\r\n${"a: b\r\n".repeat(n)}\r\n`, "GET", size)).rejects.toThrow("too many headers");
    expect((await read(`HTTP/1.1 200 OK\r\n${"a: b\r\n".repeat(200)}\r\n`)).headers).toHaveLength(200);
    await expect(read(`HTTP/1.1 200 OK\r\n${`a: ${"b".repeat(1_000)}\r\n`.repeat(100)}\r\n`)).rejects.toThrow("too");
    await expect(read("HTTP/1.1 100 Continue\r\n\r\n".repeat(20))).rejects.toThrow("does not come to an end");
    await expect(read(`HTTP/1.1 200 OK\r\na: ${"b".repeat(200_000)}\r\n\r\n`, "GET", 5_000)).rejects.toThrow("too long");
  });
  test("a head takes no line break", () => {
    expect(text(head("GET /a?b=c HTTP/1.1", [["host", "localhost:1"]]))).toBe("GET /a?b=c HTTP/1.1\r\nhost: localhost:1\r\n\r\n");
    expect(() => head("GET / HTTP/1.1", [["x", "a\r\nb: c"]])).toThrow();
    expect(() => head("GET /\nx HTTP/1.1", [])).toThrow();
  });
});

describe("a viewer's HTTP request", () => {
  const ask = async (raw: string, size?: number) => {
    const r = await readRequest(from(raw, size));
    const parts: Uint8Array[] = [];
    for await (const b of r.body ?? []) parts.push(b);
    return { method: r.method, target: r.target, headers: r.headers, body: r.body && Buffer.concat(parts).toString("latin1") };
  };
  test("by length, by chunks and none, and nothing of what follows it", async () => {
    for (const size of [1, 3, 1000]) {
      expect(await ask("GET /a?b HTTP/1.1\r\nHost: x\r\n\r\nGET /2 HTTP/1.1\r\n\r\n", size)).toEqual({ method: "GET", target: "/a?b", headers: [["host", "x"]], body: null });
      expect((await ask("POST / HTTP/1.1\r\nhost: x\r\ncontent-length: 5\r\n\r\nhelloEXTRA", size)).body).toBe("hello");
      expect((await ask("POST / HTTP/1.1\r\nhost: x\r\nTransfer-Encoding: Chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\nEXTRA", size)).body).toBe("hello");
    }
  });
  test("one that two readers could take for two is refused", async () => {
    const post = (...h: string[]) => `POST / HTTP/1.1\r\nhost: x\r\n${h.map((l) => `${l}\r\n`).join("")}\r\n0\r\n\r\n`;
    for (const bad of [
      "", "GET / HTTP/1.1\r\n", "GET / HTTP/1.0\r\nhost: x\r\n\r\n", "GET http://x/ HTTP/1.1\r\nhost: x\r\n\r\n", "GET  / HTTP/1.1\r\nhost: x\r\n\r\n", "GET /a b HTTP/1.1\r\nhost: x\r\n\r\n", "get / HTTP/1.1\r\nhost: x\r\n\r\n",
      "GET / HTTP/1.1\r\n\r\n", "GET / HTTP/1.1\r\nhost: x\r\nhost: y\r\n\r\n", "GET / HTTP/1.1\r\nhost : x\r\n\r\n", "GET / HTTP/1.1\r\nhost: x\r\na: b\rc\r\n\r\n", "GET / HTTP/1.1\r\nhost: x\r\na: \0\r\n\r\n", "GET / HTTP/1.1\r\nhost: x\r\n folded\r\n\r\n",
      post("transfer-encoding: chunked", "content-length: 5"), post("transfer-encoding: gzip, chunked"), post("transfer-encoding: chunked", "transfer-encoding: chunked"), post("transfer-encoding: xchunked"),
      post(...Array.from({ length: 200 }, (_, i) => `a${i}: 1`)), post(`a: ${"b".repeat(70_000)}`),
      post("content-length: 1", "content-length: 2"), post("content-length: +1"), post("content-length: 1, 1"), post("content-length: 9"),
    ]) await expect(ask(bad)).rejects.toThrow();
  });
});
