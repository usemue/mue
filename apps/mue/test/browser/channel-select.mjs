// Channel select mode in the browser: enter the mode, tick rows, and apply a batch verb through the step row.
//   S1 Finish step on mixed pins: two threads claimed under one revision keep its `done` after the channel renames it
//      `finished`; the Finish step offers both, skips by pin, and settles the two on `done`.
//   S2 Cancel with successors on overlapping graphs: a diamond (A, B → C) and a chain (X → Y → Z) each confirm
//      "Cancel 2 threads and 1 successor", and a selected row another's cascade reaches reads as cancelled, not refused.
//   S3 Partial results: one thread of two refused (the server's answer stubbed for it) shows on its row and in the
//      results, and "Select the 1 failed" keeps just that one.
// A Playwright script, not run by `bun test`. It seeds its own channels under a run-unique prefix and removes them in
// `finally`. Point it at a throwaway server only (test/browser/run.sh channel-select).
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/channel-select.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_SHOTS (screenshots of failures).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`channel-select.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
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
const state = async (id) => (await api("GET", `/v1/threads/${id}`)).thread.state;

const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};

// ---- Fixtures: PIN (its exit renamed between claims), GRAPH (the cascades), LINK (makes GRAPH's dependencies: its
// `link` exit creates one successor in GRAPH after the threads it is given).
const P = `cs${Date.now().toString(36)}`;
const PIN = `${P}-pin`, GRAPH = `${P}-graph`, LINK = `${P}-link`;
const created = { threads: [], channels: false };
const pinYaml = (exit) => `schema: 1\nid: ch_${P}pin\ntitle: Pinned exits (${P})\nprocess:\n  exits:\n    ${exit}: { kind: settle, summary: { required: false } }\n    give_up: { kind: fail, reason: { required: true } }\n`;

async function seed() {
  await applyConfig({
    [`channels/${PIN}/channel.yaml`]: pinYaml("done"),
    [`channels/${GRAPH}/channel.yaml`]: `schema: 1\nid: ch_${P}graph\ntitle: Cascades (${P})\n`,
    [`channels/${LINK}/channel.yaml`]: `schema: 1\nid: ch_${P}link\ntitle: Links (${P})\nprocess:\n  exits:\n    link:\n      kind: settle\n      summary: { required: false }\n      create:\n        - { id: next, channel: /${GRAPH}, title: "{{thread.title}}" }\n`,
  }, `channel-select ${P}`);
  created.channels = true;
}

const post = async (channel, title) => {
  const t = await api("POST", `/v1/channels/${encodeURIComponent(channel)}/threads`, { title, body: "" });
  created.threads.push(t.id);
  return t.id;
};
/** A GRAPH thread titled `title` that waits on `after` (a LINK thread's successor). */
async function after(title, ids) {
  const m = await post(LINK, title);
  await api("POST", `/v1/threads/${m}/claim`, {});
  await api("POST", `/v1/threads/${m}/exit`, { exit: "link", after: ids });
  const id = (await api("GET", `/v1/threads/${m}`)).children[0].id;
  created.threads.push(id);
  return id;
}

async function cleanup() {
  for (const t of created.threads.reverse()) await api("POST", `/v1/threads/${t}/cancel`, {}).catch(() => {});
  if (created.channels) await applyConfig({ [`channels/${PIN}/channel.yaml`]: null, [`channels/${GRAPH}/channel.yaml`]: null, [`channels/${LINK}/channel.yaml`]: null }, `channel-select ${P}: clean up`).catch((e) => console.log(`cleanup: channels kept (${e.message.slice(0, 160)})`));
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
  await page.locator("h1").first().waitFor({ state: "attached", timeout: 15000 });
  return s;
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${P}-${name}.png`, fullPage: true }).catch(() => {});
}

