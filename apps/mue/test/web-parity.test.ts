// Web parity: the web UI and the CLI have strict parity, except login patterns. Every route in
// src/schema/routes.ts is reached from src/web/**, or is on one of the two lists below. Both lists are ratcheted by a
// frozen baseline: KNOWN_GAPS may only shrink, and NOT_HUMAN_FACING takes a new entry only when
// the route is host-authenticated or the baseline is edited in plain sight. A new route without a web path fails here,
// and so does a gap that the web now reaches (take it off the list and off GAP_BASELINE).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { ROUTES, type Route, type RouteId } from "../src/schema/routes.ts";

/** Routes only a machine calls, or whose job the web does through another route, with why. */
const NOT_HUMAN_FACING: Partial<Record<RouteId, string>> = {
  "repo.tree": "mue sync's listing of readable paths; the web browses documents with docs.list",
  "docs.batch": "mue sync push's multi-file changeset; the web saves one document at a time with docs.write",
  "docs.append": "a CLI shorthand for agents; the web editor writes the whole document with docs.write",
  "docs.patch": "a CLI shorthand for agents; the web editor writes the whole document with docs.write",
  "threads.exits": "a run's exit lookup (mue exits); the thread page reads the same exits from threads.get",
  "swarm.wait": "a seat run's own verb, or a schedule's lead on its huddle (ADR 0017, L3): its claim ends into a wait for direction; a person's seat never waits (L3)",
  "claims.transcript.put": "the owning host uploads a run's transcript",
  "claims.files.get": "the owning host fetches a live claim's files",
  "claims.secrets": "the owning host fetches a live claim's secrets",
  "claims.activate": "the wrapper activates an offer before launch",
  "claims.started": "the wrapper records a claim's conversation",
  "claims.report": "the wrapper reports a run's outcome",
  "claims.redeem": "a lead's cloud computer swaps its runner's key for its wake's pass",
  "host.enrol": "a wrapper enrols with a host ticket",
  "host.connect": "a machine asks to run a person's own agent (ADR 0027), before it has any session; the person answers it on the web",
  "host.hello": "a wrapper advertises what it runs",
  "host.offer": "a wrapper long-polls for work",
  "host.heartbeat": "a wrapper's lease heartbeat",
  "host.bye": "a wrapper drains",
  "host.preview.start": "a wrapper registers a live preview it starts for a claim",
  "host.preview.report": "a wrapper reports a live preview's port, notes and end",
  "host.agent_session": "a wrapper's agent session for its leads",
  "auth.exchange": "the CLI login exchange (a login pattern)",
  "hooks.inbound": "an outside system posts into an intake channel",
  "hooks.inbound.open": "an outside system posts into an open intake channel",
  "telemetry.ingest": "the gate's signed protocol (plan D4, S1): a registered gate posts event batches",
  "telemetry.gate_config": "the gate's signed protocol (plan D4, S1): a registered gate fetches projects and keys",
  "email.ses": "AWS SNS posts SES's signed notifications (ADR 0019, E2): inbound mail and sent mail's events",
  "telemetry.sourcemaps_upload": "a build pipeline's step (mue telemetry sourcemaps upload, before each deploy); the web lists and deletes maps (telemetry P4 C5)",
};

/**
 * Frozen: the machine-only routes that are not host-authenticated. A route with `auth: "host"` is machine-only by
 * construction (a member session cannot call it), so it needs no entry here. Any other route parked in
 * NOT_HUMAN_FACING must be named here, and adding one is a decision to make visibly: add it with a comment saying why
 * no person needs it on the web, and who agreed. It names exactly those routes: one that leaves NOT_HUMAN_FACING
 * leaves here too.
 */
