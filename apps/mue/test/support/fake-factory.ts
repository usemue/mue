// Factory's `/api/v0` as measured on 2026-12-26, as far as Mue uses it: what it refuses, that a message alone wakes a paused
// computer, that a declined approval ends the turn without a word, and that a model it does not have is taken in silence.
interface Msg { id: string; role: string; content: object[]; seq: number; modelId?: string; visibility?: string }
interface Sess { id: string; computer: string; settings: Record<string, any>; status: string; credits: number; messages: Msg[]; ask: { requestId: string; type: string; toolUses: object[] } | null; archived: boolean }
interface Computer { id: string; name: string; status: string; providerStatus: string | null; environment: string }

export class FakeFactory {
  key = "fk-good";
  computers = new Map<string, Computer>();
  sessions = new Map<string, Sess>();
  calls: string[] = [];
  /** Answer the next matching calls with this status, or never (`hang`), or do it and lose the answer (`lost`), or do it only once `held` is over. */
  faults: { match: RegExp; status?: number; hang?: boolean; held?: Promise<void>; lost?: boolean; times: number }[] = [];
  /** New computers stay `provisioning` until `ready()`. */
  slow = false;
  /** New computers never start, and say so in one of the two ways. */
  broken: "error" | "failed" | null = null;
  /** The organization does not show what a session spends. */
  hidden = false;
  /** A session says what it spent only once it has spent some, as Factory's reference has it. */
  late = false;
  private n = 0;
  private readonly server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (req) => this.answer(req) });
  get url(): string { return `http://127.0.0.1:${this.server.port}/api/v0`; }
  close(): void { void this.server.stop(true); }

  ready(): void { for (const c of this.computers.values()) if (c.status === "provisioning") Object.assign(c, { status: "active", providerStatus: "running" }); }
  pause(): void { for (const c of this.computers.values()) c.providerStatus = "paused"; }
  live(): Sess[] { return [...this.sessions.values()].filter((s) => !s.archived); }
  heard(s: Sess): string[] { return s.messages.filter((m) => m.role === "user").map((m) => (m.content[0] as { text: string }).text); }
  add(s: Sess, role: string, content: object[], extra: Partial<Msg> = {}): void { s.messages.push({ id: `msg-${++this.n}`, role, content, seq: s.messages.length, ...extra }); }
  say(s: Sess, text: string, model = s.settings["model"] as string): void { this.add(s, "assistant", [{ type: "text", text }], { modelId: model }); }
  finish(s: Sess, credits = 5000): void { s.status = "idle"; s.credits += credits; }
  /** The agent runs a command its access does not cover. */
  askFor(s: Sess, command: string): void { s.ask = { requestId: `ask-${++this.n}`, type: "permission", toolUses: [{ toolUse: { name: "Execute", input: { command } } }] }; }

  private async answer(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace("/api/v0", ""), line = `${req.method} ${path}`;
    this.calls.push(line);
    const fault = this.faults.find((f) => f.times > 0 && f.match.test(line));
    if (fault) fault.times--;
    if (fault?.hang) await new Promise(() => {});
    if (fault?.held) await fault.held;
    if (fault?.status) return Response.json({ detail: `no ${this.key}`, status: fault.status }, { status: fault.status });
    if (req.headers.get("authorization") !== `Bearer ${this.key}`) return Response.json({ detail: "Api key not found or deleted", status: 401 }, { status: 401 });
    const body = req.method === "GET" || req.method === "DELETE" ? {} : ((await req.json()) as Record<string, any>);
    const res = this.route(req.method, path.split("/").slice(1).map(decodeURIComponent), body, url.searchParams);
    return fault?.lost ? new Response("lost", { status: 502 }) : res;
  }

  private route(method: string, [kind, id, sub, sub2]: string[], body: Record<string, any>, q: URLSearchParams): Response {
    const no = (detail: string, status = 404) => Response.json({ detail, status }, { status });
    if (kind === "environments") return Response.json({ environments: [{ id: "env-1", name: "droid-environment", status: "ready" }] });
    if (kind === "computers") {
      if (method === "POST" && !id) {
        const c: Computer = { id: `pc-${++this.n}`, name: body["name"], environment: body["source"].environmentId, status: this.slow ? "provisioning" : "active", providerStatus: this.slow ? null : "running" };
        if (this.broken === "error") c.status = "error";
        if (this.broken === "failed") c.providerStatus = "failed";
        this.computers.set(c.id, c);
        return Response.json(c, { status: 201 });
      }
      const c = id === "name" ? [...this.computers.values()].find((x) => x.name === sub) : this.computers.get(id ?? "");
      if (!c) return no("Computer not found");
      if (method === "DELETE") this.computers.delete(c.id);
      if (sub === "restart" && c.providerStatus === "paused") c.providerStatus = "running";
      return Response.json(c);
    }
    if (method === "POST" && !id) {
      if (!this.computers.has(body["computerId"])) return no("Computer not found");
      const s: Sess = { id: `se-${++this.n}`, computer: body["computerId"], settings: body["sessionSettings"] ?? {}, status: "idle", credits: 0, messages: [], ask: null, archived: false };
      this.sessions.set(s.id, s);
      return Response.json({ sessionId: s.id, status: "idle", computerId: s.computer }, { status: 201 });
    }
    if (!id) return Response.json({ sessions: this.live().filter((s) => s.computer === q.get("computerId")).toReversed().map((s) => ({ sessionId: s.id, status: "idle" })) });
    const s = this.sessions.get(id);
    if (!s) return no("Session not found");
    // A session outlives its computer: it can be read, and nothing that needs the computer answers.
    const pc = this.computers.get(s.computer);
    if (!pc && method === "POST") return no("Failed to connect to session daemon", 503);
    if (sub === "messages" && method === "POST") {
      pc!.providerStatus = "running";
      this.add(s, "user", [{ type: "text", text: "<system-reminder>" }], { id: `context-${this.n}`, visibility: "llm_only" });
      this.add(s, "user", [{ type: "text", text: body["text"] }]);
      s.status = "running";
      return Response.json({ messageId: s.messages.at(-1)!.id, status: "pending" });
    }
    if (sub === "messages") {
      const limit = Number(q.get("limit") ?? 20), from = Number(q.get("cursor") ?? 0), all = s.messages.toReversed();
      const more = from + limit < all.length;
      return Response.json({ messages: all.slice(from, from + limit), pagination: { hasMore: more, nextCursor: more ? String(from + limit) : null } });
    }
    if (sub === "elicitations" && method === "GET") return Response.json({ elicitations: s.ask ? [s.ask] : [] });
    if (sub === "elicitations") {
      if (s.ask?.requestId !== sub2) return no("Not a pending permission prompt", 409);
      s.ask = null;
      this.add(s, "tool", [{ type: "tool_result", content: "Tool execution cancelled by user" }]);
      s.status = "idle";
      return Response.json({ requestId: sub2 });
    }
    if (sub === "interrupt") s.status = "idle";
    if (method === "PATCH" && body["sessionSettings"]?.archivedAt) s.archived = true;
    return Response.json({ sessionId: s.id, status: s.status, ...(this.hidden || (this.late && !s.credits) ? {} : { factoryCredits: s.credits }) });
  }
}
