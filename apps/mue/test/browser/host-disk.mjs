// A wrapper's free disk on People (/settings) and Operations Health (/ops), at each width: plain text with exact
// figures on hover while there is room, a warning chip under 5 GiB, and nothing at all once a hello reports none (an
// older wrapper). It enrols its own agent's wrapper under a run-unique handle and removes the agent in `finally`.
// A Playwright script, not run by `bun test`. Point it at a throwaway server only (test/browser/run.sh host-disk).
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/host-disk.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_SHOTS (screenshots per width).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`host-disk.mjs needs ${missing.join(", ")}`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,390").split(",").map(Number);
const SHOTS = process.env.MUE_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const api = async (method, path, body, token = TOKEN) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};

const results = [];
const check = (name, ok, extra) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
};

const GiB = 1024 ** 3;
const AGENT = `dk${Date.now().toString(36)}`;
let browser;
try {
  await api("POST", "/v1/people/invite", { handle: AGENT, name: AGENT, kind: "agent" });
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "host", handle: AGENT });
  const { token: hostToken } = await api("POST", "/v1/host/enrol", { ticket, instance_id: "disk-probe" }, "");
  const hello = (disk) => api("POST", "/v1/host/hello", { version: "test", workspaces: [], runs: [], capacity: 1, ...(disk ? { disk } : {}) }, hostToken);
  const beat = (disk) => api("POST", "/v1/host/heartbeat", { claims: [], disk }, hostToken);

  browser = await chromium.launch({ executablePath: CHROMIUM });
  const me = await api("GET", "/v1/me");
  const pages = {
    people: { path: "/settings", row: (p) => p.locator(".member-row").filter({ hasText: `@${AGENT}` }) },
    ops: { path: "/ops", row: (p) => p.locator(".row").filter({ has: p.locator(".row-title", { hasText: `@${AGENT}` }) }) },
  };
  for (const width of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
    const { ticket: login } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle: me.member.handle });
    const lp = await ctx.newPage();
    await lp.goto(`${BASE}/login?t=${encodeURIComponent(login)}`);
    await lp.waitForLoadState("networkidle").catch(() => {});
    await lp.close();
    const look = async (state) => {
      for (const [name, pg] of Object.entries(pages)) {
        const page = await ctx.newPage();
        const errors = [];
        page.on("pageerror", (e) => errors.push(String(e)));
        await page.goto(BASE + pg.path);
        const row = pg.row(page);
        await row.first().waitFor({ timeout: 15000 });
        const disk = row.locator(".disk-free");
        const label = `${width} ${name} ${state}`;
        if (state === "ok") {
          check(`${label}: free disk shown as text`, (await disk.textContent())?.trim() === "42 GB free", await disk.textContent());
          check(`${label}: exact figures on hover`, (await disk.getAttribute("title")) === "42 GB free of 200 GB (45,097,156,608 of 214,748,364,800 bytes)", await disk.getAttribute("title"));
          check(`${label}: no warning chip`, !(await disk.evaluate((e) => e.classList.contains("chip"))));
        } else if (state === "low") {
          check(`${label}: low disk is a warning chip`, await disk.evaluate((e) => e.classList.contains("chip") && e.classList.contains("st-waiting")));
          check(`${label}: says it is low`, (await disk.textContent())?.trim() === "3.0 GB free (low)", await disk.textContent());
        } else {
          check(`${label}: nothing shown when unreported`, (await disk.count()) === 0);
          check(`${label}: the row still renders`, (await row.first().textContent())?.includes(`@${AGENT}`));
        }
        check(`${label}: no horizontal scroll`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]));
        if (state !== "none") {
          const box = await disk.boundingBox();
          check(`${label}: disk text inside the viewport`, box && box.x >= 0 && box.x + box.width <= width, box);
        }
        check(`${label}: no page errors`, !errors.length, errors);
        if (SHOTS) await row.first().screenshot({ path: `${SHOTS}/${name}-${state}-${width}.png` });
        await page.close();
      }
    };
    await hello({ free_bytes: 42 * GiB, total_bytes: 200 * GiB });
    await look("ok");
    await beat({ free_bytes: 3 * GiB, total_bytes: 200 * GiB });
    await look("low");
    await hello(null);
    await look("none");
    await ctx.close();
  }
} catch (e) {
  check("suite ran", false, String(e?.stack ?? e));
} finally {
  await browser?.close();
  await api("POST", `/v1/people/${AGENT}/remove`, {}).catch((e) => console.log(`cleanup: ${e.message}`));
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