const MACHINE_ONLY_BASELINE: ReadonlySet<string> = new Set([
  "repo.tree",
  "docs.batch",
  "docs.append",
  "docs.patch",
  "threads.exits",
  // ADR 0017, settled line L3 (2026-12-06): only a seat's run waits for direction, through its claim token.
  "swarm.wait",
  "host.enrol",
  // Unified agent runners, step 8 (ADR 0027, "Approve by code"): the machine's half of the approval page.
  "host.connect",
  // Unified agent runners, step 9 (ADR 0028, "The runner key and a wake's pass"): a lead's cloud computer calls it, with no session.
  "claims.redeem",
  "auth.exchange",
  "hooks.inbound",
  "hooks.inbound.open",
  // The gate's signed protocol (plan D4, S1, telemetry P1): no person calls it.
  "telemetry.ingest",
  "telemetry.gate_config",
  // SES through SNS (ADR 0019, settled E2, 2026-12-09): AWS posts it, signed; no person calls it.
  "email.ses",
  // Telemetry P4 C5 (ADR 0018 "P4"): source maps are uploaded by a build
  // pipeline, which runs the CLI; the web card is cut, the web still lists and deletes them.
  "telemetry.sourcemaps_upload",
]);

/**
 * The baseline of human-facing routes without a web path. It names exactly the
 * ids on KNOWN_GAPS: closing a gap means deleting it from both, so a closed gap cannot be listed again later. Never add
 * an id here: a new human-facing route ships with its web path, not as a gap. This stays empty, so a gap listed again still fails.
 */
const GAP_BASELINE: ReadonlySet<string> = new Set<string>([]);

/** Human-facing routes the web does not reach yet. This list may only shrink (a subset of GAP_BASELINE). */
const KNOWN_GAPS: RouteId[] = [];

/**
 * The routes the web performs by raw URL rather than through api(): a file's download link or image (`href`/`src`),
 * the upload's fetch, and the link that opens a preview in a new tab (it redirects, so api() cannot follow it). Only these count a URL literal as evidence; every other route is reached by its id passed
 * to api(), so a second method on a path the web links to (a DELETE beside a GET) is not covered by the link.
 */
const RAW_URL: ReadonlySet<string> = new Set(["files.get", "files.upload", "previews.open"]);

type R = Pick<Route, "id" | "method" | "path" | "auth">;

/**
 * A web file's text with its comments blanked out, so a commented-out call (`// TODO api("learn")`) is not
 * evidence. TypeScript parses each file as what it is (.ts or .tsx), so a `//` inside a string, a regex or JSX text
 * (`"https://…"`, `/Edg\//`) is not taken for a comment.
 */
function withoutComments(name: string, text: string): string {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out = text.split("");
  const visit = (node: ts.Node) => {
    if (node.kind !== ts.SyntaxKind.JsxText) {
      // Every comment is trivia before some token: on its own lines (leading) or after code on a line (trailing).
      for (const c of [...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.pos) ?? [])]) {
        for (let i = c.pos; i < c.end; i++) if (out[i] !== "\n") out[i] = " ";
      }
    }
    for (const child of node.getChildren(file)) visit(child);
  };
  visit(file);
  return out.join("");
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sources(p) : /\.(ts|tsx)$/.test(e.name) ? [withoutComments(e.name, readFileSync(p, "utf8"))] : [];
  });
}
const web = sources(join(import.meta.dir, "../src/web")).join("\n");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The route ids the web passes to api() as its first argument: a quoted id (`api("threads.waive", …)`,
 * `api<T>("search")`), or either branch of a choice between two quoted ids
 * (`api(d().following ? "threads.unfollow" : "threads.follow", …)`). A quoted id anywhere else (`<Icon name="queue">`,
 * `type="search"`, an id inside a later argument) is not evidence.
 */
