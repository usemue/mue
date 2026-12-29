// Provider session logs as Claude Code and Codex write them, grown line by line in a temporary root (ADR 0017, L5).
// What a probe of the real logs found, and these mocks copy:
// - Claude Code: `~/.claude/projects/<escaped cwd>/<session>.jsonl`, subagents in `<session>/subagents/agent-*.jsonl`.
//   Each assistant line has `message.id` and `message.usage` {input_tokens (uncached), cache_creation_input_tokens,
//   cache_read_input_tokens, output_tokens}. One message spans several lines repeating the same usage: count each
//   `message.id` once.
// - Codex: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`; lines `{"type":"event_msg","payload":{"type":"token_count",
//   "info":{"total_token_usage":{input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, …}}}}` are
//   cumulative, and `input_tokens` INCLUDES cached input: uncached = input − cached − cache_write.
// - The first prompt of every Mue run holds the claim's token file path, so its claim ID: a run's log is the one with
//   that ID in its first ~64 KB, among those modified since the claim started.
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

export type ClaudeUsage = { input_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number; output_tokens: number };
export type CodexTotal = { input_tokens: number; cached_input_tokens: number; cache_write_input_tokens: number; output_tokens: number };

const line = (o: unknown) => `${JSON.stringify(o)}\n`;

export function providerLogs() {
  const root = mkdtempSync(`${tmpdir()}/mue-usage-`);
  const roots = { claude: `${root}/claude/projects`, codex: `${root}/codex/sessions` };

  /** A Claude Code session under `cwd` whose first line is `prompt`; `lines` repeats each message as streaming does. */
  const claudeSession = (cwd: string, session: string, prompt: string) => {
    const dir = `${roots.claude}/${cwd.replace(/[^A-Za-z0-9]/g, "-")}`;
    mkdirSync(dir, { recursive: true });
    const path = `${dir}/${session}.jsonl`;
    writeFileSync(path, line({ type: "user", sessionId: session, message: { role: "user", content: prompt } }));
    const assistant = (file: string) => (id: string, usage: ClaudeUsage, lines = 1) => {
      for (let i = 0; i < lines; i++) appendFileSync(file, line({ type: "assistant", sessionId: session, message: { id, role: "assistant", content: [{ type: "text", text: `part ${i}` }], usage } }));
    };
    return {
      path,
      assistant: assistant(path),
      /** A subagent's own log beside the session (its first prompt is the subagent's, not the run's). */
      subagent: (name: string) => {
        const sub = `${dir}/${session}/subagents/agent-${name}.jsonl`;
        mkdirSync(`${dir}/${session}/subagents`, { recursive: true });
        writeFileSync(sub, line({ type: "user", isSidechain: true, message: { role: "user", content: "a subagent's task" } }));
        return { path: sub, assistant: assistant(sub) };
      },
      /** Bytes with no newline yet: a line still being written. */
      partial: (text: string) => appendFileSync(path, text),
    };
  };

  /** A Codex rollout dated `at` (local date, as Codex files them) whose first user message is `prompt`. */
  const codexRollout = (at: Date, name: string, prompt: string) => {
    const pad = (n: number) => String(n).padStart(2, "0");
    const dir = `${roots.codex}/${at.getFullYear()}/${pad(at.getMonth() + 1)}/${pad(at.getDate())}`;
    mkdirSync(dir, { recursive: true });
    const path = `${dir}/rollout-${name}.jsonl`;
    writeFileSync(path, line({ type: "session_meta", payload: { id: name, cwd: "/repo" } }) + line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } }));
    return {
      path,
      /** A cumulative token count, as Codex writes after each model call. */
      tokenCount: (total: CodexTotal) => appendFileSync(path, line({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { ...total, reasoning_output_tokens: 0, total_tokens: total.input_tokens + total.output_tokens } } } })),
      partial: (text: string) => appendFileSync(path, text),
    };
  };

  return { root, roots, claudeSession, codexRollout };
}
