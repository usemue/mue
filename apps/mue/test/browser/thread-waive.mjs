// Waive from the thread page: a hard `after:` dependency offers "Make soft (waive)" to whoever may operate the thread
// (here a channel admin), not to a plain reader. The thread it waits on says, by Cancel, that a plain cancel leaves its
// hard dependent blocked; once it is cancelled the dependent stays blocked, and after the waive the row reads soft and
// the thread is ready. A Playwright script, not run by
// `bun test`. It seeds its own channels and members under a run-unique prefix and removes them in `finally`. Point it
// at a throwaway server only.
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/thread-waive.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_SHOTS (screenshots of failures).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`thread-waive.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,390").split(",").map(Number);
const SHOTS = process.env.MUE_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const api = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};
const applyConfig = async (files, title) => {
  const d = await api("POST", "/v1/config/drafts", { files, title });
  return api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });
};
const thread = (id) => api("GET", `/v1/threads/${id}`);

const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};

// ---- Fixtures: a source channel whose `split` exit makes First and Second in DST, Second `after: [first]` (hard).
const P = `tw${Date.now().toString(36)}`;
const SRC = `${P}-src`, DST = `${P}-dst`;
const READER = `${P}-reader`, CHADMIN = `${P}-chadmin`;
const created = { members: [], threads: [], channels: false };

async function seed() {
  for (const h of [READER, CHADMIN]) {
    await api("POST", "/v1/people/invite", { handle: h, name: h, kind: "human" });
    created.members.push(h);
  }
  await applyConfig({
    [`channels/${SRC}/channel.yaml`]: `schema: 1\nid: ch_${P}src\ntitle: Waive source (${P})\nprocess:\n  exits:\n    split:\n      kind: settle\n      summary: { required: false }\n      create:\n        - { id: first, channel: /${DST}, title: "First {{thread.title}}" }\n        - { id: second, channel: /${DST}, title: "Second {{thread.title}}", after: [first] }\n`,
    [`channels/${DST}/channel.yaml`]: `schema: 1\nid: ch_${P}dst\ntitle: Waive target (${P})\naccess:\n  grants:\n    read: [member:${READER}]\n    admin: [member:${CHADMIN}]\n`,
  }, `thread-waive ${P}`);
  created.channels = true;
}

/** First and Second, Second blocked on First by a hard dependency. */
async function pair(tag) {
  const src = await api("POST", `/v1/channels/${encodeURIComponent(SRC)}/threads`, { title: tag, body: "" });
  created.threads.push(src.id);
  await api("POST", `/v1/threads/${src.id}/claim`, {});
  await api("POST", `/v1/threads/${src.id}/exit`, { exit: "split" });
  const kids = (await thread(src.id)).children;
  const first = kids.find((k) => k.title.startsWith("First"));
  const second = kids.find((k) => k.title.startsWith("Second"));
  created.threads.push(first.id, second.id);
  return { first, second };
}

async function cleanup() {
  for (const t of created.threads.reverse()) await api("POST", `/v1/threads/${t}/cancel`, {}).catch(() => {});
  if (created.channels) await applyConfig({ [`channels/${SRC}/channel.yaml`]: null, [`channels/${DST}/channel.yaml`]: null }, `thread-waive ${P}: clean up`).catch((e) => console.log(`cleanup: channels kept (${e.message.slice(0, 160)})`));
  for (const h of created.members) await api("POST", `/v1/people/${h}/remove`, {}).catch(() => {});
}

async function signIn(browser, handle, width) {
  const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.close();
  return ctx;
}

async function open(ctx, path) {
  const page = await ctx.newPage();
  const s = { page, dialogs: [], errors: [] };
  page.on("dialog", async (d) => { s.dialogs.push(d.message()); await d.accept().catch(() => {}); });
  page.on("pageerror", (e) => s.errors.push(String(e)));
  await page.goto(BASE + path);
  await page.locator("h1").first().waitFor({ timeout: 15000 });
  return s;
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${P}-${name}.png`, fullPage: true }).catch(() => {});
}

async function main() {
  await seed();
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  try {
    for (const width of WIDTHS) {
      const { first, second } = await pair(`w${width}`);
      const waive = (title) => `[aria-label="Make the dependency on ${title} soft (waive)"]`;

      row = `W1@${width}`; // a plain reader sees the hard dependency, without the waive action
      {
        const ctx = await signIn(browser, READER, width);
        const s = await open(ctx, `/t/${second.id}`);
        const mode = s.page.locator(".dep-row", { hasText: first.title }).locator(".dep > .muted");
        await mode.waitFor({ timeout: 10000 });
        check("reader sees the dependency as hard", (await mode.innerText()) === "hard");
        check("reader is not offered waive", (await s.page.locator(waive(first.title)).count()) === 0);
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `W2@${width}`; // the thread waited on says, by Cancel, that a plain cancel strands its hard dependent
      {
        const ctx = await signIn(browser, CHADMIN, width);
        const s = await open(ctx, `/t/${first.id}`);
        await s.page.locator('summary[aria-label="Thread options"]').click();
        const note = s.page.locator(".menu-note");
        const ok = check("cancel hint shown", await note.isVisible().catch(() => false));
        if (ok) check("hint names the hard dependent", /1 thread waits on this one with a hard dependency/.test(await note.innerText()) && /leaves it blocked/.test(await note.innerText()));
        else await shot(s.page, `w2-${width}`);
        await ctx.close();
      }

      row = `W3@${width}`; // First cancelled strands Second; a channel admin waives: confirm, row soft, thread ready
      {
        await api("POST", `/v1/threads/${first.id}/cancel`, {});
        check("cancelled dependency leaves the hard dependent blocked", (await thread(second.id)).thread.state === "blocked");
        const ctx = await signIn(browser, CHADMIN, width);
        const s = await open(ctx, `/t/${second.id}`);
        const button = s.page.locator(waive(first.title));
        if (!check("channel admin is offered waive", await button.isVisible().catch(() => false))) { await shot(s.page, `w3-${width}`); await ctx.close(); continue; }
        await button.click();
        check("asked to confirm", s.dialogs.some((m) => m.includes(first.title) && m.includes("soft")), s.dialogs);
        const mode = s.page.locator(".dep-row", { hasText: first.title }).locator(".dep > .muted");
        await s.page.waitForFunction((t) => [...document.querySelectorAll(".dep-row")].some((r) => r.textContent.includes(t) && r.querySelector(".dep > .muted")?.textContent === "soft"), first.title, { timeout: 10000 }).catch(() => {});
        check("row reads soft", (await mode.innerText()) === "soft", await mode.innerText());
        check("waive no longer offered", (await s.page.locator(waive(first.title)).count()) === 0);
        check("state chip shows ready", await s.page.locator(".thread-meta .state-chip", { hasText: "Ready" }).isVisible().catch(() => false));
        const after = await thread(second.id);
        check("server: dependency soft, thread ready", after.depends_on[0]?.mode === "soft" && after.thread.state === "ready", { mode: after.depends_on[0]?.mode, state: after.thread.state });
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (e) {
  check("run", false, e.stack ?? String(e));
} finally {
  await cleanup();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
