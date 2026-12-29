// A channel's list order in the browser (ops.order), with Load more past the first 100 rows:
//   O1 Queue: oldest first; Load more appends the newer rest; a thread posted meanwhile joins the end, the loaded rows stay.
//   O2 Pile: newest first; Load more appends the older rest; a thread posted meanwhile joins the top, the loaded rows stay.
//   O3 The channel's details say "queue: oldest first" only where it is set.
//   O4 Select mode's count says "of 100 shown" while the tab has more to load, the full count once all are loaded, and
//      plain "of 100" for a channel of exactly 100 threads.
//   O5 An open channel follows a merged order change with no reload, loaded rows kept: pile → queue flips the list to
//      oldest first and adds the details' hint, queue → pile flips it back and drops the hint, and an order set on the
//      parent reaches an open child.
// A Playwright script, not run by `bun test`. It seeds its own channels under a run-unique prefix and removes them in
// `finally`. Point it at a throwaway server only (test/browser/run.sh channel-order).
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/channel-order.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_SHOTS (screenshots of failures).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`channel-order.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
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

const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};

// ---- Fixtures: QUEUE (ops.order: queue) and PILE (the defaults), 105 threads each.
const P = `co${Date.now().toString(36)}`;
const QUEUE = `${P}-queue`, PILE = `${P}-pile`, EXACT = `${P}-exact`, PARENT = `${P}-parent`, KID = `${P}-parent/kid`;
const N = 105;
const created = { threads: [], channels: false };
const orderKey = (order) => (order ? `ops:\n  order: ${order}\n` : "");
const pileFile = (order) => `schema: 1\nid: ch_${P}pile\ntitle: Pile (${P})\n${orderKey(order)}`;
const parentFile = (order) => `schema: 1\nid: ch_${P}parent\ntitle: Parent (${P})\n${orderKey(order)}`;
const files = (on) => ({
  [`channels/${QUEUE}/channel.yaml`]: on ? `schema: 1\nid: ch_${P}queue\ntitle: Queue (${P})\nops:\n  order: queue\n` : null,
  [`channels/${PILE}/channel.yaml`]: on ? pileFile() : null,
  [`channels/${EXACT}/channel.yaml`]: on ? `schema: 1\nid: ch_${P}exact\ntitle: Exact (${P})\n` : null,
  [`channels/${PARENT}/channel.yaml`]: on ? parentFile() : null,
  [`channels/${KID}/channel.yaml`]: on ? `schema: 1\nid: ch_${P}kid\ntitle: Kid (${P})\n` : null,
});
const post = async (channel, title) => {
  const t = await api("POST", `/v1/channels/${encodeURIComponent(channel)}/threads`, { title, body: "" });
  created.threads.push(t.id);
  return t.id;
};
const name = (k, i) => `${k} ${String(i).padStart(3, "0")}`;

async function seed() {
  await applyConfig(files(true), `channel-order ${P}`);
  created.channels = true;
  for (let i = 0; i < N; i++) {
    await post(QUEUE, name("q", i));
    await post(PILE, name("p", i));
    if (i < 100) await post(EXACT, name("e", i));
    if (i < 3) await post(KID, name("k", i));
  }
}

async function cleanup() {
  for (const t of created.threads.reverse()) await api("POST", `/v1/threads/${t}/cancel`, {}).catch(() => {});
  if (created.channels) await applyConfig(files(false), `channel-order ${P}: clean up`).catch((e) => console.log(`cleanup: channels kept (${e.message.slice(0, 160)})`));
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
  const s = { page, errors: [] };
  page.on("pageerror", (e) => s.errors.push(String(e)));
  await page.goto(BASE + path);
  await page.locator(".channel-main .list .row-title").first().waitFor({ timeout: 15000 });
  return s;
}

async function shot(page, label) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${P}-${label}.png`, fullPage: true }).catch(() => {});
}

