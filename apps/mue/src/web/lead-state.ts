// Whether the lead got your message: the project page's line for the lead's latest wake, from
// `lead_state` on `projects.get`. Pure, so it is tested without the page.

export interface LeadWakeState {
  state: "waking" | "awake" | "idle" | "stopped" | "failed";
  at: string;
  reason: string | null;
  retry_at: string | null;
}

/** Why a wake did not finish, in words (the server's end reasons for a lead's wake). */
const REASONS: Record<string, string> = {
  offer_lapsed: "its wrapper did not start it in time",
  run_failed: "its run failed to start or crashed",
  run_ended_without_exit: "its run stopped before its turn was over",
  lost: "its wrapper stopped answering",
  host_terminating: "its wrapper restarted",
  limit_exhausted: "its provider's usage limit was reached",
  runner_stopped: "its cloud runner was stopped",
  runner_removed: "its cloud runner was taken out of the configuration",
  budget_spent: "it reached its budget, or its runner's, for this month",
  spend_hidden: "its cloud account does not say what it spends, so no budget can be held",
  auth_failed: "its provider could not sign in on its wrapper",
};

const time = (iso: string, now: Date) => {
  const d = new Date(iso);
  const sameDay = d.toDateString() === now.toDateString();
  return d.toLocaleString([], sameDay ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
};

/** Where a lead on a cloud runner is (`lead_runtime`, ADR 0028): `text` says more than its last wake does while that is not under way. */
export interface LeadRuntime { reach: string; text: string | null; open: { label: string; url: string } | null }

/** What the conversation says of its lead now: a wait for a free slot, a computer that is paused, being made or gone, else its latest wake. */
export function leadLine(s: LeadWakeState | null | undefined, at: LeadRuntime | null | undefined, lead: string, now = new Date()): { text: string; failed: boolean } | null {
  const last = leadStateText(s, lead, now);
  if (!at?.text || last?.failed || (s?.state === "awake" && at.reach !== "provisioning")) return last;
  return { text: at.text, failed: false };
}

/** The line, and whether it is a problem; null when the lead has never woken. */
export function leadStateText(s: LeadWakeState | null | undefined, lead: string, now = new Date()): { text: string; failed: boolean } | null {
  if (!s) return null;
  switch (s.state) {
    case "waking":
      return { text: `Waking @${lead}…`, failed: false };
    case "awake":
      return { text: `@${lead} is awake since ${time(s.at, now)}`, failed: false };
    case "idle":
      return { text: `@${lead} last woke at ${time(s.at, now)}`, failed: false };
    case "stopped":
      return { text: `@${lead}'s last wake was stopped: current rules no longer admit it`, failed: true };
    case "failed": {
      const why = (s.reason && REASONS[s.reason]) ?? s.reason ?? "it did not finish";
      const retry = s.reason === "budget_spent" || s.reason === "spend_hidden" ? "it wakes again once it may spend more" : s.reason?.startsWith("runner_") ? "it wakes again once a runner is on for it" : !s.retry_at || new Date(s.retry_at) <= now ? "retrying now" : `retrying at about ${time(s.retry_at, now)}`;
      return { text: `@${lead}'s wake failed: ${why}; ${retry}. Your messages are kept for it.`, failed: true };
    }
  }
}
