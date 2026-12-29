// Devin (ADR 0028): sessions through its `/v3/organizations/{org}`, each on a computer of its own that sleeps when it is idle.
// Measured against the live API on 2026-12-22, and its reference as of 2026-12-28; nothing about Devin is outside this file
// but what a run may say (src/domain/runs.ts).
import { sha256 } from "../../domain/ids.ts";
import { callJson, isVendor, unlessGone, VendorError, type Adapter, type Json, type Poll, type Ref, type Reply } from "./adapter.ts";

const API = "https://api.devin.ai";

interface Info { session_id: string; url?: string; status?: string; status_detail?: string | null; acus_consumed?: number; tags?: string[] }
interface Message { event_id: string; source: string; message?: string }
interface Page<T> { items?: T[]; end_cursor?: string | null; has_next_page?: boolean }

/** Why a session sleeps when its account may spend nothing more: that holds for every session there. */
const ACCOUNT = ["out_of_credits", "out_of_quota", "no_quota_allocation", "payment_declined", "org_usage_limit_exceeded", "user_usage_limit_exceeded", "contract_expired"];
/** Why one sleeps that cannot go on by itself: the limit it was started with, or Devin's own failure. */
const STUCK = ["usage_limit_exceeded", "total_session_limit_exceeded", "error"];
/** What a running session says once its turn is over. */
const WAITING = ["waiting_for_user", "finished"];

/**
 * What the loop keeps of a session. `after`: the cursor of the page being read, null for the first; `seen`: the last message
 * read on it, since the last page has no cursor of its own. `sent`: how our last message begins, until it is seen in the
 * list, and `answered`: whether Devin wrote anything after it: right after a message a session still reads as waiting.
 * `quiet`: how many polls in a row found its turn over and nothing said. `ask`: the approval it waits for, kept before it
 * is `told` as declined; `asks` counts them, for their IDs.
 */
interface State { after: string | null; seen: string | null; sent: string | null; answered: boolean; quiet: number; ask: { id: string; what: string } | null; told: boolean; asks: number }
const NEW: State = { after: null, seen: null, sent: null, answered: false, quiet: 0, ask: null, told: false, asks: 0 };

/** The most messages Devin gives at once, and the pages one read takes at most: far more than a session says between two polls. */
const PAGE = 200;
const PAGES = 10;
/** The polls after which a turn that ended without a word is taken for over: a minute, at the loop's pace. */
const QUIET = 20;
/** How often a session whose start was not answered is looked for, and how long between: the list can be some seconds behind. */
const LOOKS = 3;
const LAG_MS = 5_000;

const spendOf = (i: Info): number | null => (typeof i.acus_consumed === "number" ? i.acus_consumed : null);
const headOf = (text: string) => text.split("\n", 1)[0]!.slice(0, 60);

/** The organization of each key asked about, by the hash of its address and key: a service user is of one, for good. */
const orgs = new Map<string, string>();

