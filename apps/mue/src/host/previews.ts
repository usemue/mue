// Live previews (ADR 0022), the wrapper's half: it spawns the command an agent gave `mue preview start`, owns the
// process and its port, and ends both whatever happens to the agent, its claim, the server or the wrapper itself. An
// agent asks over a Unix socket of its claim; the server only ever names, by ID, a preview to end.
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { ApiError, type Client } from "../cli/client.ts";
import { bunTooOld, END_REASONS, HARD_TTL_MS, IDLE_TTL_MS, isEndReason, OFF_REASON, PORT_FIRST, PORT_LAST, type EndReason } from "../domain/previews.ts";
import { Problem } from "../domain/problem.ts";
import { tunnelTo } from "./tunnel.ts";

/** The file beside a claim's token that says where its preview socket is; there only while previews are on. */
export const SOCKET_POINTER = "preview-socket";

/**
 * `ready`: how long a command has to answer on its port; `astray`: the same, once it listens somewhere else instead.
 * `steady`: how long it must have listened there on one socket. Vite, for one, first opens its port only to see whether it is free.
 */
export const PREVIEW_TIMING = { tick: 10_000, poll: 300, steady: 300, ready: 120_000, astray: 30_000, grace: 5_000, hard: HARD_TTL_MS, idle: IDLE_TTL_MS };

