// Runs name their adapter (ADR 0023): run keys, the one resolver, what new configuration may leave out, and the
// draft that names every run.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parse } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { compile, ConfigError, contentHash, type Files } from "../src/domain/config.ts";
import { stepFingerprint } from "../src/domain/prompt.ts";
import { changedRuns, nameAdapter } from "../src/domain/run-adapters.ts";
import { parseRunKey, RUN_KEY, runFieldsKey, runKeysFor } from "../src/domain/run-key.ts";
import { BUILT_ADAPTERS, effectiveRun, readLeadRun, readRun, runKey, type Run, type RunLayer } from "../src/domain/runs.ts";
import type { RunSpec } from "../src/schema/config.ts";
import { issueTicket } from "../src/server/auth.ts";
import { active, adaptersDraft, createDraft, mergeDraft } from "../src/server/config.ts";
import type { Ctx } from "../src/server/context.ts";
import { buildApp } from "../src/server/http.ts";
import { seedFiles } from "../src/server/seed.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const spec = (over: Record<string, unknown> = {}) => ({ adapter: "t3code", workspace: "monorepo", provider: "codex", model: "gpt-6.1-sol", ...over }) as RunSpec;
const problems = (over: Record<string, unknown>) => readRun(spec(over)).problems.join("\n");

describe("run keys", () => {
  test("T3 Code's are unprefixed, as stored rows, holds and live wrappers have them; any other adapter's are prefixed", () => {
    expect(runKey({ provider: "codex", model: "m", effort: "high" })).toBe("codex:m:high");
    expect(runKey({ adapter: "t3code", provider: "antigravity", model: "m", effort: "default" })).toBe("antigravity:m:default");
    expect(runKey({ adapter: "antigravity", provider: "default", model: "m", effort: "default" })).toBe("antigravity/default:m:default");
  });

  test("a wrapper's advert makes the same keys", () => {
    expect(runKeysFor({ runs: [{ provider: "codex", model: "m", efforts: ["low", "high"] }, { adapter: "factory", provider: "default", model: "m" }], scripts: true }))
      .toEqual(["codex:m:low", "codex:m:high", "factory/default:m:default", "script"]);
  });
});

describe("reading process.run", () => {
  test("a run that names no adapter is T3 Code's, exactly as before", () => {
    const { adapter: _, ...old } = spec({ effort: "high", worktree: true, runtime_mode: "auto" });
    expect(readRun(old)).toEqual({ problems: [], run: { adapter: "t3code", provider: "codex", model: "gpt-6.1-sol", effort: "high", workspace: "monorepo", worktree: true, runtime_mode: "auto", options: {} } });
    expect(readRun({ ...old, workspace: "any" }).problems).toEqual([]);
  });

  test("t3code needs a provider; a single-provider adapter leaves it out and gets default", () => {
    expect(problems({ provider: undefined })).toBe("process.run.provider is required for adapter t3code");
    expect(problems({ adapter: "factory" })).toContain("adapter factory has a single provider, so leave it out");
    expect(readRun(spec({ adapter: "factory", provider: undefined })).run.provider).toBe("default");
  });

  test("an adapter that is not built, any, a separator in the provider and unknown options are refused", () => {
    expect(BUILT_ADAPTERS).toEqual(["t3code", "factory", "devin"]);
    for (const adapter of ["claude-code", "antigravity"]) {
      expect(problems({ adapter, provider: undefined })).toBe(`process.run.adapter: ${adapter} is not available on this server yet (available: t3code, factory, devin)`);
    }
    for (const k of ["provider", "model", "workspace"]) expect(problems({ [k]: "any" })).toBe(`process.run.${k}: name one; 'any' is not a ${k}`);
    expect(problems({ provider: "factory/default" })).toContain("may not hold '/' or ':'");
    expect(problems({ provider: "codex:x" })).toContain("may not hold '/' or ':'");
    expect(problems({ adapter: "factory", provider: undefined, options: { fastMode: true } })).toContain("process.run.options for adapter factory");
    expect(problems({ options: {} })).toBe("");
  });
});

