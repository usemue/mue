// Approving the machine your own agent runs on (ADR 0027), /agent/connect:
//   C1 Approved, the page waits for the machine; once the request has run out, it says so instead of "Nothing more to do".
//   C2 A look that fails for another reason (the server restarting) keeps the page as it was.
//   C4 An approval the server refuses shows its sentence for people, never the command line's, and can be tried again.
//   C3 Signed out, a passkey sign-in goes on to the same link, its code included.
// The request and the passkey's answers come from the page's routes: no machine asks here, and an IP address has no passkeys.
// A Playwright script, not run by `bun test`. Point it at a throwaway server only (test/browser/run.sh agent-connect).
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/agent-connect.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium).
import { createRequire } from "node:module";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`agent-connect.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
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
const signIn = async (page) => {
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle });
  await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
};
const ASK = {
  state: "approved", check: "AC-34", machine: { name: "test-laptop", os: "linux", arch: "x64", runtime_mode: "full-access" }, from: "203.0.113.7",
  asked_at: new Date().toISOString(), runs: ["codex:gpt-6:high"], workspaces: ["home"], agent: { handle: "test-agent", replaces: false },
};
const LINK = "/agent/connect?code=abc_-1";
const REQUEST = (u) => u.pathname === "/v1/me/agent/connect";

const browser = await chromium.launch({ executablePath: process.env.MUE_CHROMIUM ?? "/usr/bin/chromium" });
try {
  {
    const page = await (await browser.newContext()).newPage();
    await signIn(page);
    let answer = { json: ASK }, looks = 0;
    await page.route(REQUEST, (r) => { looks++; return r.fulfill(answer); });
    await page.goto(BASE + LINK);
    const waiting = page.getByText("Nothing more to do here");
    await waiting.waitFor({ timeout: 15_000 });

    const looked = async () => { const n = looks; while (looks < n + 2) await page.waitForTimeout(100); };
    answer = { status: 503, json: { code: "unavailable", title: "restarting" } };
    await looked();
    check("C2 a look that fails keeps the page", await waiting.isVisible());

    answer = { status: 404, json: { code: "connect_gone", title: "this request was used or is older than 15 minutes: run mue host connect again", ui: "This link was already used or is older than 15 minutes. Ask your agent for a new one." } };
    const error = page.getByRole("alert");
    await error.waitFor({ timeout: 15_000 }).catch(() => {});
    check("C1 once it has run out, the page says so", (await error.count()) === 1 && (await error.innerText()) === answer.json.ui && !(await waiting.isVisible()));
  }
  {
    const page = await (await browser.newContext()).newPage();
    await signIn(page);
    const refusal = { status: 422, json: { code: "bad_run", title: "run.workspace: name one; 'any' is not a workspace", ui: "Mue cannot use a workspace named \"any\". Choose another, or rename that project in T3 Code." } };
    await page.route(REQUEST, (r) => r.fulfill(r.request().method() === "POST" ? refusal : { json: { ...ASK, state: "waiting", workspaces: ["any"] } }));
    await page.goto(BASE + LINK);
    const approve = page.getByRole("button", { name: "Connect and start" });
    await approve.click();
    const error = page.getByRole("alert");
    await error.waitFor({ timeout: 15_000 }).catch(() => {});
    check("C4 a refused approval says why, for people", (await error.count()) === 1 && (await error.innerText()) === refusal.json.ui && (await approve.isEnabled()));
  }
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(() => {
      const bytes = new Uint8Array([1]).buffer;
      navigator.credentials.get = async () => ({ id: "AQ", rawId: bytes, type: "public-key", authenticatorAttachment: "platform", getClientExtensionResults: () => ({}), response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes, userHandle: null } });
    });
    await page.route(REQUEST, (r) => r.fulfill({ json: { ...ASK, state: "waiting" } }));
    await page.route("**/v1/passkeys/login/options", (r) => r.fulfill({ json: { flow: "f", options: { challenge: "AQ", rpId: "127.0.0.1", allowCredentials: [] } } }));
    await page.route("**/v1/passkeys/login/verify", async (r) => {
      const other = await context.newPage();
      await signIn(other);
      await other.close();
      await r.fulfill({ json: {} });
    });
    await page.goto(BASE + LINK);
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    const asks = page.getByRole("heading", { name: "Connect this machine to your agent?" });
    await asks.waitFor({ timeout: 15_000 }).catch(() => {});
    const at = new URL(page.url());
    check("C3 signing in with a passkey goes on to the link", (await asks.isVisible()) && at.pathname + at.search === LINK, page.url());
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
