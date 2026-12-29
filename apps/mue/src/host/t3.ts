// A minimal client for the local T3 Code server (orchestration protocol 2): HTTP reads with a
// scoped bearer token, commands over its WebSocket RPC.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { messageBlock, stepLine } from "../domain/transcript.ts";
import { weighted } from "../domain/swarm.ts";
import type { RunOption } from "../domain/run-key.ts";

const ACTIVE = ["preparing", "queued", "starting", "running", "waiting"];

type Row = Record<string, any>;

export interface T3Project { id: string; title: string; workspaceRoot: string }
export interface T3Provider { id: string; runtimeModes: string[] | null; models: { slug: string; effortOption: string | null; efforts: string[]; options?: RunOption[] }[] }

/** How a message joins a conversation: run now, after the active turn, or into the active turn where the provider can steer. */
export type SendMode = "start" | "queue" | "steer";

/** T3 answered a command with a failure: nothing of it was committed. */
export class T3Rejected extends Error {}

/** T3 refuses transcripts over 50 MiB (`thread_transcript_too_large`). */
export class TranscriptTooLarge extends Error {
  constructor(threadId: string) {
    super(`T3 transcript of ${threadId} is over T3's size limit`);
  }
}

/**
 * Phrases a provider prints only when it cannot sign in: Claude Code's `authentication_failed` (T3: "Claude could not
 * authenticate… run `claude auth login`"; the CLI: "Failed to authenticate: this login reached its time limit"), a
 * missing or rejected login or API key, an expired or revoked OAuth token, Codex's "log out and sign in again".
 */
const AUTH_FAILURE = /could not authenticate|failed to authenticate|authentication[_ ]failed|authentication_error|(?:sign|signing) in again|claude auth login|login reached its time limit|not (?:signed|logged) in\b|(?:invalid|incorrect) (?:x-)?api[ _-]?key|rejected the configured credentials|oauth token (?:has )?(?:expired|been revoked|is invalid)/i;

/**
 * A T3 error turn item's text when it says the provider could not sign in, else undefined. T3 has no failure class for
 * it (`usage_limit | provider_error | transport_error | permission_error | validation_error | unknown`): a sign-in
 * failure comes as a `provider_error` (or `unknown`) in words or with the code `unauthorized` (Codex), and an account to verify as a `permission_error`.
 */
export function authFailureOf(item: Row): string | undefined {
  const f = (item["failure"] ?? {}) as Row;
  // T3's two `permission_error` producers are both account-level, so either holds the provider: Antigravity's
  // VALIDATION_REQUIRED (the account must be verified) and a provider sign-out. Re-check them when T3 changes.
  const text = [f["message"], f["code"], item["title"], item["detail"], item["text"]].filter((x) => typeof x === "string").join(" — ");
  if (f["class"] === "permission_error" || (["provider_error", "unknown", undefined].includes(f["class"]) && (f["code"] === "unauthorized" || AUTH_FAILURE.test(text)))) {
    return (typeof f["message"] === "string" && f["message"]) || text || "the provider could not sign in";
  }
  return undefined;
}

/**
 * The enabled, ready providers in T3's `server.getConfig`, with each model's effort option: an option named for
 * effort (Claude, Codex), or one T3 marks `role: "reasoning"` (ACP agents such as Antigravity call theirs
 * `thinking_level`). `options` are its other ones, but for an agent's own session mode (`role: "mode"`): that can skip
 * approvals, which is for `runtime_mode` and this wrapper's ceiling on it to say.
 */
export function providersOf(config: Row): T3Provider[] {
  return (config["providers"] as Row[]).filter((p) => p["enabled"] && p["status"] === "ready").map((p) => ({
    id: p["instanceId"],
    runtimeModes: p["supportedRuntimeModes"] ?? null,
    models: (p["models"] as Row[]).map((m) => {
      const all = (m["capabilities"]?.["optionDescriptors"] ?? []) as Row[];
      const effort = all.find((o) => o["role"] === "reasoning" || /effort/i.test(o["id"]));
      const values = (o: Row | undefined) => ((o?.["options"] ?? []) as Row[]).map((x) => String(x["id"]));
      const options = all.filter((o) => o !== effort && o["role"] !== "mode" && o["id"] !== "mode").flatMap((o): RunOption[] =>
        o["type"] === "boolean" ? [{ id: o["id"], type: "boolean" }] : o["type"] === "select" && values(o).length ? [{ id: o["id"], type: "select", values: values(o) }] : []);
      return { slug: m["slug"], effortOption: effort?.["id"] ?? null, efforts: values(effort), ...(options.length ? { options } : {}) };
    }),
  }));
}