describe("effectiveRun", () => {
  const run: Run = { adapter: "t3code", provider: "claudeAgent", model: "opus", effort: "high", workspace: "monorepo", worktree: true, runtime_mode: "auto", options: { x: 1 } };
  const eff = (...layers: RunLayer[]) => effectiveRun(run, layers);
  const at = (...layers: RunLayer[]) => { const e = eff(...layers); return [e.key, e.layer]; };
  const project = (l: Omit<RunLayer, "name">): RunLayer => ({ name: "project", ...l }), template = (l: Omit<RunLayer, "name">): RunLayer => ({ name: "template", ...l });
  const neon = { adapter: "t3code", provider: "antigravity", model: "neon", effort: "default" } as const;
  test("the channel's run, under the strongest layer that says something", () => {
    expect(at()).toEqual(["claudeAgent:opus:high", "channel"]);
    expect(at(project({ model: null, effort: null }), template({}))).toEqual(["claudeAgent:opus:high", "channel"]);
    expect(at(project({ effort: "low" }), template({ model: "sonnet", effort: "medium" }))).toEqual(["claudeAgent:sonnet:low", "project"]);
    expect(at(project({ model: "neon" }), template({ model: "sonnet", effort: "medium" }))).toEqual(["claudeAgent:neon:medium", "project"]);
    expect(at(project({}), template({ model: "sonnet" }))).toEqual(["claudeAgent:sonnet:default", "template"]);
  });
  test("the channel's effort goes with the channel's model only", () => {
    expect(at(project({ model: "sonnet" }))[0]).toBe("claudeAgent:sonnet:default");
    expect(at(project({ model: "opus" }))[0]).toBe("claudeAgent:opus:high");
  });
  test("a whole run cuts off everything beneath it; a model or effort above it goes on its provider", () => {
    expect(at(project({ run: neon }), template({ model: "sonnet", effort: "medium" }))).toEqual(["antigravity:neon:default", "project"]);
    expect(at(project({ effort: "low" }), template({ run: neon }))).toEqual(["antigravity:neon:low", "project"]);
    expect(at({ name: "thread", run: neon }, { name: "lineage", run: { ...neon, model: "other" } })).toEqual(["antigravity:neon:default", "thread"]);
  });
  test("it leaves the channel's worktree, runtime_mode and workspace, and its options on the same model alone", () => {
    expect(eff(project({ run: neon }))).toMatchObject({ workspace: "monorepo", worktree: true, runtime_mode: "auto", options: {} });
    expect(eff(project({ run: { ...neon, provider: "claudeAgent", model: "opus" } })).options).toEqual({ x: 1 });
    expect(eff(project({ effort: "low" })).options).toEqual({ x: 1 });
    expect(eff(project({ model: "sonnet" })).options).toEqual({});
    expect(eff({ name: "thread", run: { ...neon, options: { y: true } } }).options).toEqual({ y: true });
    expect(eff(project({ run: { ...neon, workspace: "other" } })).workspace).toBe("other");
    expect(eff(project({ run: { ...neon, adapter: "factory" } })).options).toEqual({});
  });
});

describe("a run as someone types it", () => {
  test("is the shape a run key has; the effort may be left out", () => {
    expect(parseRunKey("codex:gpt-6.1-sol:high")).toEqual({ adapter: "t3code", provider: "codex", model: "gpt-6.1-sol", effort: "high" });
    expect(parseRunKey("antigravity:gemini-4-neon")).toEqual({ adapter: "t3code", provider: "antigravity", model: "gemini-4-neon" });
    expect(parseRunKey("openrouter:meta/llama:70b:default")).toEqual({ adapter: "t3code", provider: "openrouter", model: "meta/llama:70b", effort: "default" });
    expect(parseRunKey("factory/default:m:low")).toEqual({ adapter: "factory", model: "m", effort: "low" });
    for (const bad of ["", "codex", "codex:", ":m", "codex:m:", "a/b/c:m"]) expect(parseRunKey(bad)).toBeNull();
  });
  test("and reads back to the same key", () => {
    for (const key of ["codex:gpt-6.1-sol:high", "antigravity:gemini-4-neon:default", "factory/default:m:low"]) expect(runFieldsKey(parseRunKey(key)!)).toBe(key);
  });
});