const titles = (page) => page.locator(".channel-main .list .row-title").evaluateAll((xs) => xs.map((x) => x.textContent.trim()));
/** The list's titles once `ok` holds for them (live refreshes land on their own), or the last read after 10 s. */
async function titlesWhen(page, ok) {
  let t = [];
  for (let i = 0; i < 40; i++) {
    t = await titles(page);
    if (ok(t)) break;
    await page.waitForTimeout(250);
  }
  return t;
}
const more = (page) => page.locator(".channel-main button.list-more");
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
/** Select mode's count, spaces normalised ("0 of 100 shown in …"), once `ok` holds for it or after 10 s. */
async function countWhen(page, ok) {
  let t = "";
  for (let i = 0; i < 40; i++) {
    t = ((await page.locator(".sel-count").first().textContent().catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
    if (ok(t)) break;
    await page.waitForTimeout(250);
  }
  return t;
}

async function main() {
  await seed();
  const me = await api("GET", "/v1/me");
  const handle = me.member?.handle ?? me.handle;
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  const queued = Array.from({ length: N }, (_, i) => name("q", i));
  const piled = Array.from({ length: N }, (_, i) => name("p", N - 1 - i));
  try {
    for (const width of WIDTHS) {
      const ctx = await signIn(browser, handle, width);
      for (const [k, channel, expected, joins] of [["O1", QUEUE, queued, "end"], ["O2", PILE, piled, "top"]]) {
        row = `${k}@${width}`;
        const s = await open(ctx, `/c/${channel}`);
        const first = await titles(s.page);
        if (!check("the first page: 100 rows, in the channel's order", same(first, expected.slice(0, 100)), first.slice(0, 3))) await shot(s.page, `${k}-first-${width}`);
        check("Load more is offered", await more(s.page).isVisible());
        await more(s.page).click();
        const all = await titlesWhen(s.page, (t) => t.length > 100);
        if (!check("Load more appends the rest in the same order", same(all, expected), all.slice(98))) await shot(s.page, `${k}-more-${width}`);
        check("the last page offers no more", !(await more(s.page).count()));
        // A thread posted meanwhile: the live refresh keeps both pages and puts it where the channel's order says.
        const fresh = `${k === "O1" ? "q" : "p"} live ${width}`;
        await post(channel, fresh);
        expected.splice(joins === "end" ? expected.length : 0, 0, fresh);
        const live = await titlesWhen(s.page, (t) => t.includes(fresh));
        if (!check(`a new thread joins the ${joins}, loaded rows stay`, same(live, expected), joins === "end" ? live.slice(-2) : live.slice(0, 2))) await shot(s.page, `${k}-live-${width}`);
        check("no page errors", !s.errors.length, s.errors);
        await s.page.close();
      }

      row = `O3@${width}`; // the channel's details name a non-default order, and say nothing for the defaults
      {
        const details = async (channel) => {
          const s = await open(ctx, `/c/${channel}`);
          const t = (await s.page.locator(".channel-details").first().textContent()).replace(/\s+/g, " ");
          await s.page.close();
          return t;
        };
        const q = await details(QUEUE), p = await details(PILE);
        check("a queue says so", q.includes("queue: oldest first"), q);
        check("a pile says nothing of order", !p.includes("queue") && !p.includes("oldest first"), p);
      }

      row = `O4@${width}`; // select mode's count: "N shown" only while the tab has more to load
      {
        const s = await open(ctx, `/c/${QUEUE}`);
        await s.page.locator("button.sel-enter:visible, button.sel-mode-btn:visible").first().click();
        const partial = await countWhen(s.page, (t) => t.includes("of 100 shown"));
        if (!check("with more to load: of 100 shown", partial.includes("of 100 shown"), partial)) await shot(s.page, `O4-partial-${width}`);
        await more(s.page).click();
        const full = `of ${queued.length} in`;
        const all = await countWhen(s.page, (t) => t.includes(full));
        if (!check(`all loaded: ${full}, not shown`, all.includes(full) && !all.includes("shown"), all)) await shot(s.page, `O4-full-${width}`);
        check("no page errors", !s.errors.length, s.errors);
        await s.page.close();
        const e = await open(ctx, `/c/${EXACT}`);
        await e.page.locator("button.sel-enter:visible, button.sel-mode-btn:visible").first().click();
        const exact = await countWhen(e.page, (t) => t.includes("of 100 in"));
        if (!check("exactly 100 threads: of 100, not shown", exact.includes("of 100 in") && !exact.includes("shown"), exact)) await shot(e.page, `O4-exact-${width}`);
        check("no page errors", !e.errors.length, e.errors);
        await e.page.close();
      }
      await ctx.close();
    }

    row = `O5@${WIDTHS[0]}`; // a merged order change reaches the open page live: no reload, loaded rows kept
    {
      const ctx = await signIn(browser, handle, WIDTHS[0]);
      const details = async (page) => ((await page.locator(".channel-details").first().textContent()) ?? "").replace(/\s+/g, " ");
      /** The details' text once it does (or does not) carry the queue hint, or the last read after 10 s. */
      const hintWhen = async (page, want) => {
        let t = "";
        for (let i = 0; i < 40; i++) {
          t = await details(page);
          if (t.includes("queue: oldest first") === want) break;
          await page.waitForTimeout(250);
        }
        return t;
      };
      const s = await open(ctx, `/c/${PILE}`);
      // A marker on the window: it survives only if the page never reloads.
      await s.page.evaluate(() => { window.__noReload = true; });
      await more(s.page).click();
      const loaded = await titlesWhen(s.page, (t) => same(t, piled));
      check("both pages loaded, newest first", same(loaded, piled), loaded.length);
      const oldest = [...piled].reverse();
      await applyConfig({ [`channels/${PILE}/channel.yaml`]: pileFile("queue") }, `channel-order ${P}: pile to queue`);
      const queued5 = await titlesWhen(s.page, (t) => same(t, oldest));
      if (!check("pile → queue: the open list flips to oldest first, every loaded row kept", same(queued5, oldest), queued5.slice(0, 2))) await shot(s.page, `O5-to-queue`);
      const hintOn = await hintWhen(s.page, true);
      check("pile → queue: the details say queue: oldest first", hintOn.includes("queue: oldest first"), hintOn);
      await applyConfig({ [`channels/${PILE}/channel.yaml`]: pileFile() }, `channel-order ${P}: queue to pile`);
      const piled5 = await titlesWhen(s.page, (t) => same(t, piled));
      if (!check("queue → pile: the open list flips back to newest first, every loaded row kept", same(piled5, piled), piled5.slice(0, 2))) await shot(s.page, `O5-to-pile`);
      const hintOff = await hintWhen(s.page, false);
      check("queue → pile: the queue hint is gone", !hintOff.includes("queue: oldest first"), hintOff);
      check("no reload", await s.page.evaluate(() => window.__noReload === true));
      check("no page errors", !s.errors.length, s.errors);
      await s.page.close();

      const k = await open(ctx, `/c/${KID}`);
      await k.page.evaluate(() => { window.__noReload = true; });
      const kidPile = [name("k", 2), name("k", 1), name("k", 0)];
      const kidFirst = await titlesWhen(k.page, (t) => same(t, kidPile));
      check("the child starts as a pile", same(kidFirst, kidPile), kidFirst);
      await applyConfig({ [`channels/${PARENT}/channel.yaml`]: parentFile("queue") }, `channel-order ${P}: parent to queue`);
      const kidQueue = [...kidPile].reverse();
      const kidLive = await titlesWhen(k.page, (t) => same(t, kidQueue));
      if (!check("queue set on the parent: the open child flips to oldest first", same(kidLive, kidQueue), kidLive)) await shot(k.page, `O5-kid`);
      const kidHint = await hintWhen(k.page, true);
      check("the child's details say queue: oldest first", kidHint.includes("queue: oldest first"), kidHint);
      check("no reload", await k.page.evaluate(() => window.__noReload === true));
      check("no page errors", !k.errors.length, k.errors);
      await k.page.close();
      await ctx.close();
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
