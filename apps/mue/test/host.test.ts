import { describe, expect, test } from "bun:test";
import { advertFrom, continuable, reclaimParked, settleParked, t3Title, type Live, type Parked, type RunSettings } from "../src/host/main.ts";
import { runKeysFor } from "../src/domain/run-key.ts";
import { authFailureOf, providersOf, T3 } from "../src/host/t3.ts";

test("the wrapper advertises T3's projects and the models its access level can run", () => {
  const projects = [{ id: "p1", title: "monorepo", workspaceRoot: "/r/monorepo" }, { id: "p2", title: "site", workspaceRoot: "/r/site" }];
  const providers = [
    { id: "claudeAgent", runtimeModes: null, models: [{ slug: "claude-opus-5-5", effortOption: "effort", efforts: ["low", "high"] }, { slug: "claude-haiku-4-5", effortOption: null, efforts: [] }] },
    { id: "pi", runtimeModes: ["approval-required", "full-access"], models: [{ slug: "default", effortOption: null, efforts: [] }] },
  ];
  const auto = advertFrom(projects, providers, { runtime_mode: "auto", capacity: 2 });
  expect(auto).toEqual({
    runs: [
      { provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["default", "low", "high"] },
      { provider: "claudeAgent", model: "claude-haiku-4-5", efforts: ["default"] },
    ],
    workspaces: ["monorepo", "site"], capacity: 2, scripts: false, runtime_mode: "auto", previews: 2,
  });
  // A channel that names no effort matches any advertised model; pi can't run at "auto".
  expect(runKeysFor(auto)).toContain("claudeAgent:claude-opus-5-5:default");
  expect(advertFrom(projects, providers, { runtime_mode: "full-access", capacity: 1 }).runs.map((r) => r.provider)).toContain("pi");
});

