// `mue host connect`: this machine asks to run a person's own agent (ADR 0027), with no ticket. It says what the machine
// offers, prints a link and check code for the person, and returns, so a coding agent can pass them on; `--wait` then
// collects the wrapper's session once they approve, and starts it as a service.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { ApiError, Client } from "../cli/client.ts";
import type { Offered } from "../server/own-agents.ts";

/**
 * What was asked and is not answered yet, kept beside host.yaml (0600): `secret` is what collects the session. Not when it
 * runs out: approving gives the machine more time, so only the server knows.
 */
interface Pending { server: string; url: string; check: string; secret: string }

export interface ConnectDeps {
  home: string;
  /** What T3 Code here can run, as the wrapper's hello says it, and the run keys that makes. */
  advert: (server: string) => Promise<{ runs: unknown[]; workspaces: string[]; runtime_mode: string; offered: Offered }>;
  /** Keep a private file in the wrapper's home. */
  keep: (name: string, value: string) => void;
  /** The session is here: write the rest of the wrapper's configuration. */
  enrolled: (server: string, token: string) => Promise<void>;
  /** Start it by itself from now on; says what it did. */
  service: () => string;
  say?: (line: string) => void;
  pollMs?: number;
}

const PENDING = "connect.json";

function pendingOf(home: string): Pending | null {
  try {
    return JSON.parse(readFileSync(`${home}/${PENDING}`, "utf8")) as Pending;
  } catch {
    return null;
  }
}

const listed = (what: string, list: string[]) => `${what}:\n${list.map((x) => `  ${x}`).join("\n") || "  (none)"}`;

export async function connect(d: ConnectDeps, o: { server?: string | undefined; run?: string | undefined; workspace?: string | undefined; check?: boolean; wait?: boolean; replace?: boolean; service?: boolean }): Promise<void> {
  const say = d.say ?? console.log;
  if (o.wait) return wait(d, o.service !== false, say);
  const server = o.server?.replace(/\/$/, "");
  if (!server) throw new Error("--server <url> (the Mue server this machine's agent works for)");
  if (!o.check && !o.replace && existsSync(`${d.home}/token`)) throw new Error(`this machine already runs a Mue agent from ${d.home} (mue host status). --replace connects it afresh; MUE_HOST_HOME=<another folder> adds a second one`);
  const { offered, ...advert } = await d.advert(server);
  if (o.check) {
    say(`${listed("models", offered.runs)}\n${listed("workspaces", offered.workspaces)}\naccess: ${advert.runtime_mode}`);
    if (!offered.runs.length) say("No model: sign in to an agent T3 Code can run (Claude Code, Codex, …).");
    if (!offered.workspaces.length) say("No workspace: add a folder with a Git repository as a T3 Code project (t3 project add <folder>).");
    return;
  }
  const r = await new Client(server, undefined).call<{ url: string; check: string; secret: string; expires_in_s: number }>("host.connect", {}, {
    ...advert, name: hostname(), os: process.platform, arch: process.arch, ...(o.run ? { run: o.run } : {}), ...(o.workspace ? { workspace: o.workspace } : {}),
  });
  d.keep(PENDING, JSON.stringify({ server, url: r.url, check: r.check, secret: r.secret } satisfies Pending));
  say(`Open this link, signed in to Mue, to approve this machine. It works once, for ${Math.round(r.expires_in_s / 60)} minutes:\n\n  ${r.url}\n\nThe link is only for the person whose agent this machine is to run: whoever approves it first gets the machine for their own agent. Send it to nobody else.\n\nThe page must show this check code: ${r.check}\n\nThen, here: mue host connect --wait`);
}

async function wait(d: ConnectDeps, service: boolean, say: (line: string) => void): Promise<void> {
  const p = pendingOf(d.home);
  if (!p) throw new Error("nothing is waiting for approval here: run mue host connect --server <url> first");
  const c = new Client(p.server, undefined);
  const drop = () => rmSync(`${d.home}/${PENDING}`, { force: true });
  say(`waiting for approval (check code ${p.check}): ${p.url}`);
  for (;;) {
    // Turned down, used or too old: said, and over. A server that cannot be reached just now is asked again.
    const r = await c.call<{ token?: string; handle?: string }>("host.enrol", {}, { connect: p.secret, instance_id: hostname() }).catch((e) => {
      if (!(e instanceof ApiError) || e.status >= 500 || [408, 429].includes(e.status)) return null;
      drop();
      throw e;
    });
    if (r?.token) {
      await d.enrolled(p.server, r.token);
      drop();
      say(`approved: this machine runs @${r.handle}`);
      if (!service) return say("keep it running: mue host run");
      // It is connected either way: a machine without services runs it by hand.
      try {
        say(d.service());
      } catch (e) {
        say(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    await Bun.sleep(d.pollMs ?? 3_000);
  }
}
