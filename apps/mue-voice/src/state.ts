// The relay's own durable state, one JSON file (0600) in MUE_VOICE_HOME. Mue keeps the news; the relay keeps only
// what it has read aloud (the "briefed up to" cursor), the walk window and its calls, so a restart loses nothing.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** One server's "briefed up to" cursor. */
export interface Cursor { threads: Record<string, string>; asks: string[] }

/** A server's cursor, made empty the first time (own keys only: a server may be named `constructor`). */
export function cursorOf(state: State, server: string): Cursor {
  if (!Object.hasOwn(state.cursor, server)) state.cursor[server] = { threads: {}, asks: [] };
  return state.cursor[server]!;
}

export interface State {
  /** Outbound calls are on until then (ms since epoch); null: Mue never rings. */
  walkUntil: number | null;
  /** What was read aloud, per Mue server (by name): per lead thread the newest message read, and the asks read. */
  cursor: Record<string, Cursor>;
  watcher: {
    /** When unread news was first seen in this window: the batch starts there. */
    pendingSince: number | null;
    /** When the last answered call started: the gap is counted from there. */
    lastCallAt: number | null;
    /** The outbound call placed last, until its post-call webhook shows the member spoke (answered) or it is missed. */
    ringing: { session: string; conversationId: string | null; at: number } | null;
    /** Missed calls in a row; the next retry; given up after the last retry until the member calls or sets a walk. */
    missed: number;
    retryAt: number | null;
    gaveUp: boolean;
  };
  /**
   * Wrong PINs: when each recent one was given, since when calls in are refused (null: they are on), and the lock's
   * alert while it still has to reach Mue (its idempotency key; null once Mue has it).
   */
  pin: { failures: number[]; lockedAt: number | null; alertPending: string | null };
}

export const emptyState = (): State => ({
  walkUntil: null,
  cursor: {},
  watcher: { pendingSince: null, lastCallAt: null, ringing: null, missed: 0, retryAt: null, gaveUp: false },
  pin: { failures: [], lockedAt: null, alertPending: null },
});

export interface Store {
  state: State;
  save(): void;
}

/** A state file under `home`; written whole and renamed, so a crash leaves the old or the new file. */
export function fileStore(home: string): Store {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = `${home}/state.json`;
  const loaded = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Partial<State>) : {};
  const base = emptyState();
  const state: State = { ...base, ...loaded, cursor: { ...base.cursor, ...loaded.cursor }, watcher: { ...base.watcher, ...loaded.watcher }, pin: { ...base.pin, ...loaded.pin } };
  return {
    state,
    save() {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    },
  };
}

export function memoryStore(): Store {
  return { state: emptyState(), save() {} };
}
