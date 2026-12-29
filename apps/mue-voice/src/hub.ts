// The hub's view of several Mue servers: one client per server (the member's CLI session there, device `voice`), the
// news merged across them, project names qualified where two servers clash, and the checks every way of answering
// an ask goes through (the phone line's confirm and the walk API's confirm alike).
import { type Ask, type Me, Mue, MueError, type NeedsMe, type Preview, type Project } from "./mue.ts";
import { type Item, leadProjects, news, type Source } from "./news.ts";
import { cursorOf, type Store } from "./state.ts";

export class HubServer implements Source {
  private meP: Promise<Me> | null = null;
  constructor(readonly name: string, readonly mue: Mue) {}

  me(): Promise<Me> {
    this.meP ??= this.mue.me().catch((e) => {
      this.meP = null;
      throw e;
    });
    return this.meP;
  }
}

/** A project with a lead, on one server; `name` is its slug, or `server/slug` when another server has that slug too. */
export interface HubProject { server: string; name: string; project: Project }
export interface HubAsk { server: string; ask: Ask }
/** Why an ask can't be answered by voice: no longer open to the member, or answering it does more than record it. */
export type AskRefusal = "closed" | "action";

export class Hub {
  log: (line: string) => void = () => {};

  constructor(readonly servers: HubServer[], readonly store: Store, readonly now: () => number = Date.now) {
    if (!servers.length) throw new Error("the hub needs at least one Mue server");
  }

  server(name: string): HubServer | undefined {
    return this.servers.find((s) => s.name === name);
  }

  /**
   * Each server's result, in server order; a server that fails is logged and left out (and named in `down`), so the
   * others still answer.
   */
  private async settle<T>(what: string, fn: (s: HubServer) => Promise<T>): Promise<{ ok: { server: HubServer; value: T }[]; down: string[] }> {
    const all = await Promise.allSettled(this.servers.map(fn));
    const down: string[] = [];
    const ok = all.flatMap((r, i) => {
      const server = this.servers[i]!;
      if (r.status === "fulfilled") return [{ server, value: r.value }];
      // With one server there is nothing to fall back on: its failure is the answer.
      if (this.servers.length === 1) throw r.reason;
      this.log(`${what} on ${server.name} failed: ${r.reason instanceof Error ? r.reason.message : r.reason}`);
      down.push(server.name);
      return [];
    });
    return { ok, down };
  }

  private async each<T>(what: string, fn: (s: HubServer) => Promise<T>): Promise<{ server: HubServer; value: T }[]> {
    return (await this.settle(what, fn)).ok;
  }

  /**
   * Every server's unread news against its own cursor, merged: decisions from all servers first, then lead posts,
   * then FYIs. It may start cursors (news.ts): the caller saves the state.
   */
  async news(): Promise<{ unread: Item[]; open: HubAsk[] }> {
    const per = await this.each("reading news", async (s) => news(s, await s.me(), this.store.state));
    const unread = per.flatMap((p) => p.value.unread);
    const rank = (i: Item) => (i.kind === "decision" ? 0 : i.kind === "lead_post" ? 1 : 2);
    return {
      // A stable sort keeps server order, and each server's own order, within a rank.
      unread: unread.map((i, n) => ({ i, n })).sort((a, b) => rank(a.i) - rank(b.i) || a.n - b.n).map((x) => x.i),
      open: per.flatMap((p) => p.value.open.map((ask) => ({ server: p.server.name, ask }))),
    };
  }

  /** The live previews the member may open now, on every server. */
  async previews(): Promise<{ server: string; preview: Preview }[]> {
    const per = await this.each("listing previews", (s) => s.mue.previews());
    return per.flatMap((p) => p.value.filter((x) => x.can_open).map((preview) => ({ server: p.server.name, preview })));
  }

  /** Whether the member has heard this ask read out on its server. */
  heardAsk(server: string, askId: string): boolean {
    return cursorOf(this.store.state, server).asks.includes(askId);
  }

  /** The projects the member owns that have a lead, on every server, with clashing slugs qualified by server. */
  async projects(): Promise<HubProject[]> {
    return (await this.projectsAndDown()).all;
  }

