// What an open tab reads when things change. A visible thread page over 200 messages shows a new message, an edit to an
// old one, a claim, a question and its answer, and reads only the changed messages for them; the sidebar groups a busy
// stream but shows your own answer at once. A hidden tab reads nothing, and is current right after it is shown: with its
// socket up, dropped until then, or dropped and reopened while hidden. A Playwright script, not run by `bun test`. It
// seeds its own channel under a run-unique prefix and removes it in `finally`. Point it at a throwaway server only.
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/live-refetch.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium). A headless page is always visible, so "hidden" is a stand-in
// `document.hidden` with its `visibilitychange` event.
import { createRequire } from "node:module";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`live-refetch.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";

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
const reply = async (id, body) => (await api("POST", `/v1/threads/${id}/messages`, { body })).id;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};

const P = `lr${Date.now().toString(36)}`;
const CH = `${P}-work`;
let seeded = false;
const threads = [];

/** A tab with its requests, its socket under the test's control and a stand-in for `document.hidden`. */
async function openTab(ctx, path) {
  const page = await ctx.newPage();
  const t = { page, requests: [], answers: [], errors: [], events: 0, sockets: [], refuse: false };
  await page.addInitScript(() => {
    globalThis.__hidden = false;
    Object.defineProperty(Document.prototype, "hidden", { get: () => globalThis.__hidden });
    Object.defineProperty(Document.prototype, "visibilityState", { get: () => (globalThis.__hidden ? "hidden" : "visible") });
  });
  await page.routeWebSocket(/\/v1\/sync/, (ws) => {
    if (t.refuse) return void ws.close();
    const server = ws.connectToServer();
    server.onMessage((m) => { t.events++; ws.send(m); });
    t.sockets.push({ ws, server });
  });
  page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/v1/")) t.requests.push(u); });
  page.on("response", async (r) => { const u = new URL(r.url()); if (/^\/v1\/threads\/th_[a-z0-9]+$/.test(u.pathname)) t.answers.push(await r.json().catch(() => null)); });
  page.on("pageerror", (e) => t.errors.push(String(e)));
  t.hide = (hidden) => page.evaluate((h) => { globalThis.__hidden = h; document.dispatchEvent(new Event("visibilitychange")); }, hidden);
  t.drop = async () => { for (const s of t.sockets.splice(0)) { await s.ws.close(); await s.server.close(); } };
  t.reset = () => { t.requests.length = 0; t.answers.length = 0; t.events = 0; };
  t.reads = (re) => t.requests.filter((u) => re.test(u.pathname));
  t.shows = (text, timeout = 4000) => page.locator(".msg", { hasText: text }).first().waitFor({ timeout }).then(() => true, () => false);
  await page.goto(BASE + path);
  await page.locator("h1").first().waitFor({ timeout: 15000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  return t;
}
const THREAD = /^\/v1\/threads\/th_[a-z0-9]+$/;

async function main() {
  await applyConfig({
    [`channels/${CH}/channel.yaml`]: `schema: 1\nid: ch_${P}\ntitle: Live refetch (${P})\nprocess:\n  exits:\n    question:\n      kind: wait\n      ask: { pattern: question }\n    done:\n      kind: settle\n`,
  }, `live-refetch ${P}`);
  seeded = true;
  const post = async (title) => { const t = await api("POST", `/v1/channels/${CH}/threads`, { title, body: `root of ${title}` }); threads.push(t.id); return t.id; };
  const main = await post("Live main"), other = await post("Live other");
  const ids = [];
  for (let i = 0; i < 210; i++) ids.push(await reply(main, `seeded ${i} end`));
  // A since read reaches a minute behind its marker: past that, the seeded messages are old ones.
  await sleep(61_000);

  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle: (await api("GET", "/v1/me")).member.handle });
    const login = await ctx.newPage();
    await login.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
    await login.waitForLoadState("networkidle").catch(() => {});
    await login.close();

    const tab = await openTab(ctx, `/t/${main}`);
    const same = async (name) => {
      const want = (await api("GET", `/v1/threads/${main}`)).messages.map((m) => m.id);
      const got = await tab.page.locator(".msg[data-id]").evaluateAll((els) => els.map((e) => e.dataset.id));
      check(name, JSON.stringify(got) === JSON.stringify(want), { got: got.length, want: want.length });
    };

    row = "V1"; // a new message, and an edit to an old one
    tab.reset();
    await reply(main, "live hello");
    check("a new message shows", await tab.shows("live hello"));
    await api("PATCH", `/v1/messages/${ids[50]}`, { body: "edited long ago" });
    check("an edit to an old message shows", await tab.shows("edited long ago"));
    check("every read asked for what changed", tab.reads(THREAD).length > 0 && tab.reads(THREAD).every((u) => u.searchParams.has("since")), tab.reads(THREAD).length);
    check("every answer was partial", tab.answers.length > 0 && tab.answers.every((a) => a?.partial), tab.answers.map((a) => a?.messages.length));
    await same("the page holds what a full read gives");
    // A change whose read is held: the lines around the messages stay as they are meanwhile.
    const lines = () => tab.page.locator(".conversation").evaluate((el) => [el.offsetHeight, ...[...el.children].filter((x) => !x.matches(".msg")).map((x) => x.textContent)]);
    const thread = (u) => THREAD.test(u.pathname), stood = await lines();
    let go;
    const gate = new Promise((r) => (go = r)), reading = tab.page.waitForRequest((r) => thread(new URL(r.url())), { timeout: 10000 });
    await tab.page.route(thread, async (route) => { await gate; await route.continue(); });
    await api("PATCH", `/v1/messages/${ids[51]}`, { body: "edited, slowly" });
    await reading;
    await sleep(100);
    const during = await lines();
    check("reading a change moves nothing", JSON.stringify(during) === JSON.stringify(stood), [stood, during]);
    go();
    check("and it shows once it is read", await tab.shows("edited, slowly"));
    await tab.page.unroute(thread);

    row = "V2"; // claim state, a question, the badge, your own answer while other channels are busy
    const badge = async () => Number((await tab.page.locator('a[href="/"] .badge').first().textContent({ timeout: 500 }).catch(() => "0")) || 0);
    const before = await badge();
    await api("POST", `/v1/threads/${main}/claim`, {});
    check("a claim shows", await tab.page.locator(".thread-meta .state-chip", { hasText: "In progress" }).waitFor({ timeout: 4000 }).then(() => true, () => false));
    await api("POST", `/v1/threads/${main}/exit`, { exit: "question", ask: { body: "Which colour, live?", options: ["Red", "Blue"] } });
    const answer = tab.page.getByRole("button", { name: "Blue", exact: true });
    check("a question shows", await answer.waitFor({ timeout: 4000 }).then(() => true, () => false));
    await sleep(2500);
    check("the badge counts it", (await badge()) === before + 1, { before, now: await badge() });
    check("the badge reads a count, never the list", tab.reads(/^\/v1\/needs-me$/).every((u) => u.searchParams.get("count") === "1"));
    let busy = true;
    const stream = (async () => { for (let i = 0; busy; i++) { await reply(other, `noise ${i}`); await sleep(150); } })();
    await sleep(2000);
    const t0 = Date.now();
    await answer.click();
    await tab.page.waitForFunction((n) => Number(document.querySelector('a[href="/"] .badge')?.textContent ?? 0) === n, before, { timeout: 5000 }).catch(() => {});
    const took = Date.now() - t0;
    check("your own answer takes it off the badge at once, though other threads are busy", (await badge()) === before && took < 1800, { took });
    check("the question is gone", (await answer.count()) === 0);

    row = "V3"; // the sidebar groups a busy stream
    await sleep(2000);
    tab.reset();
    await sleep(6000);
    const lists = tab.reads(/^\/v1\/channels$/).length;
    check("6 s of changes read the channel list about every 2 s", tab.events >= 10 && lists >= 2 && lists <= 4, { events: tab.events, lists });
    check("another thread's changes read nothing of this one", tab.reads(THREAD).length === 0);
    busy = false;
    await stream;

    row = "H1"; // hidden: nothing is read; shown: current, read once
    await sleep(2500);
    await tab.hide(true);
    tab.reset();
    for (let i = 0; i < 8; i++) { await reply(main, `while hidden ${i}`); await sleep(200); }
    await api("POST", `/v1/threads/${main}/claim`, {}).catch(() => {});
    await sleep(1500);
    check("events came and nothing was read", tab.events > 0 && tab.requests.length === 0, { events: tab.events, requests: tab.requests.map(String) });
    await tab.hide(false);
    check("current right after it is shown", await tab.shows("while hidden 7", 2000));
    await sleep(1500);
    check("the thread was read once, in full", tab.reads(THREAD).length === 1 && !tab.reads(THREAD)[0].searchParams.has("since"));
    await same("the page holds what a full read gives");

    row = "H2"; // nothing missed: showing it again reads nothing
    await tab.hide(true); tab.reset(); await sleep(500); await tab.hide(false); await sleep(1000);
    check("nothing missed, nothing read", tab.requests.length === 0, tab.requests.map(String));

    row = "H3"; // the socket dropped while hidden and stayed down until shown
    await tab.hide(true);
    tab.refuse = true;
    await tab.drop();
    tab.reset();
    await reply(main, "sent while dropped");
    await sleep(3000);
    check("nothing was read", tab.requests.length === 0, tab.requests.map(String));
    tab.refuse = false;
    const shown = Date.now();
    await tab.hide(false);
    check("current right after it is shown", await tab.shows("sent while dropped", 2500), { ms: Date.now() - shown });
    await reply(main, "live after the drop");
    check("live again", await tab.shows("live after the drop"));

    row = "H4"; // the socket dropped and came back while hidden
    await tab.hide(true);
    tab.reset();
    await tab.drop();
    await reply(main, "sent between sockets");
    await sleep(3500);
    check("it reconnected and read nothing", tab.sockets.length === 1 && tab.requests.length === 0, { sockets: tab.sockets.length, requests: tab.requests.map(String) });
    await tab.hide(false);
    check("current right after it is shown", await tab.shows("sent between sockets", 2000));

    row = "V4"; // a visible tab whose socket drops catches up when it is back
    await tab.drop();
    await reply(main, "sent while a visible tab was offline");
    check("current after it reconnects", await tab.shows("sent while a visible tab was offline", 6000));
    await same("the page holds what a full read gives");
    check("no page errors", !tab.errors.length, tab.errors);
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (e) {
  check("run", false, e.stack ?? String(e));
} finally {
  for (const t of threads) await api("POST", `/v1/threads/${t}/cancel`, {}).catch(() => {});
  if (seeded) await applyConfig({ [`channels/${CH}/channel.yaml`]: null }, `live-refetch ${P}: clean up`).catch((e) => console.log(`cleanup: channel kept (${e.message.slice(0, 160)})`));
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
