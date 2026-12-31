// Linking a chat account in the browser (ADR 0016):
//   L1 Signed in, a member opening a link code sees which outside account it is and, in the confirmation line, their
//      own handle ("@<handle>"). (No connector runs here, so the code's preview is answered by the page's route.)
//   L2 Ops shows an admin the Connectors section (none configured on a fresh server) and the linked accounts list.
//   L3 Confirming goes to the server's /connectors/<name>/link of a configured connector; without a claim cookie it
//      lands back on the link page saying the link was not made, never on an error page.
//   L4 Back from the platform, `?result=linked` says so.
// A Playwright script, not run by `bun test`. Point it at a throwaway server only (test/browser/run.sh link-page).
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/link-page.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium).
import { createRequire } from "node:module";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`link-page.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);

const api = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};

let failed = false;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed = true;
};

const handle = (await api("GET", "/v1/me")).member.handle;
const browser = await chromium.launch({ executablePath: process.env.MUE_CHROMIUM ?? "/usr/bin/chromium" });
try {
  const page = await (await browser.newContext()).newPage();
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle });
  await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));

  await page.route("**/v1/links/preview*", (r) => r.fulfill({ json: { connector: "chat", workspace: "T0TEST", user: "U0TEST", name: "Test Person", linked_to_you: false, linked_to_other: false } }));
  await page.route("**/v1/links", (r) => (r.request().method() === "POST" ? r.fulfill({ json: { connector: "chat", redirect: `${BASE}/connectors/chat/link` } }) : r.continue()));
  await page.goto(`${BASE}/link?code=abc123`);
  const line = await page.getByText("to your account,").innerText({ timeout: 15_000 });
  check("L1 the confirmation line names the outside account and the member", line.includes("Test Person") && line.includes(`@${handle}?`), JSON.stringify(line));

  await page.goto(`${BASE}/ops`);
  await page.locator("#ops-connectors").waitFor({ timeout: 15_000 });
  const empty = await page.getByText("No connectors.").isVisible();
  const linked = await page.getByText("Nobody has linked a chat account yet.").isVisible();
  check("L2 Ops shows the Connectors section and its linked accounts to an admin", empty && linked);

  // The server answers 404 for a connector nobody configured. No adapter runs under this name, so nothing leaves the host.
  const d = await api("POST", "/v1/config/drafts", { title: "a connector", files: {
    "secrets.yaml": "chat-app: { description: chat app }\n",
    "ops/connectors.yaml": "chat:\n  apps:\n    lead:\n      project: lead\n      home_channel: C0TEST\n      secret: chat-app\n",
  } });
  await api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });
  await page.goto(`${BASE}/link?code=abc123`);
  await page.getByRole("button", { name: "Link with chat" }).click();
  await page.waitForURL((u) => u.pathname === "/link" && u.searchParams.has("result"), { timeout: 15_000 });
  const said = await page.getByRole("status").first().innerText();
  check("L3 without a claim the link page says it was not linked", new URL(page.url()).searchParams.get("result") === "expired" && said.startsWith("Not linked"), JSON.stringify(said));

  await page.goto(`${BASE}/link?result=linked`);
  const done = await page.getByRole("status").first().innerText({ timeout: 15_000 });
  check("L4 back from the platform, linked", done.startsWith("Linked."), JSON.stringify(done));
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