  /** `projects()`, and the servers that did not answer (their projects are unknown). */
  private async projectsAndDown(): Promise<{ all: HubProject[]; down: string[] }> {
    const { ok, down } = await this.settle("listing projects", async (s) => leadProjects(await s.mue.projects(), await s.me()));
    const found = ok.flatMap((p) => p.value.map((project) => ({ server: p.server.name, project })));
    const count = (slug: string) => found.filter((x) => x.project.slug === slug).length;
    return { all: found.map((x) => ({ ...x, name: count(x.project.slug) > 1 ? `${x.server}/${x.project.slug}` : x.project.slug })), down };
  }

  /**
   * The project a spoken name means: a slug, `server/slug`, or a title, optionally on one server. Ambiguous (the
   * same name on two servers) or unknown: a sentence saying so, with the choices. While a server is not answering, a
   * name without a server could also be on it, so it is refused unless the server is named.
   */
  async findProject(spoken: string, server = ""): Promise<HubProject | { refuse: string }> {
    const { all, down } = await this.projectsAndDown();
    let want = spoken.trim().toLowerCase();
    let on = server.trim().toLowerCase();
    const slash = /^([a-z0-9-]+)\/(.+)$/.exec(want);
    if (slash && this.server(slash[1]!)) [on, want] = [slash[1]!, slash[2]!];
    const pool = on ? all.filter((x) => x.server === on) : all;
    let hits = pool.filter((x) => x.project.slug === want);
    if (!hits.length) hits = pool.filter((x) => x.project.title.toLowerCase() === want || x.project.slug.replace(/-/g, " ") === want);
    if (hits.length === 1 && !on && down.length) {
      const h = hits[0]!;
      const silent = down.length === 1 ? `${down[0]} isn't answering` : `${down.join(" and ")} aren't answering`;
      return { refuse: `${silent}, so I can't tell whether ${spoken} is only on ${h.server}. Say ${h.server}/${h.project.slug}.` };
    }
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) return { refuse: `${spoken} is on ${hits.map((h) => h.server).join(" and ")}. Which server?` };
    const names = all.map((x) => (x.name === x.project.slug ? x.project.title : `${x.project.title} on ${x.server}`));
    return { refuse: `I don't know a project called ${spoken}${on ? ` on ${on}` : ""}. The projects are: ${names.join(", ") || "none"}.` };
  }

  /** An ask still open to the member, on `server` or, if none is named, on the first server that has it. */
  async openAsk(askId: string, server = ""): Promise<HubAsk | null> {
    const pool = server ? this.servers.filter((s) => s.name === server) : this.servers;
    let failed = 0;
    for (const s of pool) {
      let needs: NeedsMe;
      try {
        needs = await s.mue.needsMe();
      } catch (e) {
        // A server that is down is skipped; when none answered, the failure is the answer.
        if (++failed === pool.length) throw e;
        this.log(`looking for ask ${askId} on ${s.name} failed: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      const ask = [...needs.decide, ...needs.review, ...needs.fyi].find((x) => x.id === askId);
      if (ask) return { server: s.name, ask };
    }
    return null;
  }

  /** Before a read-back: the ask must be open to the member and carry no action (a configuration merge, or any other). */
  async proposable(askId: string, server = ""): Promise<HubAsk | AskRefusal> {
    const found = await this.openAsk(askId, server);
    if (!found) return "closed";
    if (found.ask.action) return "action";
    return found;
  }

  /**
   * Answer an ask once a confirm passed. Checked again at the moment of answering (still open, still no action);
   * `key` makes a retry return the same answer instead of a second one. The ask then counts as heard on its server.
   */
  async answer(server: string, askId: string, answer: string, key: string): Promise<"ok" | AskRefusal> {
    const s = this.server(server);
    if (!s) return "closed";
    const now = await this.proposable(askId, server);
    if (now === "closed" || now === "action") return now;
    try {
      await s.mue.answer(askId, answer, key);
    } catch (e) {
      if (e instanceof MueError && e.code === "ask_closed") return "closed";
      throw e;
    }
    const cursor = cursorOf(this.store.state, server);
    if (!cursor.asks.includes(askId)) cursor.asks.push(askId);
    this.store.save();
    return "ok";
  }
}

/** An answer matched to an ask's options (case-insensitive), or null; a free-text question takes any answer. */
export function matchOption(ask: Ask, answer: string): string | null {
  const said = answer.trim();
  if (!said) return null;
  if (!ask.options?.length || ask.pattern === "question") return said;
  const norm = (t: string) => t.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  return ask.options.find((o) => norm(o) === norm(said)) ?? null;
}