test("a parked conversation continues only when the run settings are unchanged", () => {
  const settings: RunSettings = { workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", runtimeMode: "full-access", worktree: false, secrets: ["deploy-key", "gh-token"], sensitive: false, transcript: "maximum" };
  const p: Parked = { threadId: "th_1", claimId: "cl_1", t3ThreadId: "t3", settings, parkedAt: 0 };
  expect(continuable(p, settings)).toBe(true);
  expect(continuable(p, { ...settings, model: "claude-sonnet-5-5" })).toBe(false);
  expect(continuable(p, { ...settings, effort: "medium" })).toBe(false);
  expect(continuable(p, { ...settings, runtimeMode: "auto" })).toBe(false);
  // Its options count both ways: added, taken off or changed. One parked before there were any has none.
  const fast: RunSettings = { ...settings, options: { fastMode: true } };
  expect([continuable(p, fast), continuable({ ...p, settings: fast }, settings), continuable({ ...p, settings: fast }, { ...settings, options: { fastMode: false } })]).toEqual([false, false, false]);
  expect(continuable({ ...p, settings: fast }, { ...fast })).toBe(true);
  // The offered secret names count: a repin that drops (or adds) one starts fresh.
  expect(continuable(p, { ...settings, secrets: ["gh-token"] })).toBe(false);
  expect(continuable(p, { ...settings, secrets: [...settings.secrets, "npm-token"] })).toBe(false);
  // So do sensitivity and the transcript level: a sensitive conversation never continues under a laxer rule.
  const closed: RunSettings = { ...settings, sensitive: true, transcript: "none" };
  expect(continuable({ ...p, settings: closed }, settings)).toBe(false);
  expect(continuable(p, { ...settings, transcript: "normal" })).toBe(false);
  expect(continuable({ ...p, settings: closed }, closed)).toBe(true);
  // Parked before sensitivity was recorded: not continued.
  const { sensitive: _x, transcript: _y, ...unrecorded } = settings;
  expect(continuable({ ...p, settings: unrecorded as RunSettings }, settings)).toBe(false);
  // Parked before secret names were recorded: not continued.
  const { secrets: _s, ...older } = settings;
  expect(continuable({ ...p, settings: older as RunSettings }, settings)).toBe(false);
  // A worktree run needs the parked worktree.
  const wt: RunSettings = { ...settings, worktree: true };
  expect(continuable({ ...p, settings: wt }, wt)).toBe(false);
  expect(continuable({ ...p, settings: wt, worktree: { repo: "/r", path: "/w", branch: "b", base: "origin/main" } }, wt)).toBe(true);
});

describe("parked conversations survive crashes and failed settles", () => {
  const settings: RunSettings = { workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", runtimeMode: "full-access", worktree: false, secrets: [], sensitive: false, transcript: "maximum" };
  const p: Parked = { threadId: "th_1", claimId: "cl_old", t3ThreadId: "t3-old", settings, parkedAt: 0 };
  const launch = (extra: Partial<Live>): Live => ({ claimId: "cl_new", threadId: "th_1", member: "claude", kind: "agent", continuing: { ...p }, ...extra });

  test("a launch that took a parked conversation and crashed before attaching it gives it back", () => {
    // Crashed at the run-state check (no T3 thread yet), or after choosing a fresh conversation.
    for (const l of [launch({}), launch({ t3ThreadId: "t3-fresh" })]) {
      const parked = new Map<string, Parked>();
      expect(reclaimParked([l], parked)).toBe(true);
      expect(parked.get("cl_old")?.t3ThreadId).toBe("t3-old");
      expect(l.continuing).toBeUndefined();
    }
  });

  test("an attached conversation, or one already being released, is not given back twice", () => {
    const attached = new Map<string, Parked>();
    expect(reclaimParked([launch({ t3ThreadId: "t3-old" })], attached)).toBe(false);
    expect(attached.size).toBe(0);
    const releasing = new Map<string, Parked>([["cl_old", { ...p, releasing: 1 }]]);
    expect(reclaimParked([launch({ t3ThreadId: "t3-fresh" })], releasing)).toBe(false);
    expect(releasing.get("cl_old")?.releasing).toBe(1);
  });

  test("a settle that fails is reported for a retry; a later one, or a missing conversation, completes it", async () => {
    let calls = 0;
    const flaky = {
      settle: async () => {
        if (calls++ === 0) throw new Error("T3 RPC timeout");
      },
      runState: async () => ({ running: false, runId: null, failed: false, usageLimited: false }),
    };
    expect(await settleParked(flaky, p)).toBe(false);
    expect(await settleParked(flaky, p)).toBe(true);
    const gone = {
      settle: async () => {
        throw new Error("thread not found");
      },
      runState: async () => {
        throw new Error("T3 /api/orchestration/threads/t3-old?turnLimit=1: HTTP 404");
      },
    };
    expect(await settleParked(gone, p)).toBe(true);
  });
});

test("a run's T3 title is the step and the work, at most 80 characters", () => {
  const thread = { id: "th_x", title: "Loop: QA: Fix: QA: Ship it", channel: "ch", channel_path: "mue/my-work/loop", config_rev: "r1", trust: "trusted", sensitive: false };
  expect(t3Title({ ...thread, channel_title: "Loop", lineage_title: "Ship it" })).toBe("Loop · Ship it");
  const long = t3Title({ ...thread, channel_title: "QA", lineage_title: `Project leads, step 5: ${"department ".repeat(10)}` });
  expect(long).toHaveLength(80);
  expect(long).toStartWith("QA · Project leads, step 5: department");
  expect(long).toEndWith("…");
  // A lead offer (and an older server) sends neither: the offer's own title, without a "Mue: " prefix.
  expect(t3Title({ ...thread, title: "Lead: Project leads" })).toBe("Lead: Project leads");
});

test("a run's T3 title keeps 79 and 80 characters whole and cuts 81 to 80", () => {
  const thread = { id: "th_x", title: "x", channel: "ch", channel_path: "mue/my-work/loop", config_rev: "r1", trust: "trusted", sensitive: false, channel_title: "QA" };
  const of = (n: number) => t3Title({ ...thread, lineage_title: "a".repeat(n - "QA · ".length) });
  expect(of(79)).toBe(`QA · ${"a".repeat(74)}`);
  expect(of(80)).toBe(`QA · ${"a".repeat(75)}`);
  expect(of(81)).toBe(`QA · ${"a".repeat(74)}…`);
});

test("a run's T3 title is cut between whole characters, never inside an emoji or a ZWJ sequence", () => {
  const thread = { id: "th_x", title: "x", channel: "ch", channel_path: "mue/my-work/loop", config_rev: "r1", trust: "trusted", sensitive: false };
  const titles = [
    t3Title({ ...thread, channel_title: "Ops", lineage_title: "😀".repeat(50) }),
    t3Title({ ...thread, channel_title: "QA", lineage_title: `${"a".repeat(73)}🚀 launch…` }),
    t3Title({ ...thread, channel_title: "QA", lineage_title: `${"a".repeat(70)}👨‍👩‍👧 and 🇨🇦 too` }),
  ];
  for (const t of titles) {
    expect(t).not.toMatch(/\p{Cs}/u); // well-formed: no lone surrogate
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t).toEndWith("…");
  }
  expect(titles[0]).toBe(`Ops · ${"😀".repeat(36)}…`);
  expect(titles[1]).toBe(`QA · ${"a".repeat(73)}…`);
  // The family emoji (8 code units) would straddle the cut: it goes whole, with no stray joiner left behind.
  expect(titles[2]).toBe(`QA · ${"a".repeat(70)}…`);
});

test("T3's providers: the effort option is the one named for effort, or the one marked as reasoning; the others are options", () => {
  const select = (id: string, levels: string[], extra: Record<string, unknown> = {}) =>
    ({ id, label: id, type: "select", options: levels.map((l) => ({ id: l, label: l })), ...extra });
  const config = {
    providers: [
      { instanceId: "claudeAgent", enabled: true, status: "ready", models: [{ slug: "claude-opus-5-5", capabilities: { optionDescriptors: [select("effort", ["low", "high"]), { id: "fastMode", label: "Fast", type: "boolean" }] } }] },
      { instanceId: "codex", enabled: true, status: "ready", models: [{ slug: "gpt-6.1-sol", capabilities: { optionDescriptors: [select("reasoningEffort", ["medium", "high"]), select("serviceTier", ["default", "priority"]), select("none", []), { id: "later", type: "slider" }] } }] },
      // Antigravity (ACP) names it thinking_level; T3 marks it role "reasoning". An agent's own mode, which can skip approvals, is never an option.
      { instanceId: "antigravity", enabled: true, status: "ready", supportedRuntimeModes: ["approval-required", "auto", "full-access"], models: [
        { slug: "gemini-4-neon", capabilities: { optionDescriptors: [select("mode", ["fast", "plan"]), select("thinking_level", ["low", "medium", "high", "xhigh"], { role: "reasoning" })] } },
        { slug: "gpt-oss-120b-medium", capabilities: { optionDescriptors: [{ id: "autopilot", type: "boolean", role: "mode" }] } },
      ] },
      // Not ready (T3 after a restart, before a session or a refresh) or disabled: not offered.
      { instanceId: "grok", enabled: false, status: "ready", models: [] },
      { instanceId: "cursor", enabled: true, status: "warning", models: [] },
    ],
  };
  expect(providersOf(config)).toEqual([
    { id: "claudeAgent", runtimeModes: null, models: [{ slug: "claude-opus-5-5", effortOption: "effort", efforts: ["low", "high"], options: [{ id: "fastMode", type: "boolean" }] }] },
    { id: "codex", runtimeModes: null, models: [{ slug: "gpt-6.1-sol", effortOption: "reasoningEffort", efforts: ["medium", "high"], options: [{ id: "serviceTier", type: "select", values: ["default", "priority"] }] }] },
    { id: "antigravity", runtimeModes: ["approval-required", "auto", "full-access"], models: [
      { slug: "gemini-4-neon", effortOption: "thinking_level", efforts: ["low", "medium", "high", "xhigh"] },
      { slug: "gpt-oss-120b-medium", effortOption: null, efforts: [] },
    ] },
  ]);
});

test("a conversation is created with the effort and the options in T3's model selection", async () => {
  const sent: Record<string, any>[] = [];
  const t3 = new T3("http://t3.test", "token");
  t3.dispatch = async (c) => void sent.push(c);
  const base = { threadId: "t", projectId: "p", title: "T", provider: "claudeAgent", model: "m", branch: null, worktreePath: null, runtimeMode: "auto" };
  await t3.createThread({ ...base, effort: { option: "effort", value: "high" }, options: [{ id: "fastMode", value: true }, { id: "tier", value: "priority" }] });
  await t3.createThread({ ...base, effort: null, options: [{ id: "fastMode", value: false }] });
  await t3.createThread({ ...base, effort: null });
  expect(sent.map((c) => c["modelSelection"])).toEqual([
    { instanceId: "claudeAgent", model: "m", options: [{ id: "effort", value: "high" }, { id: "fastMode", value: true }, { id: "tier", value: "priority" }] },
    { instanceId: "claudeAgent", model: "m", options: [{ id: "fastMode", value: false }] },
    { instanceId: "claudeAgent", model: "m" },
  ]);
});

test("a failed run's error item reads as a sign-in failure only when the provider could not sign in", () => {
  const err = (failure: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "error", runId: "r", failure, ...extra });
  // Claude Code's authentication_failed, as T3 words it, and as the CLI prints it.
  const t3Claude = "Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run `claude auth login` on this environment's machine, then start a new thread.";
  expect(authFailureOf(err({ class: "provider_error", message: t3Claude, code: null }))).toBe(t3Claude);
  const cli = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again";
  expect(authFailureOf(err({ class: "provider_error", message: cli, code: "error_during_execution" }))).toBe(cli);
  expect(authFailureOf(err({ class: "unknown", message: "Invalid API key · Please run /login" }))).toBe("Invalid API key · Please run /login");
  expect(authFailureOf(err({ class: "provider_error", message: "API Error: 401 OAuth token has expired." }))).toBeDefined();
  expect(authFailureOf(err({ class: "provider_error", message: "Codex is not signed in." }))).toBeDefined();
  // "sign in again" and an API's authentication_error, in any provider's words.
  expect(authFailureOf(err({ class: "provider_error", message: "Your session has ended. Please sign in again to continue." }))).toBeDefined();
  expect(authFailureOf(err({ class: "unknown", message: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' }))).toBeDefined();
  expect(authFailureOf(err({ class: "provider_error", message: "API Error: 401 authentication_error" }))).toBeDefined();
  expect(authFailureOf(err({ class: "transport_error", message: "authentication_error while reconnecting; sign in again" }))).toBeUndefined();
  // Codex: its `unauthorized` code whatever the words, "signing in again", and a rejected key or credentials.
  const codex = "unexpected status 401: token refresh failed";
  expect(authFailureOf({ id: "i", type: "error", runId: "r", title: "Codex error", failure: { class: "provider_error", message: codex, code: "unauthorized", retryable: false } })).toBe(codex);
  expect(authFailureOf(err({ class: "unknown", message: "Request failed", code: "unauthorized" }))).toBe("Request failed");
  expect(authFailureOf(err({ class: "provider_error", message: "Your access token could not be refreshed. Please try signing in again." }))).toBeDefined();
  expect(authFailureOf(err({ class: "provider_error", message: "Incorrect API key provided: sk-***." }))).toBeDefined();
  expect(authFailureOf(err({ class: "provider_error", message: "The provider rejected the configured credentials." }))).toBeDefined();
  expect(authFailureOf(err({ class: "transport_error", message: "connection reset", code: "unauthorized" }))).toBeUndefined();
  // An account T3 says to verify (Antigravity's VALIDATION_REQUIRED) cannot run either.
  expect(authFailureOf(err({ class: "permission_error", message: "Verify your Google account, then retry this turn.", code: "VALIDATION_REQUIRED" }))).toBe("Verify your Google account, then retry this turn.");
  // Anything else is an ordinary failure.
  expect(authFailureOf(err({ class: "provider_error", message: "Claude API is overloaded (529). Try again shortly." }))).toBeUndefined();
  expect(authFailureOf(err({ class: "transport_error", message: "There was a network issue connecting to Antigravity. Retry this turn." }))).toBeUndefined();
  expect(authFailureOf(err({ class: "validation_error", message: "Message is too long" }))).toBeUndefined();
  expect(authFailureOf(err({ class: "usage_limit", message: "Claude usage limit reached." }))).toBeUndefined();
  // A transport error that happens to mention a login is not one.
  expect(authFailureOf(err({ class: "transport_error", message: "network error after claude auth login" }))).toBeUndefined();
});