/**
 * Weighted spend (ADR 0017, L4) of a conversation's finished provider turns, from each one's `turnTokenUsage` (a running
 * turn carries only a context snapshot, not spend). `inputTokens` includes cached input and cache creation;
 * `reasoningTokens` is taken to be within `outputTokens`. Subagents' usage (`otherUsage`: input and output only, no
 * cache split) counts too, its input weighted as cache reads (the bulk of an agent's input): a floor that Claude's
 * subagent logs, which carry the split, raise when the meter reads them (the larger total wins). Null when the
 * projection has no `providerTurns`: nothing to reconcile. Confirmed live (2026-12-07): `projection.providerTurns[]`.
 */
export function turnUsageOf(raw: Row): number | null {
  const turns = raw["projection"]?.["providerTurns"];
  if (!Array.isArray(turns)) return null;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  let n = 0;
  for (const t of turns as Row[]) {
    const u = t?.["turnTokenUsage"];
    if (!u || ACTIVE.includes(String(t["status"]))) continue;
    const cached = num(u["cachedInputTokens"]);
    const write = num(u["cacheCreationTokens"]);
    n += weighted({ uncached_input: num(u["inputTokens"]) - cached - write, cache_write: write, cache_read: cached, output: num(u["outputTokens"]) });
    const o = u["otherUsage"];
    if (o) {
      const oc = num(o["cachedInputTokens"]);
      const ow = num(o["cacheCreationTokens"]);
      // With a split, weighted as the main usage; without one, all input as cache reads.
      n += oc || ow ? weighted({ uncached_input: num(o["inputTokens"]) - oc - ow, cache_write: ow, cache_read: oc, output: num(o["outputTokens"]) })
        : weighted({ uncached_input: 0, cache_write: 0, cache_read: num(o["inputTokens"]), output: num(o["outputTokens"]) });
    }
  }
  return n;
}

