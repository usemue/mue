// Swarm spend (ADR 0017, L5): what a run has spent, in weighted tokens (L4), read from the provider's own session log
// while its turn runs and reconciled with T3's per-turn totals when a turn ends. The wrapper reports only the increment
// on each heartbeat, numbered; what has been reported, and the numbered increment in flight, are persisted with the claim
// (`Spend`), so a restart re-reads the log from its start (every total here is cumulative over the conversation) and
// resends the one in flight under its number, which the server counts once.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { weighted } from "../domain/swarm.ts";

export interface UsageRoots { claude: string; codex: string }
export const defaultRoots = (): UsageRoots => ({ claude: `${process.env["HOME"]}/.claude/projects`, codex: `${process.env["HOME"]}/.codex/sessions` });

/**
 * A conversation's spend as the wrapper keeps it (state.json, parked.json): the claim ID in its first prompt (the token
 * path is in every run's first prompt: how its log is found), when that run started (logs untouched since are not
 * read), and the weighted tokens already reported for it, by this claim or the ones it continued.
 */
export interface Spend {
  key: string;
  since: number;
  reported: number;
  /** The last delta number used (`usage_seq`, rising per conversation). */
  seq?: number;
  /** A numbered delta sent and not yet acknowledged: sent again as it is until it is. */
  pending?: { seq: number; n: number };
}

/** How far into a log its first prompt is looked for. */
const HEAD = 64 * 1024;
/** A log touched this long before its run started may still be its own (clocks, a launch that took a while). */
const SLACK = 60_000;

/** A log read incrementally: whole lines appended since the last read. A partial last line waits for its newline. */
class Tail {
  private offset = 0;
  constructor(readonly path: string) {}
  lines(): string[] {
    let fd: number;
    try {
      fd = openSync(this.path, "r");
    } catch {
      return [];
    }
    try {
      const size = fstatSync(fd).size;
      if (size <= this.offset) return [];
      const buf = Buffer.alloc(size - this.offset);
      readSync(fd, buf, 0, buf.length, this.offset);
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) return [];
      this.offset += end + 1;
      return buf.subarray(0, end).toString("utf8").split("\n");
    } finally {
      closeSync(fd);
    }
  }
}

const parse = (line: string): Record<string, any> | null => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};
const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);
const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * One claim's spend: its conversation's log total, T3's finished-turn total, and what is not yet reported. Claude Code
 * writes each message over several lines repeating its usage (counted once per `message.id`, at its largest) and its
 * subagents in their own files beside the session; a resumed session may copy earlier lines into a new file, which the
 * same IDs dedupe. Codex writes cumulative `token_count` events; a resumed rollout's counter may carry on or restart, so
 * the largest file's total is taken (never double counted), and T3's reconcile at turn end supplies any shortfall.
 * Other providers have no log read here: T3's turns are their only count.
 */
export class SpendMeter {
  private tails = new Map<string, Tail>();
  /** Logs whose first 64 KB do not hold the key: never theirs. */
  private others = new Set<string>();
  private byId = new Map<string, number>();
  private claude = 0;
  private codex = new Map<string, number>();
  private t3 = 0;

  constructor(private readonly spend: Spend, private readonly provider: string | undefined, private readonly roots: UsageRoots = defaultRoots()) {}

  /** The conversation's weighted spend as its log stands now. */
  logTotal(): number {
    if (this.provider === "claudeAgent") {
      for (const path of this.claudeLogs()) for (const line of this.tail(path).lines()) this.claudeLine(line);
      return this.claude;
    }
    if (this.provider === "codex") {
      for (const path of this.codexLogs()) {
        for (const line of this.tail(path).lines()) {
          const o = parse(line);
          const u = o?.["type"] === "event_msg" && o["payload"]?.["type"] === "token_count" ? o["payload"]["info"]?.["total_token_usage"] : null;
          if (!u) continue;
          // `input_tokens` includes cached input (reads and writes).
          const cached = num(u["cached_input_tokens"]);
          const write = num(u["cache_write_input_tokens"]);
          const w = weighted({ uncached_input: num(u["input_tokens"]) - cached - write, cache_write: write, cache_read: cached, output: num(u["output_tokens"]) });
          this.codex.set(path, Math.max(this.codex.get(path) ?? 0, w));
        }
      }
      return Math.max(0, ...this.codex.values());
    }
    return 0;
  }