describe("a lead's whole run", () => {
  const bad = (v: unknown) => { try { readLeadRun(v, "lead_run"); return ""; } catch (e) { return (e as Error).message; } };
  test("follows process.run's rules, and may leave the workspace to the lead channel", () => {
    expect(readLeadRun({ adapter: "t3code", provider: "antigravity", model: "neon" }, "lead_run")).toEqual({ adapter: "t3code", provider: "antigravity", model: "neon", effort: "default" });
    expect(readLeadRun({ adapter: "t3code", provider: "antigravity", model: "neon", workspace: "w" }, "lead_run").workspace).toBe("w");
    expect(bad({ provider: "antigravity", model: "neon" })).toContain("adapter");
    expect(bad({ adapter: "t3code", model: "neon" })).toBe("lead_run.provider is required for adapter t3code");
    expect(bad({ adapter: "antigravity", model: "m" })).toContain("lead_run.adapter: antigravity is not available on this server yet");
    expect(bad({ adapter: "devin", model: "m" })).toContain("write model: devin");
    for (const k of ["provider", "model", "workspace"]) expect(bad({ adapter: "t3code", provider: "p", model: "m", [k]: "any" })).toBe(`lead_run.${k}: name one; 'any' is not a ${k}`);
    expect(bad({ adapter: "t3code", provider: "p", model: "m", worktree: true })).toContain("worktree");
    expect(bad("antigravity:neon")).toContain("lead_run");
  });
});

const CH = "channels/shop/channel.yaml";
const shop = (run: string) => `schema: 1\nid: ch_shop\ntitle: Shop\nprocess:\n  run: ${run}\n  exits:\n    done: { kind: settle }\naccess:\n  grants:\n    work: [member:claude]\n`;
const OLD = "{ workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }";
const NEW = "{ adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }";
const MUST = "process.run must name its adapter";
const refused = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof ConfigError) return e.message;
    throw e;
  }
  return "";
};

describe("the compiler", () => {
  let files: Files;
  beforeAll(async () => {
    files = { ...(await seedFiles({ handle: "ada", name: "Ada" })), [CH]: shop(OLD) };
  });
  const fresh = (next: Files, prior?: Files) => refused(() => compile("cf_new", next, { fresh: true, ...(prior ? { prior: compile("cf_old", prior) } : {}) }));

  test("a stored revision without it reads as t3code", () => {
    const ch = compile("cf_old", files).channels.get("ch_shop")!;
    expect(ch.run?.adapter).toBe("t3code");
    expect(ch.runKey).toBe("claudeAgent:claude-opus-5-5:high");
  });

  test("new configuration names it on a run it adds or changes; one left as it was waits for the move", () => {
    expect(fresh(files)).toContain(`${CH}: ${MUST}`);
    expect(fresh(files, files)).toBe("");
    expect(fresh({ ...files, [CH]: files[CH]!.replace("title: Shop", "title: Shop 2") }, files)).toBe("");
    expect(fresh({ ...files, [CH]: shop(OLD.replace("high", "low")) }, files)).toContain(MUST);
    expect(fresh({ ...files, [CH]: shop(NEW) }, files)).toBe("");
    // Once named, taking the name away is a change like any other.
    expect(fresh(files, { ...files, [CH]: shop(NEW) })).toContain(MUST);
  });

  test("naming it changes no run key, process ID or step fingerprint", () => {
    const [a, b] = [files, { ...files, [CH]: shop(NEW) }].map((f) => compile("cf_x", f).channels.get("ch_shop")!);
    expect([b!.runKey, b!.processId, stepFingerprint(b!, {})]).toEqual([a!.runKey, a!.processId, stepFingerprint(a!, {})]);
    const other = compile("cf_x", { ...files, [CH]: shop(NEW.replace("high", "low")) }).channels.get("ch_shop")!;
    expect(other.processId).not.toBe(a!.processId);
  });

  test("an adapter that is not built is refused with its name, an unknown one by the schema", () => {
    expect(fresh({ ...files, [CH]: shop("{ adapter: antigravity, workspace: monorepo, model: m }") }, files)).toContain("antigravity is not available on this server yet");
    expect(fresh({ ...files, [CH]: shop(NEW.replace("t3code", "any")) }, files)).toContain('["adapter"]');
  });
});

