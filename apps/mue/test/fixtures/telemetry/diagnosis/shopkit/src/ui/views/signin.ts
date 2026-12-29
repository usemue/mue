// The sign-in page (demo accounts).
import { DEMO_ACCOUNTS } from "../../session";
import { actionButton } from "../html";

export function renderSignIn(): string {
  const buttons = DEMO_ACCOUNTS.map((a) => actionButton("sign-in", `Sign in as ${a.label}`, { user: a.id }, { kind: "primary" }));
  return `<section class="signin"><h2>Sign in</h2><p>Pick a demo account.</p>${buttons.join(" ")}</section>`;
}
