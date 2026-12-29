// Factory (ADR 0028): Droid sessions through its `/api/v0`, each on a computer of its lead's own that Factory pauses when
// it is idle. Measured against the live API on 2026-12-26; nothing about Factory is outside this file.
import { callJson, isVendor, unlessGone, type Adapter, type Json, type MachineState, type Ref, type Reply, type RunnerRun } from "./adapter.ts";

const API = "https://api.factory.ai/api/v0";
/** Where a person opens a session: the web app's own route. */
const APP = "https://app.factory.ai/sessions/";

/** Factory's autonomy for each of Mue's runtime modes. */
const AUTONOMY: Record<string, "off" | "low" | "medium" | "high"> = { "approval-required": "off", "auto-accept-edits": "low", auto: "medium", "full-access": "high" };

interface Message {
  id: string;
  role: string;
  content?: { type: string; text?: string }[];
  modelId?: string | null;
  visibility?: string | null;
  createdAt?: number;
  /** Its place in the conversation, from 0. */
  seq?: number;
}

/**
 * What the loop keeps of a session. `seen`: the last message read. `sent`: our last message's ID, `sentAt` its place once
 * it was seen there, `answered` whether the agent said anything after it: right after a message a session still reads idle.
 * `asks`: what it waits on leave for, kept before that is declined, so it is told also when the answer to that is lost.
 */
interface Ask { id: string; what: string }
interface State { seen: number; sent: string | null; sentAt: number | null; answered: boolean; asks: Ask[] }
const NEW: State = { seen: -1, sent: null, sentAt: null, answered: false, asks: [] };
/** Factory's own form of an ask: an approval, or a question. */
interface Elicitation { type: string; requestId: string; toolUses?: { toolUse?: { name?: string; input?: { command?: unknown } } }[]; questions?: { question?: string }[] }
interface Info { status?: string; factoryCredits?: number }
/** Null: nothing is reported yet (Factory says the field "appears on sessions that have reported usage"), or the organization turned it off. */
const creditsOf = (i: Info): number | null => (typeof i.factoryCredits === "number" ? i.factoryCredits : null);
const place = (m: Message) => m.seq ?? m.createdAt ?? 0;
const textOf = (m: Message) => (m.content ?? []).filter((p) => p.type === "text" && p.text).map((p) => p.text!).join("\n\n").trim();

/** Messages Factory writes for its own use, by ID. */
const INTERNAL = /^(__internal__|context-|repl-tool-)/;
/** What an agent's message says to people: null for its tool calls, its thinking and Factory's own. */
export function said(m: Message): string | null {
  if (m.role !== "assistant" || INTERNAL.test(m.id) || m.visibility === "user_only" || m.visibility === "llm_only") return null;
  if ((m.content ?? []).some((p) => p.type === "tool_use")) return null;
  return textOf(m) || null;
}

const PAGE = 100;
/** The pages one read takes at most, the newest: far more than a session says between two polls. */
const PAGES = 10;