function apiIds(src: string): Set<string> {
  const ids = new Set<string>();
  const call = /\bapi(?:<[^>]*>)?\(\s*(?:[^,";\n]*?\?\s*"([\w.-]+)"\s*:\s*)?"([\w.-]+)"\s*[,)]/g;
  for (const m of src.matchAll(call)) {
    if (m[1]) ids.add(m[1]);
    ids.add(m[2]!);
  }
  return ids;
}

/**
 * The web reaches a route when it passes the route's id to api() (see apiIds). A route on RAW_URL is also reached by
 * its path as a URL literal, a `${…}` in place of each `:param` (`/v1/files/${f.id}` for a download link).
 */
function reached(src: string, ids: ReadonlySet<string>, r: R): boolean {
  if (ids.has(r.id)) return true;
  if (!RAW_URL.has(r.id)) return false;
  const path = r.path.split(/:\w+/).map(escape).join("\\$\\{[^}]+\\}");
  return new RegExp(`["\`]${path}["\`?]`).test(src);
}

/**
 * Everything the parity rule refuses, for a route table, the web's source, the two lists and their baselines; all
 * empty is a pass.
 */
function parity(
  routes: readonly R[],
  src: string,
  notHumanFacing: Partial<Record<string, string>>,
  gaps: readonly string[],
  gapBaseline: ReadonlySet<string> = GAP_BASELINE,
  machineOnlyBaseline: ReadonlySet<string> = MACHINE_ONLY_BASELINE,
) {
  const listed = new Set<string>([...Object.keys(notHumanFacing), ...gaps]);
  const byId = new Map(routes.map((r) => [r.id, r]));
  const ids = apiIds(src);
  const machineOnly = Object.keys(notHumanFacing).filter((id) => byId.get(id)?.auth !== "host");
  return {
    unlisted: routes.filter((r) => !reached(src, ids, r) && !listed.has(r.id)).map((r) => r.id),
    reachedGaps: gaps.filter((id) => byId.has(id) && reached(src, ids, byId.get(id)!)),
    newGaps: gaps.filter((id) => !gapBaseline.has(id)),
    newMachineOnly: machineOnly.filter((id) => !machineOnlyBaseline.has(id)),
    staleGapBaseline: [...gapBaseline].filter((id) => !gaps.includes(id)),
    staleMachineOnlyBaseline: [...machineOnlyBaseline].filter((id) => !machineOnly.includes(id)),
  };
}
const PASS = { unlisted: [], reachedGaps: [], newGaps: [], newMachineOnly: [], staleGapBaseline: [], staleMachineOnlyBaseline: [] };

test("every route is reached from the web, or listed as not human-facing or as a known gap, within the baselines", () => {
  expect(parity(ROUTES, web, NOT_HUMAN_FACING, KNOWN_GAPS)).toEqual(PASS);
});

test("the lists name only real routes, each once, with a reason for the machine-only ones", () => {
  const ids = new Set<string>(ROUTES.map((r) => r.id));
  const all = [...Object.keys(NOT_HUMAN_FACING), ...KNOWN_GAPS];
  expect([...all, ...RAW_URL].filter((id) => !ids.has(id))).toEqual([]);
  expect(all.filter((id, i) => all.indexOf(id) !== i)).toEqual([]);
  expect(Object.entries(NOT_HUMAN_FACING).filter(([, why]) => !why?.trim()).map(([id]) => id)).toEqual([]);
});

describe("the ratchet refuses", () => {
  const purge: R = { id: "threads.purge", method: "POST", path: "/v1/threads/:id/purge", auth: "member" };
  const routes = [...ROUTES, purge];
  // Every real gap is closed, so the gap ratchet is exercised on three made-up routes the web does not reach.
  const gaps = ["threads.archive", "runs.export", "people.export"];
  const gapped: R[] = [...ROUTES, ...gaps.map((id) => ({ id, method: "GET" as const, path: `/v1/fixture/${id}`, auth: "member" as const }))];
  const gapBaseline: ReadonlySet<string> = new Set(gaps);

  test("a new route parked as a known gap, added or swapped for a closed one", () => {
    expect(parity(routes, web, NOT_HUMAN_FACING, [...KNOWN_GAPS, purge.id])).toEqual({ ...PASS, newGaps: [purge.id] });
    expect(parity([...gapped, purge], web, NOT_HUMAN_FACING, [...gaps, purge.id], gapBaseline)).toEqual({ ...PASS, newGaps: [purge.id] });
    // The web closes runs.export, which leaves both the gaps and their baseline, and its slot goes to the new route:
    // the count holds, the membership does not.
    const swapped = [...gaps.filter((id) => id !== "runs.export"), purge.id];
    const closed = new Set(gaps.filter((id) => id !== "runs.export"));
    expect(swapped.length).toBe(gaps.length);
    expect(parity([...gapped, purge], `${web}\napi("runs.export")`, NOT_HUMAN_FACING, swapped, closed)).toEqual({ ...PASS, newGaps: [purge.id] });
  });

  test("a closed gap left on its baseline, so it could be listed again later", () => {
    const closedGaps = gaps.filter((id) => id !== "runs.export");
    expect(parity(gapped, `${web}\napi("runs.export")`, NOT_HUMAN_FACING, closedGaps, gapBaseline)).toEqual({ ...PASS, staleGapBaseline: ["runs.export"] });
    // Likewise a machine-only route that leaves NOT_HUMAN_FACING (the web now reaches it) but stays on its baseline.
    const { "docs.patch": _, ...rest } = NOT_HUMAN_FACING;
    expect(parity(ROUTES, `${web}\napi("docs.patch")`, rest, KNOWN_GAPS)).toEqual({ ...PASS, staleMachineOnlyBaseline: ["docs.patch"] });
  });

  test("a quoted id outside an api() call is not evidence, either way", () => {
    // Removing the web's only api("search", …) call leaves search unreached, whatever other "search" strings remain.
    const call = `api("search", {}, undefined, { q: query })`;
    expect(web.split(call).length).toBe(2);
    expect(web).toContain(`"search"`);
    expect(parity(ROUTES, web.replace(call, "null"), NOT_HUMAN_FACING, KNOWN_GAPS)).toEqual({ ...PASS, unlisted: ["search"] });
    // A stray quoted id does not reach a gap: runs.export stays a gap, not refused as reached.
    expect(parity(gapped, `${web}\n<Icon name="runs.export" />\napi("threads.get", { id: "runs.export" })`, NOT_HUMAN_FACING, gaps, gapBaseline)).toEqual(PASS);
  });

  test("a commented-out api() call is not evidence, while a // inside a string or regex hides nothing", () => {
    const commented = withoutComments("gap.tsx", [
      `// TODO api("threads.archive")`,
      `const later = 1; /* api("runs.export", {}) */`,
      `export const Gap = () => <p>{/* api("people.export") */}soon</p>;`,
    ].join("\n"));
    expect(parity(gapped, `${web}\n${commented}`, NOT_HUMAN_FACING, gaps, gapBaseline)).toEqual(PASS);
    const live = withoutComments("live.ts", [
      `const home = "https://mue.example"; void api("threads.archive");`,
      `const edge = /Edg\\//; void api("runs.export");`,
      `export const at = \`//\${home}\`; void api("people.export"); // a real call, then a comment`,
    ].join("\n"));
    expect(parity(gapped, `${web}\n${live}`, NOT_HUMAN_FACING, gaps, gapBaseline)).toEqual({ ...PASS, reachedGaps: ["threads.archive", "runs.export", "people.export"] });
  });

  test("both branches of a choice between two ids passed to api() count", () => {
    const call = `api(d().following ? "threads.unfollow" : "threads.follow", { id: id() })`;
    expect(web).toContain(call);
    const without = web.replace(call, "null");
    expect(parity(ROUTES, without, NOT_HUMAN_FACING, KNOWN_GAPS).unlisted.sort()).toEqual(["threads.follow", "threads.unfollow"]);
  });

  test("a member route parked as not human-facing, while a host-authenticated one needs no baseline edit", () => {
    expect(parity(routes, web, { ...NOT_HUMAN_FACING, [purge.id]: "any reason" }, KNOWN_GAPS)).toEqual({ ...PASS, newMachineOnly: [purge.id] });
    const hostRoute = { ...purge, id: "host.purge", auth: "host" as const };
    expect(parity([...ROUTES, hostRoute], web, { ...NOT_HUMAN_FACING, [hostRoute.id]: "a wrapper purges" }, KNOWN_GAPS)).toEqual(PASS);
  });

  test("a second method on a path the web only links to: the link reaches the GET, not the DELETE", () => {
    const extra: R[] = [
      { id: "files.delete", method: "DELETE", path: "/v1/files/:id", auth: "member" },
      { id: "threads.delete", method: "DELETE", path: "/v1/threads/:id", auth: "member" },
    ];
    expect(web).toMatch(/`\/v1\/files\/\$\{/);
    expect(parity([...ROUTES, ...extra], web, NOT_HUMAN_FACING, KNOWN_GAPS)).toEqual({ ...PASS, unlisted: ["files.delete", "threads.delete"] });
  });
});
