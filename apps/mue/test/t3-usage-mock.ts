// A fake T3 Code for the wrapper's spend tests (ADR 0017): the surface the host tests fake (runs, interrupts, settles),
// plus each conversation's provider turns, whose `turnTokenUsage` (on finished turns only) is read through the same
// parser as the real client's (`turnUsageOf`). A running turn carries only a context snapshot (`tokenUsage`), not spend.
import type { HostT3 } from "../src/host/main.ts";
import { turnUsageOf } from "../src/host/t3.ts";

/** As T3 records it; `otherUsage` is its subagents' (input and output only, as seen live on 2026-12-07). */
export type TurnTokenUsage = { inputTokens: number; cachedInputTokens: number; cacheCreationTokens: number; outputTokens: number; reasoningTokens?: number; otherUsage?: { inputTokens: number; outputTokens: number } };

export function fakeT3(root: string, onSend: (threadId: string, text: string) => void = () => {}) {
  const running = new Set<string>();
  const log: { op: string; threadId: string; text?: string }[] = [];
  const turns = new Map<string, Record<string, unknown>[]>();
  const t3: HostT3 = {
    projects: async () => [{ id: "p1", title: "monorepo", workspaceRoot: root }],
    providers: async () => [{ id: "claudeAgent", runtimeModes: null, models: [{ slug: "claude-opus-5-5", effortOption: "effort", efforts: ["high"] }] },
      { id: "codex", runtimeModes: null, models: [{ slug: "gpt-5", effortOption: "effort", efforts: ["high"] }] }],
    runState: async (id) => ({ running: running.has(id), runId: "run", failed: false, usageLimited: false }),
    transcript: async (id) => ({ summary: `SUMMARY of ${id}`, text: "…" }),
    fullTranscript: async (id) => JSON.stringify({ threadId: id, items: [] }),
    createThread: (async (i: { threadId: string }) => void log.push({ op: "create", threadId: i.threadId })) as never,
    sendMessage: (async (threadId: string, _id: string, text: string) => {
      log.push({ op: "send", threadId, text });
      running.add(threadId);
      onSend(threadId, text);
    }) as never,
    settle: (async (threadId: string) => void log.push({ op: "settle", threadId })) as never,
    interrupt: (async (threadId: string) => {
      log.push({ op: "interrupt", threadId });
      running.delete(threadId);
    }) as never,
    turnUsage: async (id) => {
      log.push({ op: "turnUsage", threadId: id });
      return turnUsageOf({ projection: turns.has(id) ? { providerTurns: turns.get(id) } : {} });
    },
  };
  return {
    t3, running, log, turns,
    /** A provider turn: running (a context snapshot only) or completed (with its spend). */
    turn: (threadId: string, status: "running" | "completed", usage: TurnTokenUsage) => {
      const t = status === "running" ? { status, tokenUsage: { usedTokens: usage.inputTokens } } : { status, turnTokenUsage: { reasoningTokens: 0, hasSubagents: false, usageStatus: "final", ...usage } };
      turns.set(threadId, [...(turns.get(threadId) ?? []), t]);
    },
  };
}