const MEMORY_MAX = "4G";
/** What a preview's command inherits: never the claim's variables, a secret or a token (a new one starts out dropped). */
const ENV = /^(HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TZ|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/;
/** In every preview's environment: how its processes are found again, even one that left the group. */
const MARK = "MUE_PREVIEW";
const linux = process.platform === "linux";

/** A claim that may ask for previews: its run's directory and token, where its worktree is now, and the access level it runs at. */
export interface PreviewClaim { claimId: string; threadId: string; dir: string; cwd: () => string | null; mode: () => string | undefined; live: () => boolean }

interface Preview {
  id: string;
  threadId: string;
  port: number;
  pid: number;
  scoped: boolean;
  /** When its leader started: how a restarted wrapper knows that the PID, and so the group, is still its own. */
  born: string;
  startedAt: number;
  lastUsedAt: number;
  cwd: string;
  /** `cwd` without symbolic links, as the kernel names it. */
  root: string;
  /** Why it is being ended; kept across a restart. */
  reason?: EndReason;
  /** Not persisted: the last output of its command, its exit code once it ended, and the preview's end in progress. */
  output?: () => string;
  code?: number;
  ready?: boolean;
  ending?: Promise<void>;
  /** Nor this: the listening sockets on its port, once seen to be its own. */
  listening?: string;
}

const run = (cmd: string[]): string => {
  try {
    const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "ignore", timeout: 5_000 });
    return r.exitCode === 0 ? r.stdout.toString().trim() : "";
  } catch {
    return ""; // no such program here
  }
};
/** A process's `stat` fields from the third (its state) on: the name before them can hold anything (Linux). */
const statOf = (pid: number | string): string[] => {
  const s = readFileSync(`/proc/${pid}/stat`, "latin1");
  return s.slice(s.lastIndexOf(")") + 2).split(" ");
};
/** When a process started, "" if it is gone. On Linux to the clock tick, and of which boot; elsewhere as `ps` says. */
export function bornAt(pid: number): string {
  if (!linux) return run(["ps", "-o", "lstart=", "-p", String(pid)]);
  try {
    return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${statOf(pid)[19]}`;
  } catch {
    return "";
  }
}
const unit = (id: string) => `mue-preview-${id}.scope`;

const holds = (check: () => boolean): boolean => {
  try {
    return check();
  } catch {
    return false; // the process is gone, or another user's
  }
};

/**
 * This preview's processes (Linux; none elsewhere): those in its group, in its systemd scope, or with its mark in their
 * environment. The mark alone would miss a server that rewrites its process title, which overwrites that memory. The
 * group counts only while `pid` is known to be the preview's leader (null when it is not).
 */
function processes(p: { id: string; pid: number | null; scoped: boolean }): number[] {
  if (!linux) return [];
  const want = `${MARK}=${p.id}`;
  return readdirSync("/proc").filter((n) => /^\d+$/.test(n)).filter((n) =>
    (p.pid !== null && holds(() => statOf(n)[2] === String(p.pid)))
    || holds(() => readFileSync(`/proc/${n}/environ`, "latin1").split("\0").includes(want))
    || (p.scoped && holds(() => readFileSync(`/proc/${n}/cgroup`, "utf8").split(/[/\n]/).includes(unit(p.id))))).map(Number);
}

const groupLives = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

function signalAll(p: Preview, sig: NodeJS.Signals): void {
  for (const pid of [-p.pid, ...processes(p)]) {
    try {
      process.kill(pid, sig);
    } catch {} // gone already
  }
}

/** An address as /proc/net/tcp and tcp6 write it (32-bit words, low byte first), the way a URL does: `127.0.0.1`, `[::1]`. */
function address(hex: string): string {
  const bytes = hex.match(/.{8}/g)!.flatMap((w) => w.match(/../g)!.reverse());
  if (bytes.length === 4) return bytes.map((b) => parseInt(b, 16)).join(".");
  return new URL(`http://[${bytes.join("").match(/.{4}/g)!.join(":")}]`).hostname;
}

/** Every listening TCP socket here (Linux). */
function listeners(): { address: string; port: number; inode: string }[] {
  return ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((f) => {
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8").trim().split("\n").slice(1).map((l) => l.trim().split(/\s+/))
      .filter((c) => c[3] === "0A").map((c) => {
        const [at, port] = c[1]!.split(":") as [string, string];
        return { address: address(at), port: parseInt(port, 16), inode: c[9]! };
      });
  });
}

/** Who listens on a preview's port: it (and on which addresses), someone else or nobody; and the other ports it listens on. Null off Linux, where nothing says. */
function portOwner(p: Preview): { holder: "own" | "other" | "none"; at: string[]; elsewhere: number[] } | null {
  if (!linux) return null;
  const own = new Set(processes(p).flatMap((pid) => {
    try {
      return readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
        try {
          return /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1] ?? [];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }));
  const all = listeners();
  const here = all.filter((l) => l.port === p.port);
  const holder = !here.length ? "none" : here.every((l) => own.has(l.inode)) ? "own" : "other";
  if (holder === "own") p.listening = inodes(here);
  return {
    holder,
    at: here.map((l) => `${l.address}:${l.port}`),
    elsewhere: [...new Set(all.filter((l) => l.port !== p.port && own.has(l.inode)).map((l) => l.port))],
  };
}

const inodes = (on: { inode: string }[]) => on.map((l) => l.inode).sort().join();

/** Whether whoever listens on its port now is it. Asked for each connection, so sockets already seen to be its own are not looked up again. */
function holdsPort(p: Preview): boolean {
  if (!linux) return true;
  const here = listeners().filter((l) => l.port === p.port);
  return here.length > 0 && (inodes(here) === p.listening || portOwner(p)!.holder === "own");
}

/** Whether 127.0.0.1:port accepts a connection. */
const accepts = (port: number) => new Promise<boolean>((done) => {
  const s = connect({ host: "127.0.0.1", port });
  const end = (ok: boolean) => (s.destroy(), done(ok));
  s.setTimeout(1_000, () => end(false)).once("connect", () => end(true)).once("error", () => end(false));
});

/** Whether every address of this port is free to listen on. */
const free = (port: number) => new Promise<boolean>((done) => {
  const s = createServer();
  s.once("error", () => done(false)).listen({ port, host: "0.0.0.0", exclusive: true }, () => s.close(() => done(true)));
});

const refuse = (status: number, code: string, title: string, extra: Record<string, unknown> = {}) => new Problem(status, code, title, extra);

export function previewHost(d: {
  c: Pick<Client, "call"> & Partial<Pick<Client, "server" | "token">>; home: string; scratch: string; cap: number; timing?: Partial<typeof PREVIEW_TIMING>;
  /** The Bun this runs on, unless a test says otherwise. */
  bun?: string;
  log: (...a: unknown[]) => void;
  /** Make and remove a directory under the wrapper's scratch root, with that root's ownership checks. */
  makeDir: (name: string) => void; dropDir: (name: string) => void;
}) {
  const { c, cap, log } = d;
  const timing = { ...PREVIEW_TIMING, ...d.timing };
  const file = `${d.home}/previews.json`;
  const running = new Map<string, Preview>();
  /** Ended here and not yet acknowledged by the server. */
  const ended = new Map<string, EndReason>();
  /** Starts between their request and their process: they count towards the cap. */
  let reserved = 0;
  const ports = new Set<number>();
  const old = bunTooOld(d.bun ?? Bun.version);
  let toldOld = false;
  let on = false;
  let closed = false;
  let scopes: boolean | undefined;

  /** Whole or not at all (a cut-off file would stop the next start), and never throws: a full disk must not keep a preview running. */
  const save = () => {
    try {
      writeFileSync(`${file}.new`, JSON.stringify({
        running: [...running.values()].map(({ output: _o, code: _c, ready: _r, ending: _e, listening: _l, ...p }) => p), ended: [...ended].map(([id, reason]) => ({ id, reason })),
      }), { mode: 0o600 });
      renameSync(`${file}.new`, file);
    } catch (e) {
      log(`previews.json not written: ${e instanceof Error ? e.message : e}`);
    }
  };

  // Each stream the server opens is a viewer's request or WebSocket, so it is what counts as use.
  const tunnel = c.server === undefined ? null : tunnelTo({
    server: c.server, token: () => c.token, log,
    portOf: (id) => {
      const p = running.get(id);
      if (!p?.ready || p.ending || !holdsPort(p)) return null;
      p.lastUsedAt = Date.now();
      return p.port;
    },
  });
  /** The tunnel is open while a preview is live, and only then. */
  const link = () => tunnel?.want([...running.values()].some((p) => p.ready && !p.ending));

  const flushOnce = async (): Promise<void> => {
    for (const [id, reason] of [...ended]) {
      try {
        await c.call("host.preview.report", { id }, { state: "ended", reason });
      } catch (e) {
        if (!(e instanceof ApiError) || e.status >= 500 || [401, 408, 429].includes(e.status)) continue;
      }
      ended.delete(id);
      save();
    }
  };
  let flushing = Promise.resolve();
  /** Tell the server what ended, one pass at a time. A refusal is final (it knows better); anything else is told again on the next beat. */
  const flush = (): Promise<void> => (flushing = flushing.then(flushOnce));

  const killScope = (p: Pick<Preview, "id" | "scoped">) => void (p.scoped && run(["systemctl", "--user", "kill", "--signal=SIGKILL", unit(p.id)]));

  /** End a preview: its whole process group is asked to stop, then killed; its temporary directory goes, its end is recorded. */
  const end = (p: Preview, reason: EndReason): Promise<void> => (p.ending ??= (async () => {
    p.reason = reason;
    save();
    queueMicrotask(link); // once `ending` is set
    const lives = () => groupLives(p.pid) || processes(p).length > 0;
    signalAll(p, "SIGTERM");
    for (const until = Date.now() + timing.grace; lives() && Date.now() < until;) await Bun.sleep(50);
    signalAll(p, "SIGKILL");
    killScope(p);
    for (const until = Date.now() + 2_000; lives() && Date.now() < until;) await Bun.sleep(20);
    if (lives()) log(`preview ${p.id}: some of its processes are still there after SIGKILL`);
    try {
      d.dropDir(p.id);
    } catch (e) {
      log(`preview ${p.id}: its temporary directory stays until the wrapper restarts: ${e instanceof Error ? e.message : e}`);
    }
    running.delete(p.id);
    ports.delete(p.port);
    ended.set(p.id, reason);
    save();
    log(`preview ${p.id} ended: ${END_REASONS[reason]}`);
    void flush();
  })());

  // What an earlier wrapper process left running: it is gone with it (v1 restores nothing), and so are its sockets.
  if (existsSync(file)) {
    const was = JSON.parse(readFileSync(file, "utf8")) as { running: Preview[]; ended: { id: string; reason: EndReason }[] };
    for (const x of was.ended) ended.set(x.id, x.reason);
    for (const p of was.running) {
      // The PID, and so the group, may be another's by now: both count only if that process started when the leader did.
      // The mark and the scope hold the preview's ID, which nothing else ever has.
      const same = !!p.born && bornAt(p.pid) === p.born;
      for (const pid of [...(same ? [-p.pid] : []), ...processes({ ...p, pid: same ? p.pid : null })]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      killScope(p);
      ended.set(p.id, p.reason ?? "wrapper_restarted");
      log(`preview ${p.id}: ended, the wrapper restarted`);
    }
    save();
  }
  for (const n of existsSync(d.scratch) ? readdirSync(d.scratch) : []) {
    if (/^pv_[0-9a-z]+$/.test(n)) d.dropDir(n);
    else if (/^cl_[0-9a-z]+\.sock$/.test(n)) rmSync(`${d.scratch}/${n}`, { force: true });
  }

  /** A port nothing listens on, taken here. The caller spawns at once, so nobody else is likely to take it between. */
  const pickPort = async (): Promise<number> => {
    const n = PORT_LAST - PORT_FIRST + 1;
    const from = Math.floor(Math.random() * n);
    for (let i = 0; i < n; i++) {
      const port = PORT_FIRST + ((from + i) % n);
      if (ports.has(port) || !(await free(port)) || ports.has(port)) continue;
      ports.add(port);
      return port;
    }
    throw refuse(503, "no_port", `No port is free between ${PORT_FIRST} and ${PORT_LAST} on this machine`);
  };

  /** Whether this machine can put a preview in a systemd user scope, which caps its memory and ends it if nothing else does. */
  const scopeArgs = (id: string) => ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=${unit(id)}`, "-p", `MemoryMax=${MEMORY_MAX}`, "-p", `RuntimeMaxSec=${Math.ceil(timing.hard / 1000) + 300}`, "--"];
  const canScope = () => (scopes ??= linux && !!Bun.which("systemd-run") && Bun.spawnSync([...scopeArgs(`probe-${crypto.randomUUID().slice(0, 8)}`), "true"], { stdout: "ignore", stderr: "ignore", timeout: 5_000 }).exitCode === 0);

  const spawn = (id: string, claim: PreviewClaim, cmd: string, port: number, cwd: string, path: string | null): Preview => {
    d.makeDir(id);
    const scoped = canScope();
    const root = realpathSync(cwd);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && ENV.test(k)) env[k] = v;
    const proc = Bun.spawn([...(scoped ? scopeArgs(id) : []), "sh", "-c", cmd], {
      cwd, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...env, PATH: path || process.env["PATH"] || "/usr/local/bin:/usr/bin:/bin", PORT: String(port), TMPDIR: `${d.scratch}/${id}`, [MARK]: id },
    });
    let tail = "";
    const read = async (s: ReadableStream<Uint8Array>) => {
      const text = new TextDecoder();
      const from = s.getReader();
      for (let r = await from.read(); !r.done; r = await from.read()) tail = (tail + text.decode(r.value, { stream: true })).slice(-4_000);
    };
    void read(proc.stdout).catch(() => {});
    void read(proc.stderr).catch(() => {});
    const now = Date.now();
    const p: Preview = { id, threadId: claim.threadId, port, pid: proc.pid, scoped, born: bornAt(proc.pid), startedAt: now, lastUsedAt: now, cwd, root, output: () => tail.trim() };
    running.set(id, p);
    save();
    // The command ending ends the preview, and whatever it left in its group: its port is then nobody's.
    void proc.exited.then((code) => {
      p.code = code;
      if (p.ready) void end(p, "exited");
    });
    return p;
  };

  /** Wait until the preview answers on its port (and on `path`, if one was given); throws with why it does not. */
  const untilReady = async (p: Preview, path: string | null, gone: AbortSignal): Promise<void> => {
    const began = Date.now();
    let strayedAt = 0;
    let steady = { on: "", since: 0 };
    let answered = "";
    for (;;) {
      if (p.ending) throw refuse(409, "preview_ended", `The preview was ended while it started: ${END_REASONS[p.reason!]}`);
      if (gone.aborted) throw refuse(499, "gone", "The command that asked for it went away");
      if (p.code !== undefined) throw refuse(422, "preview_exited", `The command ended (exit code ${p.code}) before it listened on port ${p.port}`, { hint: "Run the server in the foreground: the preview lasts as long as the command." });
      const owner = portOwner(p);
      const own = owner ? owner.holder === "own" : true;
      const open = own && (await accepts(p.port));
      if (!open) steady.since = 0;
      else if (!steady.since || steady.on !== (p.listening ?? "")) steady = { on: p.listening ?? "", since: Date.now() };
      if (open && Date.now() - steady.since >= timing.steady) {
        if (!path) return;
        const status = await fetch(`http://127.0.0.1:${p.port}${path}`, { redirect: "manual", signal: AbortSignal.timeout(10_000) }).then((r) => (void r.body?.cancel(), r.status), () => 0);
        if (status > 0 && status < 500) return;
        answered = status ? `${path} answered ${status}` : `${path} did not answer`;
      }
      // On its port but not on 127.0.0.1 (only [::1], say), or on another port.
      const stray = owner?.holder === "own" ? (open ? "" : owner.at.join(", ")) : owner?.elsewhere.length ? `port ${owner.elsewhere.join(", ")}` : "";
      strayedAt = stray ? strayedAt || Date.now() : 0;
      if (Date.now() - began > timing.ready || (strayedAt && Date.now() - strayedAt > timing.astray)) {
        if (answered) throw refuse(422, "preview_not_ready", `Port ${p.port} is open, but ${answered}`);
        throw refuse(422, "preview_not_ready", `Nothing answered on 127.0.0.1:${p.port}${stray ? `; the command listens on ${stray} instead` : owner?.holder === "other" ? "; another process, not the command's, listens there" : ""}`, {
          hint: "The command must listen on 127.0.0.1 and the port in $PORT. A server that ignores it takes a flag, such as: vite --port $PORT --strictPort --host 127.0.0.1",
        });
      }
      await Bun.sleep(timing.poll);
    }
  };

  const text = (x: unknown, name: string): string | null => {
    if (x === undefined || x === null) return null;
    if (typeof x !== "string" || !x.trim()) throw refuse(422, "bad_field", `${name} is non-blank text`);
    return x;
  };

  const start = async (claim: PreviewClaim, body: Record<string, unknown>, gone: AbortSignal) => {
    // The command runs as the wrapper's user with no sandbox, so it must not give a run more access than it has (ADR 0020, S2).
    const mode = claim.mode();
    if (mode !== "full-access") throw refuse(403, "preview_runtime_mode", `A preview's command runs outside any sandbox, so only a step at full-access may start one; this step runs at ${mode ?? "an unknown access level"}`);
    const cmd = text(body["cmd"], "--cmd");
    if (!cmd) throw refuse(422, "missing_field", "--cmd is required", { missing: ["cmd"] });
    const ready = text(body["ready_path"], "--ready-path");
    if (ready && !/^\/(?!\/)\S*$/.test(ready)) throw refuse(422, "bad_field", "--ready-path is a path on the preview, such as /health");
    const path = text(body["path"], "path");
    const cwd = claim.cwd();
    if (!cwd || !existsSync(cwd)) throw refuse(409, "no_worktree", "This claim's worktree is not there");
    if (running.size + reserved >= cap) {
      const mine = [...running.values()].filter((p) => p.threadId === claim.threadId && !p.ending).map((p) => p.id);
      throw refuse(409, "preview_cap", cap ? `This wrapper already runs ${cap} preview${cap === 1 ? "" : "s"}, its limit` : "This wrapper runs no previews (previews: 0 in its host.yaml)",
        mine.length ? { hint: `This thread has ${mine.join(", ")}`, try: `mue preview stop ${mine[0]}` } : {});
    }
    reserved++;
    let p: Preview;
    let expires: string;
    try {
      const r = await c.call<{ id: string; expires_at: string }>("host.preview.start", {}, { claim_id: claim.claimId, title: body["title"], notes: body["notes"] });
      expires = r.expires_at;
      let port = 0;
      try {
        port = await pickPort();
        if (closed || !on) throw refuse(409, "wrapper_stopping", "This wrapper is stopping, so it starts no preview");
        p = spawn(r.id, claim, cmd, port, cwd, path);
      } catch (e) {
        ports.delete(port);
        d.dropDir(r.id);
        ended.set(r.id, "start_failed");
        save();
        void flush();
        throw e;
      }
    } finally {
      reserved--;
    }
    const { id } = p;
    try {
      await untilReady(p, ready, gone);
      p.lastUsedAt = Date.now();
      await c.call("host.preview.report", { id }, { state: "live", port: p.port });
      if (p.ending) throw refuse(409, "preview_ended", `The preview was ended while it started: ${END_REASONS[p.reason!]}`);
      if (p.code !== undefined) throw refuse(422, "preview_exited", `The command ended (exit code ${p.code}) as it became ready`);
      p.ready = true;
      link();
    } catch (e) {
      const why = e instanceof ApiError ? e.problem["reason"] : undefined;
      const said = p.output!();
      await end(p, isEndReason(why) ? why : "start_failed");
      if (e instanceof Problem) throw refuse(e.status, e.code, e.message, { ...e.extra, ...(said ? { output: said } : {}) });
      throw e;
    }
    log(`preview ${id} of ${claim.threadId} is live on port ${p.port}`);
    return { id, state: "live", port: p.port, expires_at: expires, idle_expires_at: new Date(p.lastUsedAt + timing.idle).toISOString() };
  };

  /** A preview of the claim's own thread, whichever of its claims started it. */
  const own = (claim: PreviewClaim, id: unknown): Preview => {
    const p = typeof id === "string" ? running.get(id) : undefined;
    if (!p || p.threadId !== claim.threadId) throw refuse(404, "not_found", "This thread has no such preview running here", { try: "mue previews" });
    return p;
  };

  const answer = async (claim: PreviewClaim, token: string, req: Request): Promise<unknown> => {
    if (req.headers.get("authorization") !== `Bearer ${token}`) throw refuse(401, "unauthenticated", "This is not the claim's own token");
    if (!claim.live()) throw refuse(409, "claim_superseded", "This claim has ended", { try: "stop" });
    const raw: unknown = await req.json().catch(() => null);
    const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    switch (new URL(req.url).pathname) {
      case "/start":
        if (!on) throw refuse(409, "previews_off", OFF_REASON);
        if (old) throw refuse(409, "previews_need_bun", `This wrapper starts no preview: ${old}`);
        return start(claim, body, req.signal);
      case "/notes": {
        const p = own(claim, body["id"]);
        await c.call("host.preview.report", { id: p.id }, { notes: body["notes"] ?? null });
        return { id: p.id };
      }
      case "/stop": {
        const p = own(claim, body["id"]);
        await end(p, "agent");
        return { id: p.id, state: "ended" };
      }
      default:
        throw refuse(404, "not_found", "no such request");
    }
  };

  const sockets = new Map<string, () => void>();
  /** Let a live claim ask for previews: its socket, and the file beside its token that names it. Never fails its launch. */
  const open = (claim: PreviewClaim): void => {
    if (!on || closed || sockets.has(claim.claimId)) return;
    const path = `${d.scratch}/${claim.claimId}.sock`;
    const pointer = `${claim.dir}/${SOCKET_POINTER}`;
    try {
      const token = readFileSync(`${claim.dir}/token`, "utf8").trim();
      rmSync(path, { force: true });
      const server = Bun.serve({
        // A start answers once its command is ready: longer than Bun's 10 s default. (Its types leave this out for a socket.)
        unix: path, ...({ idleTimeout: 255 } as object),
        fetch: async (req) => {
          try {
            return Response.json(await answer(claim, token, req));
          } catch (e) {
            if (e instanceof Problem) return Response.json(e.toJSON(), { status: e.status });
            if (e instanceof ApiError) return Response.json(e.problem, { status: e.status });
            return Response.json({ code: "preview_failed", title: e instanceof Error ? e.message : String(e) }, { status: 500 });
          }
        },
      });
      sockets.set(claim.claimId, () => {
        void server.stop(true);
        rmSync(path, { force: true });
        rmSync(pointer, { force: true });
      });
      writeFileSync(pointer, path, { mode: 0o600 });
    } catch (e) {
      close(claim.claimId);
      sockets.set(claim.claimId, () => {}); // said once, not on every heartbeat
      log(`previews are not available to ${claim.claimId}: ${e instanceof Error ? e.message : e}`);
    }
  };
  const close = (claimId: string): void => {
    sockets.get(claimId)?.();
    sockets.delete(claimId);
  };

  const endAll = async (reason: EndReason): Promise<void> => {
    await Promise.all([...running.values()].map((p) => end(p, reason)));
  };

  /** Whether the directory it runs in is gone, by name or (Linux) under a process that is still in it or below it. */
  const dirGone = (p: Preview): boolean => !existsSync(p.cwd) || processes(p).some((pid) => holds(() => {
    const dir = readlinkSync(`/proc/${pid}/cwd`);
    return dir.endsWith(" (deleted)") && (dir === `${p.root} (deleted)` || dir.startsWith(`${p.root}/`));
  }));
  // The limits hold with the server unreachable: this clock is the wrapper's own.
  const ticking = setInterval(() => {
    for (const p of running.values()) {
      if (p.ending) continue;
      const now = Date.now();
      const why: EndReason | null = now - p.startedAt >= timing.hard ? "expired"
        : p.ready && now - p.lastUsedAt >= timing.idle ? "idle"
        : dirGone(p) ? "worktree_gone"
        : p.ready && portOwner(p)?.holder === "other" ? "port_lost"
        : null;
      if (why) void end(p, why);
    }
  }, timing.tick);
  ticking.unref();

  return {
    cap,
    /** The previews to name on a heartbeat: running, or ended and not yet acknowledged. */
    ids: () => [...running.keys(), ...ended.keys()],
    open, close, flush, endAll,
    /** What the server said: whether previews are on (in hello and each beat), and which of these to end. */
    heard: (r: { on: boolean; stop?: { id: string; reason: string }[] } | undefined) => {
      if (!r) return;
      on = r.on && cap > 0;
      if (on && old && !toldOld) {
        toldOld = true;
        log(`live previews stay off here: ${old}`);
      }
      if (!on) for (const id of [...sockets.keys()]) close(id);
      for (const x of r.stop ?? []) {
        const p = running.get(x.id);
        if (p) void end(p, isEndReason(x.reason) ? x.reason : "unknown");
      }
    },
    /** End the previews running in a worktree that is about to be removed. */
    endIn: async (path: string): Promise<void> => {
      await Promise.all([...running.values()].filter((p) => p.cwd === path).map((p) => end(p, "worktree_gone")));
    },
    /** The wrapper is stopping: no more starts, and nothing left running. */
    shut: async (): Promise<void> => {
      closed = true;
      clearInterval(ticking);
      for (const id of [...sockets.keys()]) close(id);
      await endAll("wrapper_stopped");
      await Promise.race([flush(), Bun.sleep(5_000)]);
    },
  };
}