describe("naming the adapter in a file's text", () => {
  const named = (text: string) => {
    const out = nameAdapter(text)!;
    expect(parse(out).process.run).toEqual({ adapter: "t3code", ...parse(text).process.run });
    return out;
  };
  test("every hand-written shape gains one line or one key", () => {
    const shapes: [string, string][] = [
      ["process:\n  run: { workspace: a, provider: b, model: c } # why\n", "process:\n  run: { adapter: t3code, workspace: a, provider: b, model: c } # why\n"],
      ["process:\n  run:\n    {\n      workspace: a,\n      provider: b,\n      model: c\n    }\n", "process:\n  run:\n    {\n      adapter: t3code,\n      workspace: a,\n      provider: b,\n      model: c\n    }\n"],
      ["# top\nprocess:\n  run:\n    # the model\n    workspace: a\n    provider: b # T3\n    model: c\n  exits: {}\n", "# top\nprocess:\n  run:\n    # the model\n    adapter: t3code\n    workspace: a\n    provider: b # T3\n    model: c\n  exits: {}\n"],
      ['{"process":{"run":{"workspace":"a","provider":"b","model":"c"}}}', '{"process":{"run":{adapter: t3code, "workspace":"a","provider":"b","model":"c"}}}'],
    ];
    for (const [before, after] of shapes) expect(named(before)).toBe(after);
  });
  test("a shape the text edit cannot handle is written out again with the same meaning", () => {
    named("x: &r { workspace: a, provider: b, model: c }\nprocess:\n  run: *r\n");
  });
  test("nothing to do: no run, a script, one already named", () => {
    for (const t of ["title: x\n", "process:\n  script: run.ts\n", "process:\n  run: { adapter: factory, model: c, options: {} }\n"]) {
      expect(nameAdapter(t)).toBeNull();
    }
  });
  test("bases count, other files do not, and one that is not YAML is left alone", () => {
    const run = "process:\n  run: { workspace: a, provider: b, model: c }\n";
    const out = changedRuns({ "channels/a/channel.yaml": run, "channels/_agent.yaml": run, "channels/a/prompt.md": run, "projects/x.yaml": run, "channels/_bad.yaml": "a: [" }, nameAdapter);
    expect(Object.keys(out).sort()).toEqual(["channels/_agent.yaml", "channels/a/channel.yaml"]);
  });
  test("a file that parses and cannot be rewritten is an error naming it, not skipped", () => {
    expect(() => changedRuns({ "channels/_a.yaml": "process:\n  run: &r {}\n  exits: *r\n" }, nameAdapter)).toThrow("channels/_a.yaml: ");
  });
});

