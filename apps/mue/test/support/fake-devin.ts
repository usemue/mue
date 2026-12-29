// Devin's v3 API as measured on 2026-12-22, as far as Mue uses it: messages oldest first with no cursor on the last page, 403
// for a session that is gone as for a bad key, 400 for one that already exited, whole numbers alone as a limit, and a message
// alone wakes a session that sleeps. What its reference adds: the list of sessions, a limit reached, and an approval awaited.
interface Msg { event_id: string; source: "user" | "devin"; message: string; created_at: number }
export interface DevinSession { id: string; body: Record<string, any>; status: string; detail: string | null; acus: number; messages: Msg[] }

const MODES = ["normal", "fast", "fusion", "ultra"];

export class FakeDevin {
  key = "cog_good";
  sessions = new Map<string, DevinSession>();
  calls: string[] = [];
  /** Answer the next matching calls with this status, or do them and lose the answer. */
  faults: { match: RegExp; status?: number; lost?: boolean; times: number }[] = [];
  /** How many of the next lists of sessions are still without the newest. */
  behind = 0;
  /** The key's role may read sessions and not write to them. */
  readOnly = false;
  private n = 0;
  private readonly server = Bun.serve({ port: 0, fetch: (req) => this.answer(req) });
  get url(): string { return `http://127.0.0.1:${this.server.port}`; }
  close(): void { void this.server.stop(true); }

  live(): DevinSession[] { return [...this.sessions.values()].filter((s) => s.status !== "exit"); }
  heard(s: DevinSession): string[] { return s.messages.filter((m) => m.source === "user").map((m) => m.message); }
  secret(s: DevinSession): string { return s.body["session_secrets"][0].value; }
  private add(s: DevinSession, source: Msg["source"], message: string): void { s.messages.push({ event_id: `ev-${++this.n}`, source, message, created_at: this.n }); }
  say(s: DevinSession, text: string): void { this.add(s, "devin", text); }
  finish(s: DevinSession, acus = 0.06): void { Object.assign(s, { status: "running", detail: "waiting_for_user" }); this.spend(s, acus); }
  /** Devin holds the limit itself: a session that reaches it stops there. */
  spend(s: DevinSession, acus: number): void {
    const max = s.body["max_acu_limit"] ?? Infinity;
    s.acus = Math.min(max, s.acus + acus);
    if (s.acus >= max) Object.assign(s, { status: "suspended", detail: "usage_limit_exceeded" });
  }
  sleep(): void { for (const s of this.live()) if (s.detail === "waiting_for_user") Object.assign(s, { status: "suspended", detail: "inactivity" }); }
  /** The agent wants to do something that Devin's safe mode asks a person about. */
  askFor(s: DevinSession, what: string): void { this.say(s, what); Object.assign(s, { status: "running", detail: "waiting_for_approval" }); }

  private async answer(req: Request): Promise<Response> {
    const url = new URL(req.url), line = `${req.method} ${url.pathname.replace("/v3/organizations/org-1", "")}`;
    this.calls.push(line);
    const fault = this.faults.find((f) => f.times > 0 && f.match.test(line));
    if (fault) fault.times--;
    if (fault?.status) return Response.json({ detail: "no" }, { status: fault.status });
    const no = (detail: string, status = 403) => Response.json({ detail, status }, { status });
    if (req.headers.get("authorization") !== `Bearer ${this.key}`) return no("Unauthorized");
    if (url.pathname === "/v3/self") return Response.json({ principal_type: "service_user", service_user_id: "su-1", service_user_name: "mue", org_id: "org-1" });
    if (!url.pathname.startsWith("/v3/organizations/org-1/")) return no("Unauthorized");
    const body = req.method === "POST" ? ((await req.json()) as Record<string, any>) : {};
    const res = this.route(req.method, line.split("/").slice(2).map(decodeURIComponent), body, url.searchParams, no);
    return fault?.lost ? new Response("lost", { status: 502 }) : res;
  }

  private route(method: string, [id, sub]: string[], body: Record<string, any>, q: URLSearchParams, no: (detail: string, status?: number) => Response): Response {
    const show = (s: DevinSession) => ({ session_id: s.id, url: `https://app.devin.ai/sessions/${s.id}`, status: s.status, status_detail: s.detail, acus_consumed: s.acus, tags: s.body["tags"] ?? [] });
    if (method !== "GET" && this.readOnly) return no("Unauthorized");
    if (!id && method === "POST") {
      // Its 422 repeats what it was given.
      if (body["devin_mode"] !== undefined && !MODES.includes(body["devin_mode"])) return Response.json({ detail: `devin_mode ${body["devin_mode"]} is not available: ${MODES.join(", ")}`, errors: [{ input: body["session_secrets"] }] }, { status: 422 });
      if (body["max_acu_limit"] !== undefined && !Number.isInteger(body["max_acu_limit"])) return no("max_acu_limit: Input should be a valid integer", 422);
      const s: DevinSession = { id: `devin-${++this.n}`, body, status: "new", detail: null, acus: 0, messages: [] };
      this.sessions.set(s.id, s);
      this.add(s, "user", body["prompt"]);
      return Response.json(show(s));
    }
    if (!id) {
      const all = [...this.sessions.values()].filter((s) => q.getAll("tags").every((t) => s.body["tags"]?.includes(t)));
      return Response.json({ items: (this.behind > 0 && this.behind-- ? all.slice(0, -1) : all).map(show), end_cursor: null, has_next_page: false });
    }
    const s = this.sessions.get(id);
    if (!s) return no("Unauthorized");
    if (sub === "messages" && method === "GET") {
      const first = Number(q.get("first") ?? 100), after = q.get("after"), from = after === null ? 0 : s.messages.findIndex((m) => m.event_id === after) + 1;
      const items = s.messages.slice(from, from + first), more = from + first < s.messages.length;
      return Response.json({ items, end_cursor: more ? items.at(-1)!.event_id : null, has_next_page: more });
    }
    if (method !== "GET" && s.status === "exit") return no("Devin session already exited", 400);
    if (method === "DELETE") Object.assign(s, { status: "exit", detail: null });
    if (sub === "messages") {
      this.add(s, "user", body["message"]);
      Object.assign(s, { status: s.status === "suspended" ? "claimed" : "running", detail: s.status === "suspended" ? null : "working" });
    }
    return Response.json(show(s));
  }
}
