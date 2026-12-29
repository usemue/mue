// The contract of an adapter this server drives itself (ADR 0028): start a session on a vendor with a prompt, send it a
// message, poll it, stop it, and, where the vendor has them, keep a computer per thread. An adapter holds no state and
// knows nothing of Mue's: what it must remember of a session is its `state`, which the loop stores and hands back.
// `test/runner-contract.ts` is the suite every adapter passes.
import type { AdapterKind } from "../../schema/config.ts";

export type Json = Record<string, unknown>;

/**
 * What a session runs, `runtime_mode` already held to its runner's ceiling. `environment`: the vendor's ID of the one its
 * computer must be made from, where the channel names one: the loop's to see to where an adapter has `machines`, else
 * the adapter's. `mode`: Devin's, in place of a model.
 */
export interface RunnerRun { model: string; effort: string; runtime_mode: string; environment?: string; mode?: string }

/** A session as `claims.runtime_ref` keeps it: `url` is where a person opens it at the vendor. */
export interface Ref { kind: AdapterKind; id: string; url: string }

/** One reply of the agent's, for its lead thread. */
export interface Reply { id: string; text: string; model: string | null }

export interface Poll {
  /** `working`: its turn goes on; `idle`: it answered the last message and stopped; `failed`: the vendor gave up on it, `detail` says how. */
  run: "working" | "idle" | "failed";
  detail?: string;
  /** With `failed`: the account's credits or quota are what ended it, which holds for the whole runner. */
  spent_out?: boolean;
  /**
   * What it asked leave for beyond its access, by the vendor's ID for the ask: declined already, since nobody watches it
   * there. An ask is in a poll's `state` before it is declined, so that one whose answer was lost is still said.
   */
  declined?: { id: string; what: string }[];
  /** What it said since the last poll, in order, each once. */
  replies: Reply[];
  /** What the session has spent so far, in what the vendor counts (`unitOf`); null when the vendor does not say, or not yet: the loop judges which. */
  spend: number | null;
  state: Json;
}

/** `failed`: the vendor still has it, but it did not start and never will; `gone`: the vendor does not have it. */
export type MachineState = "running" | "paused" | "provisioning" | "failed" | "gone";

/** Computers the vendor keeps for us, one per thread. A name is ours, chosen before the call, so `find` finds what a crash lost. */
export interface Machines {
  find(name: string): Promise<string | null>;
  make(name: string, environment: string): Promise<string>;
  look(id: string): Promise<MachineState>;
  /** Start a paused one again: it may need a moment, which `look` shows. */
  wake(id: string): Promise<void>;
  /** Delete it; one already gone is no error. */
  drop(id: string): Promise<void>;
}

export interface Session { ref: Ref; state: Json }

/**
 * Every call throws a `VendorError` and nothing else for what the vendor answers. `mark` is a text of ours (a claim's or a
 * message's ID) that the message holds, so a message sent twice can be told from one never sent.
 */
export interface Adapter {
  kind: AdapterKind;
  /** Any call that needs the account's key and costs nothing. */
  check(): Promise<void>;
  machines?: Machines;
  /**
   * A new session, given `text`. Where that takes more than one call, `still` is asked before the one that sends the text:
   * when it says no, nothing is sent, what was made is ended, and there is no session. `secrets`: variables for this session
   * alone, and `limit`: the most it may ever spend, a whole number. Both only where the vendor has them (`sessionKeys`).
   */
  start(i: { run: RunnerRun; machine: string | null; text: string; mark: string; still: () => Promise<boolean>; secrets?: Record<string, string>; limit?: number | null }): Promise<Session | null>;
  /** Give it a message, also in the middle of a turn. */
  send(s: Session, text: string): Promise<Json>;
  /**
   * The session that was given a message with `mark`: `ref`'s, or without one any on `machine`. Null: the message never arrived.
   * `state` is what is kept of `ref`'s: what the agent said since then, before the message too, is still told by `poll`.
   */
  find(mark: string, at: { ref: Ref | null; state: Json; machine: string | null }): Promise<Session | null>;
  poll(s: Session): Promise<Poll>;
  /** What a session has spent so far, also one that was stopped; null when the vendor does not say. */
  spent(ref: Ref): Promise<number | null>;
  /** End it and its turn for good; one already gone or ended is no error. */
  stop(ref: Ref): Promise<void>;
}

/**
 * What a vendor's refusal means here. `refused`: the key; `no_credits`: the account; both hold for the whole runner.
 * `denied`: a key it knows may not do this, which `check` takes for the runner's and anything else for its own. `gone`:
 * the session or computer named is not there. `busy`: try again (a timeout, a rate limit, its own failure). `bad`: this
 * request, as it is, is never taken.
 */
export type VendorProblem = "refused" | "no_credits" | "denied" | "gone" | "busy" | "bad";

export class VendorError extends Error {
  constructor(public readonly problem: VendorProblem, message: string) {
    super(message);
  }
}

export const isVendor = (e: unknown, ...problems: VendorProblem[]): e is VendorError => e instanceof VendorError && problems.includes(e.problem);

/** `fn`, or `fallback` when what it names is gone. */
export async function unlessGone<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isVendor(e, "gone")) return fallback;
    throw e;
  }
}

/** How long one vendor call may take. */
export const CALL_MS = 30_000;

/** What an HTTP status means where a vendor follows the usual ones. */
export function problemOf(status: number): VendorProblem {
  if (status === 401) return "refused";
  if (status === 403) return "denied";
  if (status === 402) return "no_credits";
  if (status === 404 || status === 410) return "gone";
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500 ? "busy" : "bad";
}

/** A JSON call with a bearer key. Neither the key nor what is in `hide` reaches an error's text, whatever the vendor echoes. */
export async function callJson<T = Json>(base: string, key: string, method: string, path: string, body?: unknown, timeout = CALL_MS, hide: readonly string[] = []): Promise<T> {
  const clean = (s: string) => [key, ...hide].reduce((t, x) => t.replaceAll(x, "[key]"), s);
  let res: Response, text: string;
  try {
    res = await fetch(`${base}${path}`, {
      method, redirect: "error",
      headers: { authorization: `Bearer ${key}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeout),
    });
    text = (await res.text()).replaceAll("\0", "");
  } catch (e) {
    throw new VendorError("busy", clean(`${method} ${path}: no answer (${e instanceof Error ? e.message : String(e)})`));
  }
  if (!res.ok) throw new VendorError(problemOf(res.status), `${method} ${path}: HTTP ${res.status}${text ? `: ${clean(text).slice(0, 300)}` : ""}`);
  try {
    // Postgres stores no NUL, and a reply it refused would be read again for ever.
    return (text ? JSON.parse(text, (_, v) => (typeof v === "string" ? v.replaceAll("\0", "") : v)) : {}) as T;
  } catch {
    throw new VendorError("busy", `${method} ${path}: HTTP ${res.status} with an answer that is not JSON`);
  }
}