/** Enter select mode (the tab bar's Select, or the phone header's) and tick `ids`. */
async function select(page, ids) {
  await page.locator("button.sel-enter:visible, button.sel-mode-btn:visible").first().click();
  for (const id of ids) await page.locator(`input[data-sel-id="${id}"]`).check();
}
/** Apply… → the verb. */
async function choose(page, verb) {
  await page.locator("summary.sel-apply").click();
  await page.locator(`#sel-opt-${verb}`).click();
}
const text = async (loc) => (await loc.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
const notice = (page) => page.locator(".channel-main > p.ok[role=status]");

async function main() {
  await seed();
  const me = await api("GET", "/v1/me");
  const handle = me.member?.handle ?? me.handle;
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  try {
    for (const width of WIDTHS) {
      const ctx = await signIn(browser, handle, width);

      row = `S1@${width}`; // the Finish step reads each row's pin
      {
        await applyConfig({ [`channels/${PIN}/channel.yaml`]: pinYaml("done") }, `channel-select ${P}: done`).catch(() => {});
        const claimed = async (title) => { const id = await post(PIN, title); await api("POST", `/v1/threads/${id}/claim`, {}); return id; };
        const a = await claimed(`Old a ${width}`), b = await claimed(`Old b ${width}`);
        await applyConfig({ [`channels/${PIN}/channel.yaml`]: pinYaml("finished") }, `channel-select ${P}: finished`);
        const c = await claimed(`New c ${width}`);
        const s = await open(ctx, `/c/${PIN}`);
        await select(s.page, [a, b, c]);
        await choose(s.page, "exit");
        const exitSelect = s.page.locator(".sel-step select").first();
        const offered = await exitSelect.locator("option").evaluateAll((os) => os.map((o) => o.value));
        check("offers the old pin's exit and the new one", offered.includes("done") && offered.includes("finished") && offered.includes("give_up"), offered);
        await exitSelect.selectOption("finished");
        const head = s.page.locator(".sel-step .sel-step-head");
        check("finished: the old pins are skipped, said why", /Finish 1 of 3/.test(await text(head)) && /pinned to an older configuration without this exit/.test(await text(head)), await text(head));
        await exitSelect.selectOption("done");
        check("done: 2 of 3, the new pin skipped", /Finish 2 of 3/.test(await text(head)) && /their configuration has no such exit/.test(await text(head)), await text(head));
        await s.page.locator(".sel-step input:not([type=checkbox])").first().fill("Batch done");
        await s.page.locator(".sel-step button.primary").click();
        // Both left the Open tab: the mode ends with the ok line.
        await notice(s.page).waitFor({ timeout: 15000 }).catch(() => {});
        if (!check("every one finished, none refused", /Finished 2 threads\./.test(await text(notice(s.page))) && !(await s.page.locator(".sel-results").count()), await text(s.page.locator(".channel-main")))) await shot(s.page, `s1-${width}`);
        check("server: both old threads settled on done", (await state(a)) === "settled" && (await state(b)) === "settled" && (await state(c)) === "claimed");
        check("no page errors", !s.errors.length, s.errors);
        await s.page.close();
      }

      row = `S2@${width}`; // cancel with successors on a diamond and a chain
      {
        for (const shape of ["diamond", "chain"]) {
          let picked, all;
          if (shape === "diamond") {
            const A = await post(GRAPH, `Diamond A ${width}`), B = await post(GRAPH, `Diamond B ${width}`);
            const C = await after(`Diamond C ${width}`, [A, B]);
            picked = [A, B]; all = [A, B, C];
          } else {
            const X = await post(GRAPH, `Chain X ${width}`);
            const Y = await after(`Chain Y ${width}`, [X]);
            const Z = await after(`Chain Z ${width}`, [Y]);
            picked = [X, Y]; all = [X, Y, Z];
          }
          const s = await open(ctx, `/c/${GRAPH}`);
          await select(s.page, picked);
          await choose(s.page, "cancel");
          const confirm = s.page.locator(".sel-confirm");
          await confirm.waitFor({ timeout: 10000 });
          check(`${shape}: the cascade counts 1 successor`, /with successors \(1\)/.test(await text(confirm.locator(".sel-cascade"))), await text(confirm));
          await confirm.locator(".sel-cascade input").check();
          const go = confirm.locator("[data-go]");
          check(`${shape}: "Cancel 2 threads and 1 successor"`, (await text(go)) === "Cancel 2 threads and 1 successor", await text(go));
          await go.click();
          await notice(s.page).waitFor({ timeout: 15000 }).catch(() => {});
          if (!check(`${shape}: every one cancelled, none refused`, /Cancelled 2 threads\./.test(await text(notice(s.page))) && !(await s.page.locator(".sel-results").count()), await text(s.page.locator(".channel-main")))) await shot(s.page, `s2-${shape}-${width}`);
          const states = await Promise.all(all.map(state));
          check(`${shape}: server: all three cancelled`, states.every((x) => x === "cancelled"), states);
          check(`${shape}: no page errors`, !s.errors.length, s.errors);
          await s.page.close();
        }
      }

      row = `S3@${width}`; // a refusal is shown on its row and in the results; "Select the 1 failed" keeps it
      {
        const ok = await post(GRAPH, `Partial ok ${width}`), bad = await post(GRAPH, `Partial refused ${width}`);
        const s = await open(ctx, `/c/${GRAPH}`);
        // The server would refuse it only in a race; stub its answer so the refusal is certain.
        await s.page.route(`**/v1/threads/${bad}/priority`, (r) => r.fulfill({ status: 409, contentType: "application/problem+json", body: JSON.stringify({ status: 409, code: "state_changed", title: "thread is cancelled" }) }));
        await select(s.page, [ok, bad]);
        await choose(s.page, "priority");
        await s.page.locator(".sel-step input[type=number]").fill("9");
        await s.page.locator(".sel-step button.primary").click();
        const res = s.page.locator(".sel-results");
        await res.waitFor({ timeout: 15000 }).catch(() => {});
        check("results: 1 updated, 1 refused", /1 updated, 1 refused/.test(await text(res)), await text(res));
        check("the refused one is listed with the reason", /Partial refused/.test(await text(res.locator(".sel-refused-list"))) && /thread is cancelled/.test(await text(res.locator(".sel-refused-list"))), await text(res));
        check("its row is marked", /Refused: thread is cancelled/.test(await text(s.page.locator(".sel-row", { hasText: `Partial refused ${width}` }))));
        await res.locator("button", { hasText: "Select the 1 failed" }).click();
        const ticked = await s.page.locator("input[data-sel-id]:checked").evaluateAll((xs) => xs.map((x) => x.getAttribute("data-sel-id")));
        if (!check("only the refused one stays selected", ticked.length === 1 && ticked[0] === bad, ticked)) await shot(s.page, `s3-${width}`);
        check("server: the other got its priority", (await api("GET", `/v1/threads/${ok}`)).thread.priority === 9);
        check("no page errors", !s.errors.length, s.errors);
        await s.page.close();
      }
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