  /** T3's weighted total over the conversation's finished turns; what it holds beyond the log is owed (never less). */
  reconcile(t3Weighted: number | null): void {
    if (t3Weighted !== null) this.t3 = Math.max(this.t3, t3Weighted);
  }

  /**
   * The next delta to report, numbered (`usage_seq`): the one in flight again as it was, else the weighted tokens spent
   * and not yet reported (never negative), under a new number; null when there is none. The caller persists `Spend`
   * before sending it, so a crash after the server took it resends the same number.
   */
  take(): { seq: number; n: number } | null {
    if (!this.spend.pending) {
      const n = Math.max(0, Math.max(this.logTotal(), this.t3) - this.spend.reported);
      if (!n) return null;
      this.spend.seq = (this.spend.seq ?? 0) + 1;
      this.spend.pending = { seq: this.spend.seq, n };
    }
    return this.spend.pending;
  }

  /** The server took the delta in flight (or had already): reported (the caller persists `Spend`). A failed beat leaves it pending. */
  commit(): void {
    if (!this.spend.pending) return;
    this.spend.reported += this.spend.pending.n;
    delete this.spend.pending;
  }

  /** Has any session log of this conversation been found? (Its provider writes none we read: never.) */
  found(): boolean {
    return this.tails.size > 0;
  }

  /** Does this provider write a session log the meter reads? */
  reads(): boolean {
    return this.provider === "claudeAgent" || this.provider === "codex";
  }

  private tail(path: string): Tail {
    let t = this.tails.get(path);
    if (!t) this.tails.set(path, (t = new Tail(path)));
    return t;
  }

  private claudeLine(line: string): void {
    const m = parse(line)?.["message"];
    const u = m?.["usage"];
    if (typeof m?.["id"] !== "string" || !u) return;
    const w = weighted({ uncached_input: num(u["input_tokens"]), cache_write: num(u["cache_creation_input_tokens"]), cache_read: num(u["cache_read_input_tokens"]), output: num(u["output_tokens"]) });
    const was = this.byId.get(m["id"]) ?? 0;
    if (w <= was) return;
    this.byId.set(m["id"], w);
    this.claude += w - was;
  }

  /** Is `path` this conversation's log: touched since its run started, with the key in its first prompt? */
  private ours(path: string): boolean {
    if (this.tails.has(path)) return true;
    if (this.others.has(path)) return false;
    let fd: number | null = null;
    try {
      const st = statSync(path);
      if (st.mtimeMs < this.spend.since - SLACK) return false;
      fd = openSync(path, "r");
      const buf = Buffer.alloc(Math.min(HEAD, st.size));
      readSync(fd, buf, 0, buf.length, 0);
      if (buf.includes(this.spend.key)) return true;
      // A log still shorter than the window may not hold its first prompt yet: looked at again next time.
      if (st.size >= HEAD) this.others.add(path);
      return false;
    } catch {
      return false;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  /** `<root>/<escaped cwd>/<session>.jsonl` holding the key, and each one's `<session>/subagents/agent-*.jsonl`. */
  private claudeLogs(): string[] {
    const out: string[] = [];
    for (const project of list(this.roots.claude)) {
      const dir = `${this.roots.claude}/${project}`;
      for (const f of list(dir)) {
        if (!f.endsWith(".jsonl") || !this.ours(`${dir}/${f}`)) continue;
        out.push(`${dir}/${f}`);
        const subs = `${dir}/${f.slice(0, -6)}/subagents`;
        for (const s of list(subs)) if (s.startsWith("agent-") && s.endsWith(".jsonl")) out.push(`${subs}/${s}`);
      }
    }
    return out;
  }

  /** `<root>/YYYY/MM/DD/rollout-*.jsonl` holding the key, from the day before its run started (local dates) to tomorrow. */
  private codexLogs(): string[] {
    const out: string[] = [];
    const pad = (n: number) => String(n).padStart(2, "0");
    for (let t = this.spend.since - 86_400_000; t <= Date.now() + 86_400_000; t += 86_400_000) {
      const d = new Date(t);
      const dir = `${this.roots.codex}/${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
      for (const f of list(dir)) if (f.startsWith("rollout-") && f.endsWith(".jsonl") && this.ours(`${dir}/${f}`)) out.push(`${dir}/${f}`);
    }
    return out;
  }
}
