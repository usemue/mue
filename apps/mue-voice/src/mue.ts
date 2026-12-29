// The relay is an ordinary Mue client (like the CLI): the member's own CLI session, device `voice`, and only
// existing routes. Leads trust its posts because they are the member's (ADR 0009, I4); revoking the session stops it.

export class MueError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** The server could not be reached at all (no answer, refused, DNS): `url` is the server's base URL. */
export class MueUnreachable extends Error {
  constructor(readonly url: string, cause: unknown) {
    super(`${url}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

export interface Me { id: string; handle: string }
export interface Project { slug: string; title: string; owner_id: string | null; lead: string | null; lead_thread: string | null }
export interface Ask {
  id: string; thread_id: string | null; body: string; pattern: string; options: string[] | null;
  blocking: boolean; title: string | null; created_at: string;
  /** What answering does beyond recording the answer (`config.merge` applies a configuration draft); null for none. */
  action: { type?: string } | null;
}
/** An open live preview the member sees (Mue's ADR 0022). `title` and `notes_md` are an agent's text; `can_open`: live, and theirs to open. */
export interface Preview { id: string; title: string | null; thread_title: string | null; agent: string; notes_md: string | null; can_open: boolean }
export interface NeedsMe { decide: Ask[]; review: Ask[]; fyi: Ask[] }
export interface Message { id: string; author_id: string | null; kind: string; body: string; created_at: string; author: { handle?: string; name?: string } | null }
/** One page of a thread (at most 200 messages, oldest first); `older` pages back, null at the start. */
export interface Thread { thread: { id: string; title: string }; messages: Message[]; older: string | null }

/**
 * Above every message ID (`ms_` + a ULID; `z` is the last letter of its alphabet). Reading a thread with `before`
 * set is paging, which Mue does not count as a read: the member's unread marks on the web stay as they are.
 */
export const NEWEST = `ms_${"z".repeat(26)}`;

/** How long a Mue request may take, answer included, before its server counts as unreachable. */
export const MUE_TIMEOUT_MS = 10_000;

export class Mue {
  constructor(
    readonly server: string,
    readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs = MUE_TIMEOUT_MS,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, key?: string): Promise<T> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetcher(`${this.server}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      // Refused, reset, or no answer in time (a server that hangs must not hold up the others).
      throw new MueUnreachable(this.server, e);
    }
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {}
    if (!res.ok) throw new MueError(res.status, String(json["code"] ?? "error"), String(json["message"] ?? json["detail"] ?? res.statusText));
    return json as T;
  }

  async me(): Promise<Me> {
    const r = await this.call<{ member: { id: string; handle: string } }>("GET", "/v1/me");
    return { id: r.member.id, handle: r.member.handle };
  }
  projects = () => this.call<Project[]>("GET", "/v1/projects");
  previews = () => this.call<{ previews: Preview[] }>("GET", "/v1/previews").then((r) => r.previews);
  needsMe = () => this.call<NeedsMe>("GET", "/v1/needs-me");
  thread = (id: string) => this.call<Thread>("GET", `/v1/threads/${encodeURIComponent(id)}`);
  /** The page of messages before `before` (NEWEST: the latest page), without moving the member's read cursor. */
  page = (id: string, before = NEWEST) => this.call<Thread>("GET", `/v1/threads/${encodeURIComponent(id)}?before=${encodeURIComponent(before)}`);
  post = (channel: string, title: string, body: string, key?: string) => this.call<{ id: string }>("POST", `/v1/channels/${encodeURIComponent(channel)}/threads`, { title, body }, key);
  lead = (slug: string, body: string, key?: string) => this.call<{ thread: string; message: string }>("POST", `/v1/projects/${encodeURIComponent(slug)}/lead`, { body }, key);
  answer = (askId: string, answer: string, key: string) => this.call<{ state?: string | null; applied?: string }>("POST", `/v1/asks/${encodeURIComponent(askId)}/answer`, { answer }, key);
}