describe("on a server whose configuration is from before", () => {
  let env: TestEnv;
  let app: ReturnType<typeof buildApp>;
  let ada: Actor;
  let adaToken: string, zedToken: string;
  let before: Files;

  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await app.fetch(new Request(`http://test${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: res.status, json: (await res.json()) as any };
  };
  const token = async (memberId: string) => {
    const ticket = await issueTicket(env.ctx, "cli-login", memberId, null);
    const res = await app.fetch(new Request("http://test/v1/auth/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket }) }));
    return ((await res.json()) as { token: string }).token;
  };
  const apply = async (files: Files) => {
    const d = await createDraft(env.ctx, ada, files, "test");
    return mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  };
  const keys = async () => Object.fromEntries([...(await active(env.ctx)).channels.values()].map((c) => [c.path, [c.runKey, c.processId]]));

  beforeAll(async () => {
    process.env["MUE_LOG"] = "0";
    env = await testEnv();
    app = buildApp(env.ctx);
    ada = env.actor("ada");
    await apply({ [CH]: shop(NEW), "people/members/zed.yaml": "id: mb_adapterzed\nname: Zed\nkind: human\nrole: member\n" });
    // The revision as an older server stored it.
    const cur = await active(env.ctx);
    before = { ...cur.files, ...changedRuns(cur.files, (text) => text.replace(/\badapter: t3code(,\s*|\n\s*)/g, "")) };
    await env.sql`insert into config_revisions (id, parent_id, files, content_hash) values ('cf_before', ${cur.rev}, ${env.sql.json(before as never)}, ${contentHash(before)})`;
    await env.sql`update config_active set revision_id = 'cf_before'`;
    adaToken = await token(ada.memberId);
    zedToken = await token("mb_adapterzed");
    const claude = env.snap.byHandle.get("claude")!;
    await env.sql`insert into hosts (member_id, adverts) values (${claude}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 5, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})
                  on conflict (id) do update set adverts = excluded.adverts`;
  });
  afterAll(() => env.close());

  test("an edit merged while the draft is worked out is refused at its merge, never undone", async () => {
    const file = Object.keys(changedRuns(before, nameAdapter)).find((p) => p !== CH)!;
    const edited = `${before[file]}# edited meanwhile\n`;
    let raced = false;
    const sql = new Proxy(env.sql, {
      apply: (target, self, args) => {
        const query = Reflect.apply(target as never, self, args);
        if (raced || !(args[0] as string[]).join?.("").includes("select revision_id, reroutes from config_active")) return query;
        raced = true;
        // The draft has read the active revision; the edit lands before it reads anything else.
        return (async () => {
          const rows = await query;
          await apply({ [file]: edited });
          return rows;
        })();
      },
    });
    const d = await adaptersDraft({ ...env.ctx, sql } as Ctx, ada);
    expect((await active(env.ctx)).files[file]).toBe(edited);
    await expect(mergeDraft(env.ctx, ada, d.draft, d.version, d.diff_hash)).rejects.toMatchObject({ code: "draft_conflict" });
    expect((await active(env.ctx)).files[file]).toBe(edited);
  });

  test("one draft names every run; it merges with the same keys, and a thread pinned before it still runs", async () => {
    // Until then nothing else is held up: an unrelated change merges.
    await apply({ "people/members/zed.yaml": "id: mb_adapterzed\nname: Zed Z\nkind: human\nrole: member\n" });
    const pinned = await w.postRoot(env.ctx, ada, "shop", { title: "from before", body: "" });
    const old = await keys();

    const seen = (await call("GET", "/v1/config", adaToken)).json;
    expect(seen.unnamed_runs).toBe([...(await active(env.ctx)).channels.values()].filter((c) => c.run).length);
    expect((await call("GET", "/v1/config", zedToken)).json.unnamed_runs).toBeUndefined();
    expect((await call("POST", "/v1/config/adapters", zedToken, {})).status).toBe(403);

    const d = await call("POST", "/v1/config/adapters", adaToken, {});
    expect(d.status).toBe(200);
    expect(d.json.files).toBe(Object.keys(changedRuns(before, nameAdapter)).length);
    expect((await call("GET", "/v1/config", adaToken)).json.unnamed_runs).toBe(seen.unnamed_runs);
    expect((await call("POST", `/v1/config/drafts/${d.json.draft}/merge`, adaToken, { expected_version: d.json.version, diff_hash: d.json.diff_hash })).status).toBe(200);

    expect(await keys()).toEqual(old);
    expect((await call("GET", "/v1/config", adaToken)).json.unnamed_runs).toBeUndefined();
    expect((await call("POST", "/v1/config/adapters", adaToken, {})).json.code).toBe("nothing_to_name");

    const o = await w.offer(env.ctx, env.snap.byHandle.get("claude")!);
    expect(o?.thread).toMatchObject({ id: pinned.id, config_rev: pinned.config_rev });
    expect(o?.run).toEqual({ workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", worktree: false });
  });
});

test("RUN_KEY, the forms' input pattern, takes what parseRunKey reads", () => {
  const pattern = new RegExp(`^(?:${RUN_KEY})$`, "v");
  for (const k of ["antigravity:gemini-4-neon", " codex:gpt:high ", "factory/default:m:high", "opus", "a b:c", "a:", ":m", "x/y/z:m"]) {
    expect([k, pattern.test(k)]).toEqual([k, parseRunKey(k) !== null]);
  }
});
