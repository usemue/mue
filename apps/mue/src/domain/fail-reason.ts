// Why a thread failed, in words: shared by the web and the CLI (ADR 0010).
const FAIL_REASONS: Record<string, string> = {
  run_ended_without_exit: "The agent's run ended without an exit",
  run_failed: "The agent's run errored",
  launch_failed: "No agent started the run",
  lost: "The run stopped reporting and was lost",
  killed: "Stopped by a kill switch",
  script_error: "The script step failed",
  wrapper_restarted: "The wrapper restarted while the script ran",
};

/**
 * Why a thread failed, in words (ADR 0010): a run outcome named by its `fail_reason` code, a `fail` exit
 * (its name, with the reason given), or an operator's Mark failed (the reason they typed).
 */
export function failReason(t: { exit?: string | null; fail_reason?: string | null }): { label: string; code: string; detail: string | null } {
  const code = t.fail_reason ?? "";
  if (FAIL_REASONS[code]) return { label: FAIL_REASONS[code]!, code, detail: null };
  if (t.exit) return { label: `Took the ${t.exit.replace(/_/g, " ")} exit`, code: t.exit, detail: t.fail_reason ?? null };
  return { label: "Marked failed by an operator", code: "operator", detail: t.fail_reason ?? null };
}
