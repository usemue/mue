// What a preview's fast app, and a fast viewer nobody knows, make the wrapper and the gateway keep in memory (ADR 0022).
// Bun before 1.4 goes on reading a paused socket for as long as more comes, gigabytes of it.
import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { bunTooOld } from "../src/domain/previews.ts";
import { Tunnel } from "../src/domain/tunnel.ts";

const MOST_MB = 400;
const old = bunTooOld(Bun.version);
const skip = process.platform !== "linux" || old !== null;
if (old) console.warn(`preview-memory.test.ts skips two tests: ${old}`);

const running: { stop: () => void }[] = [];
afterEach(() => running.splice(0).forEach((r) => r.stop()));
const other = (...args: string[]) => {
  const p = Bun.spawn([process.execPath, new URL("preview-memory.ts", import.meta.url).pathname, ...args], { stdout: "pipe", stderr: "inherit" });
  running.push({ stop: () => p.kill("SIGKILL") });
  return { pid: p.pid, port: async () => Number(new TextDecoder().decode((await p.stdout.getReader().read()).value)) };
};
/** The most memory a process has held after `ms`, in MB. Looked at often, so one that keeps all it gets is stopped in time. */
const most = async (pid: number, ms: number, enough = MOST_MB) => {
  let mb = 0;
  for (const end = Date.now() + ms; Date.now() < end && mb < enough; await Bun.sleep(10)) mb = Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024;
  if (process.env["MUE_TEST_TIMES"]) console.log(`peak ${Math.round(mb)} MB`);
  return mb;
};

test.skipIf(skip)("a wrapper whose 40 viewers stop reading a fast app keeps little of what it sends", async () => {
  let end: Tunnel | undefined;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", fetch: (req, srv) => void srv.upgrade(req) as never,
    websocket: {
      open: (w) => void (end = new Tunnel({ send: (f) => void w.send(f), buffered: () => w.getBufferedAmount(), close: () => w.close() })),
      message: (_w, m) => end!.receive(m),
    },
  });
  running.push({ stop: () => (end?.shut(), void server.stop(true)) });
  const wrapper = other("wrapper", `http://127.0.0.1:${server.port}`, String(await other("app").port()));
  while (!end) await Bun.sleep(10);
  // Each reads some first: only an app already under way sends faster than it is read.
  const viewers: Promise<number>[] = [];
  const view = async () => {
    const s = end!.open("x")!;
    let got = 0;
    while (got < 5_000_000) got += (await s.read())!.length;
    return got;
  };
  const opening = setInterval(() => void (viewers.length < 40 && viewers.push(view())), 50);
  running.push({ stop: () => clearInterval(opening) });
  expect(await most(wrapper.pid, 5_000)).toBeLessThan(MOST_MB);
  expect(await Promise.all(viewers)).toHaveLength(40);
}, 30_000);

test.skipIf(skip)("a gateway sent an endless body by someone not signed in keeps little of it", async () => {
  const gateway = other("gateway");
  const port = String(await gateway.port());
  for (let i = 0; i < 4; i++) {
    other("viewer", port);
    expect(await most(gateway.pid, 2_500)).toBeLessThan(MOST_MB);
  }
}, 30_000);

// On any Bun: what is thrown away is capped on 1.3 too. Without the cap this took 760 to 1,140 MB, with it 190 to 410.
test.skipIf(process.platform !== "linux")("300 endless uploads it refuses cost a gateway little", async () => {
  const LIMIT = 600;
  const gateway = other("gateway");
  const port = await gateway.port();
  other("viewer", String(port), "300");
  const mb = await most(gateway.pid, 4_000, LIMIT);
  expect((await fetch(`http://127.0.0.1:${port}/`, { headers: { host: "nobody" } })).status).toBe(404);
  expect(mb).toBeLessThan(LIMIT);
}, 30_000);

/** The sockets a process has open. */
const socketsOf = (pid: number) => readdirSync(`/proc/${pid}/fd`).filter((fd) => {
  try {
    return readlinkSync(`/proc/${pid}/fd/${fd}`).startsWith("socket:");
  } catch {
    return false; // closed meanwhile
  }
}).length;

test.skipIf(process.platform !== "linux")("what a gateway answered is closed soon, whether its viewers left in the middle of an upload or never close", async () => {
  const gateway = other("gateway");
  const port = await gateway.port();
  const before = socketsOf(gateway.pid);
  const MB5 = 5_000_000;
  /** Resolves once the whole answer came. `size`: the body it goes on sending. It never closes by itself. */
  const ask = (size: number) => new Promise<{ c: Socket; said: string }>((done) => {
    let said = "";
    const c = connect({ port, host: "127.0.0.1", allowHalfOpen: true }, () => {
      c.write(`${size ? "POST" : "GET"} / HTTP/1.1\r\nHost: nobody\r\n${size ? `Content-Length: ${size}\r\n` : ""}\r\n`);
      if (size) c.write(new Uint8Array(size));
    });
    running.push({ stop: () => c.destroy() });
    c.on("error", () => {}).on("data", (b) => {
      said += b.toString("latin1");
      if (said.endsWith("at this address.\n")) done({ c, said });
    });
  });
  const uploads = await Promise.all(Array.from({ length: 20 }, () => ask(MB5)));
  const quiet = await Promise.all(Array.from({ length: 20 }, () => ask(0)));
  for (const { said } of [...uploads, ...quiet]) expect(said).toStartWith("HTTP/1.1 404 ");
  expect(socketsOf(gateway.pid)).toBeGreaterThan(before);
  // Half of the uploads' viewers leave at once; the rest, and those that sent no body, stay and never close.
  uploads.slice(0, 10).forEach(({ c }) => c.destroy());
  let left = Infinity;
  for (const end = Date.now() + 12_000; left > before && Date.now() < end; await Bun.sleep(100)) left = socketsOf(gateway.pid);
  expect(left).toBe(before);
}, 30_000);