export function factory(o: { key: string; base_url?: string | null }): Adapter {
  const api = <T = Json>(method: string, path: string, body?: unknown) => callJson<T>(o.base_url ?? API, o.key, method, path, body);
  const at = (kind: "sessions" | "computers", id: string, rest = "") => `/${kind}/${encodeURIComponent(id)}${rest}`;
  const refTo = (id: string): Ref => ({ kind: "factory", id, url: `${APP}${encodeURIComponent(id)}` });

  /** The session's messages after `seen`, oldest first. The API gives the newest first. */
  async function after(id: string, seen: number): Promise<Message[]> {
    const out: Message[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < PAGES; page++) {
      const q: string = new URLSearchParams({ limit: String(PAGE), ...(cursor ? { cursor } : {}) }).toString();
      const r = await api<{ messages?: Message[]; pagination?: { nextCursor?: string | null; hasMore?: boolean } }>("GET", at("sessions", id, `/messages?${q}`));
      const list = r.messages ?? [];
      out.push(...list.filter((m) => place(m) > seen));
      cursor = r.pagination?.hasMore ? r.pagination.nextCursor ?? null : null;
      if (!cursor || list.some((m) => place(m) <= seen)) break;
    }
    return out.sort((a, b) => place(a) - place(b));
  }

  const give = async (id: string, state: State, text: string): Promise<Json> => {
    const m = await api<{ messageId: string }>("POST", at("sessions", id, "/messages"), { text });
    return { ...state, sent: m.messageId, sentAt: null, answered: false } satisfies State;
  };

  const whatOf = (e: Elicitation) => (e.type === "permission"
    ? (e.toolUses ?? []).map((t) => (typeof t.toolUse?.input?.command === "string" ? t.toolUse.input.command : t.toolUse?.name ?? "a tool")).join("; ")
    : (e.questions ?? []).map((q) => q.question ?? "").join(" ")).slice(0, 500).toWellFormed();

  /**
   * The approvals and questions the session waits on, declined: nobody watches it there. The poll that first sees them only
   * keeps them in `st`; the next declines them. That ends the agent's turn without a word (measured), so the caller tells it
   * what was declined. One kept that is not open any more counts as declined too: the answer to that was lost.
   */
  async function decline(id: string, st: State, waits: boolean): Promise<Ask[]> {
    const list = waits ? (await api<{ elicitations?: Elicitation[] }>("GET", at("sessions", id, "/elicitations"))).elicitations ?? [] : [];
    const kept = st.asks;
    let over = kept.some((k) => !list.some((e) => e.requestId === k.id));
    for (const e of list.filter((x) => kept.some((k) => k.id === x.requestId))) {
      try {
        await api("POST", at("sessions", id, `/elicitations/${encodeURIComponent(e.requestId)}`), e.type === "permission" ? { selectedOption: "cancel" } : { cancelled: true });
        over = true;
      } catch (x) {
        if (!isVendor(x, "gone", "busy")) throw x; // the next poll sees whether it was taken
      }
    }
    st.asks = list.filter((e) => !over || !kept.some((k) => k.id === e.requestId)).map((e) => ({ id: e.requestId, what: whatOf(e) }));
    return over ? kept : [];
  }

  return {
    kind: "factory",
    check: async () => void (await api("GET", "/environments")),
    machines: {
      find: async (name) => (await unlessGone(() => api<{ id?: string }>("GET", `/computers/name/${encodeURIComponent(name)}`), null))?.id ?? null,
      make: async (name, environmentId) => (await api<{ id: string }>("POST", "/computers", { name, source: { kind: "environment", environmentId, isListed: false, keepWhenIdle: false } })).id,
      async look(id): Promise<MachineState> {
        const c = await unlessGone(() => api<{ status?: string; providerStatus?: string | null }>("GET", at("computers", id)), null);
        if (!c || ["terminating", "terminated"].includes(c.providerStatus ?? "")) return "gone";
        if (c.status === "error" || c.providerStatus === "failed") return "failed";
        if (c.providerStatus === "paused") return "paused";
        return c.status === "active" && (c.providerStatus ?? "running") === "running" ? "running" : "provisioning";
      },
      wake: async (id) => void (await api("POST", at("computers", id, "/restart"), { mode: "resume" })),
      drop: async (id) => void (await unlessGone(() => api("DELETE", at("computers", id)), {})),
    },
    async start({ run, machine, text, mark, still }) {
      const s = await api<{ sessionId: string }>("POST", "/sessions", { computerId: machine, blockOnStartupLoad: true, sessionSettings: settings(run, mark) });
      const ref = refTo(s.sessionId);
      try {
        if (await still()) return { ref, state: await give(ref.id, NEW, text) };
      } catch (e) {
        // Not left idle beside the one the next try makes. The message may still have arrived: `find` looks at it too.
        if (!isVendor(e, "busy")) await this.stop(ref).catch(() => {});
        throw e;
      }
      await this.stop(ref);
      return null;
    },
    send: ({ ref, state }, text) => give(ref.id, { ...NEW, ...state }, text),
    async find(mark, { ref, state, machine }) {
      const ids = ref ? [ref.id] : !machine ? []
        : (await unlessGone(() => api<{ sessions?: { sessionId: string }[] }>("GET", `/sessions?limit=20&computerId=${encodeURIComponent(machine)}`), {})).sessions?.map((s) => s.sessionId) ?? [];
      for (const id of ids) {
        const list = await unlessGone(() => after(id, -1), []);
        const m = list.findLast((x) => x.role === "user" && !INTERNAL.test(x.id) && textOf(x).includes(mark));
        // Read on from just before it, so what it was answered is still told, or from where reading stopped when that is earlier.
        const st: State = { ...NEW, ...state };
        if (m) return { ref: refTo(id), state: { ...st, seen: Math.min(ref ? st.seen : Infinity, place(m) - 1), sent: m.id, sentAt: null, answered: false } satisfies State as unknown as Json };
      }
      return null;
    },
    async poll({ ref, state }) {
      const st: State = { ...NEW, ...state };
      const info = await api<Info>("GET", at("sessions", ref.id));
      const replies: Reply[] = [];
      const fresh = await after(ref.id, st.seen);
      for (const m of fresh) {
        if (m.id === st.sent) st.sentAt = place(m);
        else if (m.role === "assistant" && st.sentAt !== null) st.answered = true;
        const text = said(m);
        if (text) replies.push({ id: m.id, text, model: m.modelId ?? null });
        st.seen = Math.max(st.seen, place(m));
      }
      // Idle, and nothing new since the last poll: a turn that starts or speaks between the two reads is never taken for over.
      const idle = info.status === "idle" && !fresh.length;
      const declined = await decline(ref.id, st, info.status !== "idle");
      return { run: idle && st.answered && !declined.length ? "idle" : "working", replies, ...(declined.length ? { declined } : {}), spend: creditsOf(info), state: { ...st } };
    },
    spent: async (ref) => creditsOf(await api<Info>("GET", at("sessions", ref.id))),
    async stop(ref) {
      await unlessGone(() => api("POST", at("sessions", ref.id, "/interrupt"), {}), {});
      await unlessGone(() => api("PATCH", at("sessions", ref.id), { sessionSettings: { archivedAt: new Date().toISOString() } }), {});
    },
  } satisfies Adapter & ThisType<Adapter>;
}

/** `mark` as a tag too: a person looking for a wake's session finds it by that. */
const settings = (r: RunnerRun, mark: string) => ({
  model: r.model, ...(r.effort === "default" ? {} : { reasoningEffort: r.effort }), interactionMode: "auto", autonomyLevel: AUTONOMY[r.runtime_mode] ?? "off",
  tags: [{ name: "mue", metadata: { wake: mark } }],
});