export class T3 {
  private socket: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private next = 1;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly origin: string, private token: string) {}

  /** Use this sign-in from the next request on; an open socket stays open. Whether it is another than the one held. */
  signIn(token: string): boolean {
    const other = token !== this.token;
    this.token = token;
    return other;
  }

  async http(path: string, body?: unknown): Promise<Row> {
    const res = await fetch(new URL(path, this.origin), {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", "x-t3-orchestration-protocol": "2" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`T3 ${path}: HTTP ${res.status}`);
    return (await res.json()) as Row;
  }

  private connect(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket);
    this.opening ??= (async () => {
      const { ticket } = await this.http("/api/auth/websocket-ticket", {});
      const ws = new WebSocket(`${this.origin.replace(/^http/, "ws")}/ws?wsTicket=${encodeURIComponent(ticket)}&orchestrationProtocol=2`);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("T3 socket failed"));
      });
      ws.onmessage = (e) => {
        const frame = JSON.parse(String(e.data)) as Row;
        if (frame["_tag"] === "Ping") return ws.send(JSON.stringify({ _tag: "Pong" }));
        if (frame["_tag"] !== "Exit") return;
        const p = this.pending.get(frame["requestId"]);
        if (!p) return;
        this.pending.delete(frame["requestId"]);
        clearTimeout(p.timer);
        if (frame["exit"]?._tag === "Success") p.resolve(frame["exit"].value);
        else p.reject(new T3Rejected(`T3 rejected: ${JSON.stringify(frame["exit"]).slice(0, 500)}`));
      };
      ws.onclose = () => {
        this.socket = null;
        for (const p of this.pending.values()) p.reject(new Error("T3 socket closed"));
        this.pending.clear();
      };
      this.socket = ws;
      return ws;
    })().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  dispatch(command: Row): Promise<unknown> {
    return this.rpc("orchestration.dispatchCommand", command);
  }

  private async rpc(tag: string, payload: Row, timeoutMs = 30_000): Promise<unknown> {
    const ws = await this.connect();
    const id = String(this.next++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("T3 RPC timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  close(): void {
    this.socket?.close();
  }

  /**
   * Projects backed by a repository: their root holds `.git` (a directory, or a file for a worktree).
   * Drops T3's scratch space and archived projects. Not T3's `repositoryIdentity`: that is a cache that
   * reads null once it is a minute old or after a T3 restart, so real repositories would come and go.
   */
  async projects(): Promise<T3Project[]> {
    const shell = await this.http("/api/orchestration/shell");
    return (shell["projects"] as Row[]).filter((p) => !p["archivedAt"] && existsSync(join(p["workspaceRoot"], ".git"))).map((p) => ({ id: p["id"], title: p["title"], workspaceRoot: p["workspaceRoot"] }));
  }

  /** Enabled, ready providers with their models and each model's effort option. Account details stay here. */
  async providers(): Promise<T3Provider[]> {
    return providersOf((await this.rpc("server.getConfig", {})) as Row);
  }

  /**
   * Whether the thread's latest run is still going, and its ID (for interrupt). A failed run says whether it stopped on
   * its provider's usage limit, or on the provider failing to sign in (`authFailure`, the failure's text).
   */
  async runState(threadId: string): Promise<{ running: boolean; runId: string | null; failed: boolean; usageLimited: boolean; authFailure?: string }> {
    const raw = await this.http(`/api/orchestration/threads/${encodeURIComponent(threadId)}?turnLimit=1`);
    const runs = ((raw["projection"]?.["runs"] ?? []) as Row[]).slice().sort((a, b) => Number(a["ordinal"]) - Number(b["ordinal"]));
    const last = runs.at(-1);
    const failed = last?.["status"] === "failed";
    const errors = failed ? ((raw["projection"]?.["turnItems"] ?? []) as Row[]).filter((i) => i["runId"] === last?.["id"] && i["type"] === "error") : [];
    const usageLimited = errors.some((i) => i["failure"]?.class === "usage_limit");
    const authFailure = usageLimited ? undefined : errors.map(authFailureOf).find((m) => m !== undefined);
    return {
      running: runs.some((r) => ACTIVE.includes(String(r["status"]))),
      runId: last?.["id"] ?? null,
      failed,
      usageLimited,
      ...(authFailure !== undefined ? { authFailure } : {}),
    };
  }

  /** The conversation's finished turns' weighted spend (see `turnUsageOf`). */
  async turnUsage(threadId: string): Promise<number | null> {
    return turnUsageOf(await this.http(`/api/orchestration/threads/${encodeURIComponent(threadId)}?turnLimit=200`));
  }

  /** The conversation as plain text (the normal level): who said what, in order, and one line per tool step. */
  async transcript(threadId: string): Promise<{ summary: string; text: string }> {
    const raw = await this.http(`/api/orchestration/threads/${encodeURIComponent(threadId)}?turnLimit=200`);
    const msgs = ((raw["projection"]?.["messages"] ?? []) as Row[]).filter((m) => typeof m["text"] === "string");
    // Tool steps as one line each (command, edit, error), interleaved by time: enough to see what ran.
    const steps = ((raw["projection"]?.["turnItems"] ?? []) as Row[])
      .filter((i) => !["user_message", "assistant_message"].includes(String(i["type"])))
      .map((i) => ({ at: String(i["startedAt"] ?? i["updatedAt"] ?? ""), line: stepLine(i) }));
    const items = [
      ...msgs.map((m) => ({ at: String(m["createdAt"] ?? ""), line: messageBlock(m["role"] === "assistant" ? "agent" : "prompt", m["text"]) })),
      ...steps,
    ].sort((a, b) => a.at.localeCompare(b.at));
    const text = items.map((x) => x.line).join("\n\n");
    const last = [...msgs].reverse().find((m) => m["role"] === "assistant");
    return { summary: String(last?.["text"] ?? ""), text };
  }

  /**
   * The whole conversation as T3 keeps it (`GET …/transcript`, ADR 0006): every visible turn item
   * with tool input and output, reasoning and checkpoints, no turn limit. The raw JSON body, so a
   * large one is not parsed and re-serialised here. Throws `TranscriptTooLarge` past T3's 50 MiB cap.
   */
  async fullTranscript(threadId: string): Promise<string> {
    const path = `/api/orchestration/threads/${encodeURIComponent(threadId)}/transcript`;
    const res = await fetch(new URL(path, this.origin), {
      headers: { authorization: `Bearer ${this.token}`, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    if (res.status === 400 && text.includes("thread_transcript_too_large")) throw new TranscriptTooLarge(threadId);
    if (!res.ok) throw new Error(`T3 ${path}: HTTP ${res.status}`);
    return text;
  }

  createThread(input: { threadId: string; projectId: string; title: string; provider: string; model: string; effort: { option: string; value: string } | null; options?: { id: string; value: string | boolean }[]; branch: string | null; worktreePath: string | null; runtimeMode: string }) {
    const options = [...(input.effort ? [{ id: input.effort.option, value: input.effort.value }] : []), ...(input.options ?? [])];
    return this.dispatch({
      type: "thread.create",
      commandId: `mue-create-${input.threadId}`,
      threadId: input.threadId,
      projectId: input.projectId,
      title: input.title,
      modelSelection: { instanceId: input.provider, model: input.model, ...(options.length ? { options } : {}) },
      runtimeMode: input.runtimeMode,
      interactionMode: "default",
      branch: input.branch,
      worktreePath: input.worktreePath,
      createdBy: "user",
      creationSource: "server",
    });
  }

  /**
   * Images stored with T3 for one message (ADR 0011): T3 keeps the bytes and returns the attachments
   * that message's dispatch then carries (its `messageId` must be the same).
   */
  async persistImages(threadId: string, messageId: string, images: { name: string; mimeType: string; sizeBytes: number; dataUrl: string }[]): Promise<Row[]> {
    if (!images.length) return [];
    const r = (await this.rpc("assets.persistChatAttachments", { threadId, messageId, attachments: images.map((i) => ({ type: "image", ...i })) }, 120_000)) as Row;
    return (r["attachments"] ?? []) as Row[];
  }

  /**
   * A user message into a conversation. `start` runs it now, `queue` after the active turn, and `steer` sends it with
   * T3's `deliveryIntent: "auto"`, so T3 picks from the provider session's capabilities when the command lands: it joins
   * the active turn where the session can steer (Claude, Codex, Antigravity's ACP agent), waits for the active turn
   * where it cannot steer but can queue (an ACP agent that does not advertise steering), and starts at once when the
   * thread is idle. (`"steer"` would force steering, which T3 turns into an interrupt-restart on a session that can only
   * steer that way.) A T3 that rejects it (an older T3 without `deliveryIntent`, or any other refusal) committed
   * nothing: the message is queued instead, under its own command ID so a retry stays idempotent. A timeout or a
   * dropped socket is not a rejection: it throws.
   */
  async sendMessage(threadId: string, messageId: string, text: string, mode: SendMode, attachments: Row[] = []): Promise<unknown> {
    const command = (commandId: string, extra: Row) =>
      this.dispatch({ type: "message.dispatch", commandId, threadId, messageId, text, attachments, createdBy: "user", creationSource: "server", ...extra });
    if (mode !== "steer") return command(`mue-msg-${messageId}`, { dispatchMode: { type: mode === "queue" ? "queue_after_active" : "start_immediately" } });
    try {
      return await command(`mue-msg-${messageId}`, { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" });
    } catch (e) {
      if (!(e instanceof T3Rejected)) throw e;
      return command(`mue-msg-${messageId}-queued`, { dispatchMode: { type: "queue_after_active" } });
    }
  }

  settle(threadId: string) {
    return this.dispatch({ type: "thread.settle", commandId: `mue-settle-${threadId}`, threadId });
  }

  interrupt(threadId: string, runId: string) {
    return this.dispatch({ type: "run.interrupt", commandId: `mue-int-${runId}-${Date.now()}`, threadId, runId });
  }
}