export function devin({ key, base_url, lag_ms = LAG_MS }: { key: string; base_url: string | null; lag_ms?: number }): Adapter {
  const base = base_url ?? API;
  const at = (id: string, rest = "") => `/sessions/${encodeURIComponent(id)}${rest}`;

  /** Who the key is. It answers any key it knows, so a 403 here is the key's. */
  async function self(): Promise<string> {
    const me = await callJson<{ org_id?: string | null }>(base, key, "GET", "/v3/self").catch((e) => {
      throw isVendor(e, "denied") ? new VendorError("refused", e.message) : e;
    });
    if (!me.org_id) throw new VendorError("denied", "this key belongs to no one organization: use a service user made in the organization");
    orgs.set(sha256(`${base} ${key}`), me.org_id);
    return me.org_id;
  }
  async function api<T = Json>(method: string, path: string, body?: unknown, hide: string[] = []): Promise<T> {
    const org = orgs.get(sha256(`${base} ${key}`)) ?? (await self());
    return callJson<T>(`${base}/v3/organizations/${encodeURIComponent(org)}`, key, method, path, body, undefined, hide);
  }
  const info = (id: string) => api<Info>("GET", at(id));

  /**
   * A call about one session. Devin answers 403 for a session that is gone, for one that this key may not do this to and for
   * a bad key, all alike: so the key is asked about, then the session.
   */
  async function of<T>(id: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      // "Devin session already exited": there, but it takes nothing any more.
      if (isVendor(e, "bad") && /already exited/i.test(e.message)) throw new VendorError("gone", e.message);
      if (!isVendor(e, "denied")) throw e;
      await self();
      if (await info(id).then(() => true, (x) => (isVendor(x, "denied", "gone") ? false : Promise.reject(x)))) throw e;
      throw new VendorError("gone", e.message);
    }
  }

  const page = (id: string, after: string | null) =>
    of(id, () => api<Page<Message>>("GET", at(id, `/messages?${new URLSearchParams({ first: String(PAGE), ...(after ? { after } : {}) })}`)));

  /** What was said since `st`, oldest first, which is moved past it. */
  async function read(id: string, st: State): Promise<Message[]> {
    const out: Message[] = [];
    for (let n = 0; n < PAGES; n++) {
      const p = await page(id, st.after), items = p.items ?? [];
      out.push(...items.slice(items.findIndex((m) => m.event_id === st.seen) + 1));
      st.seen = items.at(-1)?.event_id ?? st.seen;
      if (!p.has_next_page || !p.end_cursor) break;
      Object.assign(st, { after: p.end_cursor, seen: null });
    }
    return out;
  }

  /** `st` once another message of ours is on its way: an approval that was told as declined is over with it. */
  const given = (st: State, sent: string): State => ({ ...st, sent, answered: false, quiet: 0, ...(st.told ? { ask: null, told: false } : {}) });
  const refTo = (s: Info): Ref => ({ kind: "devin", id: s.session_id, url: s.url?.startsWith("https://") ? s.url : `https://app.devin.ai/sessions/${encodeURIComponent(s.session_id)}` });

  return {
    kind: "devin",
    check: async () => void (await self()),
    async start({ run, text, mark, still, secrets = {}, limit }) {
      if (!(await still())) return null;
      const s = await api<Info>("POST", "/sessions", {
        prompt: text, title: `Mue ${mark}`, tags: ["mue", mark], devin_mode: run.mode,
        ...(run.environment === undefined ? {} : { repos: [run.environment] }),
        ...(Object.keys(secrets).length ? { session_secrets: Object.entries(secrets).map(([k, value]) => ({ key: k, value, sensitive: true })) } : {}),
        ...(limit == null ? {} : { max_acu_limit: limit }),
      }, Object.values(secrets));
      return { ref: refTo(s), state: { ...NEW } };
    },
    async send({ ref, state }, text) {
      await of(ref.id, () => api("POST", at(ref.id, "/messages"), { message: text }));
      return { ...given({ ...NEW, ...state }, headOf(text)) };
    },
    async find(mark, { ref, state }) {
      if (!ref) {
        // Its start is one call, and tags it with the ID in the mark.
        const tag = /\b[a-z]{2}_[a-z0-9]+/.exec(mark)?.[0] ?? mark;
        for (let n = 0; n < LOOKS; n++) {
          if (n) await Bun.sleep(lag_ms);
          const s = (await api<Page<Info>>("GET", `/sessions?${new URLSearchParams({ tags: tag, first: "20" })}`)).items?.find((x) => x.tags?.includes(tag));
          if (s) return { ref: refTo(s), state: { ...NEW } };
        }
        return null;
      }
      const st: State = { ...NEW, ...state };
      // Read on from just before it, so what it was answered is still told, or from where reading stopped when that is earlier.
      let from: Pick<State, "after" | "seen"> | null = null, before: string | null = null;
      for (let after: string | null = null, n = 0; n < PAGES; n++) {
        const p: Page<Message> = await unlessGone(() => page(ref.id, after), {}), items = p.items ?? [];
        for (let i = 0; i < items.length; i++) {
          const here = { after, seen: items[i - 1]?.event_id ?? null };
          if (st.seen === null ? here.after === st.after && !i : before === st.seen) from = here;
          before = items[i]!.event_id;
          if (items[i]!.source === "user" && items[i]!.message?.includes(mark)) return { ref, state: { ...given(st, mark), ...(from ?? here) } };
        }
        if (!p.has_next_page || !p.end_cursor) break;
        after = p.end_cursor;
      }
      return null;
    },
    async poll({ ref, state }): Promise<Poll> {
      const st: State = { ...NEW, ...state };
      const s = await of(ref.id, () => info(ref.id)), detail = s.status_detail ?? "";
      const fresh = await read(ref.id, st), replies: Reply[] = [];
      for (const m of fresh) {
        if (m.source === "user") {
          if (st.sent !== null && m.message?.includes(st.sent)) st.sent = null;
        } else if (m.source === "devin") {
          if (st.sent === null) st.answered = true;
          if (m.message?.trim()) replies.push({ id: m.event_id, text: m.message.trim(), model: null });
        }
      }
      const as = (run: Poll["run"], more: Partial<Poll> = {}): Poll => ({ run, replies, spend: spendOf(s), ...more, state: { ...st } });
      if (s.status === "exit") return as("failed", { detail: "its session was ended at Devin" });
      if (s.status === "error") return as("failed", { detail: `Devin ended the session with an error${detail ? ` (${detail})` : ""}` });
      if (s.status === "suspended" && ACCOUNT.includes(detail)) return as("failed", { detail: `Devin stopped the session: ${detail}`, spent_out: true });
      if (s.status === "suspended" && STUCK.includes(detail)) return as("failed", { detail: detail === "error" ? "Devin stopped the session with an error" : `Devin stopped the session at a limit on what it may spend (${detail})` });
      // Nothing in its API answers an approval, so Mue's next message, which says it was declined, is what ends the wait.
      if (st.ask && !st.told) {
        st.told = true;
        return as("working", { declined: [st.ask] });
      }
      if (!st.ask && st.sent === null && s.status === "running" && detail === "waiting_for_approval") st.ask = { id: `${ref.id}-ask-${++st.asks}`, what: (replies.at(-1)?.text ?? "").slice(0, 500).toWellFormed() };
      const over = s.status === "suspended" || (s.status === "running" && WAITING.includes(detail));
      st.quiet = over && !st.answered && !fresh.length ? st.quiet + 1 : 0;
      // Over, and nothing new since the last poll: a turn that speaks between the two reads is never taken for over.
      return as(over && !fresh.length && (st.answered || st.quiet >= QUIET) ? "idle" : "working");
    },
    spent: async (ref) => spendOf(await of(ref.id, () => info(ref.id))),
    stop: async (ref) => void (await unlessGone(() => of(ref.id, () => api("DELETE", at(ref.id, "?archive=false"))), {})),
  };
}
