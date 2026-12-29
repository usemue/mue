// Operations page and member History (web parity 4/5): a plain member reaches Operations, sees live claims and ended
// runs, sets a kill switch (confirmed) but is offered no Health, Remotes or Lift, and opens only their own History.
// An admin sees Health and Remotes, lifts the kill switch (confirmed), and opens anyone's History. A Playwright
// script, not run by `bun test`. An admin opens a removed member's History by handle (F1); the page
// follows claims, ended runs and kill switches live while another client acts (no navigation); a failed doctor, kills,
// claims or remotes read shows an error in its own section, on load and on a refetch (F3); and a second admin's Lift
// of a switch already lifted (with no live feed to hide it) says so and drops the stale row (F4). A
// failed members read leaves /ops working with an error at the kill form (O4), and a configuration change alone that
// revokes, then restores, the member's read on the channel drops, then brings back, its live claim and ended run (O6).
// An admin demoted to member while another member's History is open loses that History without a
// reload (the dialog closes, its revisions leave the page), and still opens their own (O7). An admin sees a cloud runner
// without a key (nothing is called), makes its key, stops it and starts it again, each confirmed where it ends something (O8).
// It seeds its own channel, threads and members under a run-unique prefix and removes
// them (and lifts its kill switches) in `finally`. Point it at a throwaway server only.
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/ops-page.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,820,390), MUE_SHOTS (a screenshot of each
// page per width, and of failures).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`ops-page.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,820,390").split(",").map(Number);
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

// ---- Fixtures: a channel the reader may read, one ended run and one live claim in it.
const P = `op${Date.now().toString(36)}`;
const CH = `${P}-ops`;
const READER = `${P}-reader`, ADMIN = `${P}-admin`, ADMIN2 = `${P}-admin2`, DEMOTED = `${P}-demoted`, GONE = `${P}-gone`;
const RUNNER = `${P}r`, LEAD = `${P}-lead`;
const RUNNERS_FILE = "ops/runners.yaml";
const created = { members: [], threads: [], channel: false, runner: null, kills: new Set() };
const titles = { ended: `Ended run ${P}`, live: `Live claim ${P}` };

async function seed() {
  await api("POST", "/v1/people/invite", { handle: READER, name: READER, kind: "human" });
  created.members.push(READER);
  await api("POST", "/v1/people/invite", { handle: ADMIN, name: ADMIN, kind: "human", role: "admin" });
  created.members.push(ADMIN);
  await api("POST", "/v1/people/invite", { handle: ADMIN2, name: ADMIN2, kind: "human", role: "admin" });
  created.members.push(ADMIN2);
  await api("POST", "/v1/people/invite", { handle: DEMOTED, name: DEMOTED, kind: "human", role: "admin" });
  created.members.push(DEMOTED);
  // A former member: added, changed, removed. Their History stays readable by handle (F1).
  await api("POST", "/v1/people/invite", { handle: GONE, name: GONE, kind: "human" });
  await api("POST", `/v1/people/${GONE}/role`, { role: "admin" });
  await api("POST", `/v1/people/${GONE}/remove`, {});
  await applyConfig({
    [`channels/${CH}/channel.yaml`]: `schema: 1\nid: ch_${P}ops\ntitle: Ops fixtures (${P})\nprocess:\n  exits:\n    done:\n      kind: settle\n      summary: { required: false }\naccess:\n  grants:\n    read: [member:${READER}]\n`,
  }, `ops-page ${P}`);
  created.channel = true;
  const ended = await api("POST", `/v1/channels/${encodeURIComponent(CH)}/threads`, { title: titles.ended, body: "" });
  created.threads.push(ended.id);
  await api("POST", `/v1/threads/${ended.id}/claim`, {});
  await api("POST", `/v1/threads/${ended.id}/exit`, { exit: "done" });
  const live = await api("POST", `/v1/channels/${encodeURIComponent(CH)}/threads`, { title: titles.live, body: "" });
  created.threads.push(live.id);
  await api("POST", `/v1/threads/${live.id}/claim`, {});
  return { ended, live };
}

async function cleanup() {
  if (created.runner) await applyConfig(created.runner, `ops-page ${P}: runner out`).catch((e) => console.log(`cleanup: runner kept (${e.message.slice(0, 160)})`));
  for (const k of created.kills) await api("POST", `/v1/ops/kill/${k}/lift`, {}).catch(() => {});
  for (const t of created.threads.reverse()) await api("POST", `/v1/threads/${t}/cancel`, {}).catch(() => {});
  if (created.channel) await applyConfig({ [`channels/${CH}/channel.yaml`]: null }, `ops-page ${P}: clean up`).catch((e) => console.log(`cleanup: channel kept (${e.message.slice(0, 160)})`));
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
  await page.waitForLoadState("networkidle").catch(() => {});
  return s;
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${P}-${name}.png`, fullPage: true }).catch(() => {});
}

const visible = (loc) => loc.first().isVisible().catch(() => false);
// A form control by its wrapping label's own text (a label around a select also carries the options' text).
const field = (form, name) => form.locator("label").filter({ hasText: new RegExp(`^${name}`) }).locator("select, input");

async function main() {
  const { ended, live } = await seed();
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  try {
    for (const width of WIDTHS) {
      const reason = `browser check ${P} at ${width}`;
      let killId = "";

      row = `O1@${width}`; // a plain member: Operations without Health, Remotes or Lift; claims and runs; sets a kill
      {
        const ctx = await signIn(browser, READER, width);
        const s = await open(ctx, "/ops");
        check("sidebar links to Operations", (await s.page.locator('nav.sidebar a[href="/ops"]').count()) === 1);
        check("page is Operations", (await s.page.locator("h1").first().innerText()) === "Operations");
        check("no Health section", (await s.page.locator("#ops-health").count()) === 0);
        check("no Remotes section", (await s.page.locator("#ops-remotes").count()) === 0);
        const claim = s.page.locator(`.ops-claim[href="/t/${live.id}"]`);
        await claim.waitFor({ timeout: 10000 }).catch(() => {});
        check("live claim listed, linking to its thread", await visible(claim));
        await s.page.locator('button[aria-pressed]', { hasText: "Stale only" }).click();
        await s.page.waitForFunction(() => document.querySelector('[aria-label="Stale claims"]') || /No stale claims/.test(document.body.innerText), null, { timeout: 10000 }).catch(() => {});
        check("Stale only leaves the active claim out", (await claim.count()) === 0);
        const run = s.page.locator(".ops-run", { hasText: titles.ended });
        await run.waitFor({ timeout: 10000 }).catch(() => {});
        check("ended run listed", await visible(run));
        check("ended run links to its thread", (await run.locator(`a[href="/t/${ended.id}"]`).count()) === 1);
        const filters = s.page.locator('form[aria-label="Filter ended runs"]');
        await field(filters, "Channel").selectOption(CH);
        await field(filters, "State").selectOption("failed");
        await filters.getByRole("button", { name: "Show runs" }).click();
        await s.page.waitForFunction(() => /No ended runs match/.test(document.body.innerText), null, { timeout: 10000 }).catch(() => {});
        check("state filter: no failed runs in the channel", (await run.count()) === 0);
        await field(filters, "State").selectOption("settled");
        await filters.getByRole("button", { name: "Show runs" }).click();
        await run.waitFor({ timeout: 10000 }).catch(() => {});
        check("state filter: the settled run is back", await visible(run));
        await shot(s.page, `ops-member-${width}`);

        await s.page.locator(".ops-kill-form > summary").click();
        const form = s.page.locator('form[aria-label="Set a kill switch"]');
        await field(form, "Scope").selectOption("channel_tree");
        await field(form, "Channel").selectOption(CH);
        await field(form, "Mode").selectOption("drain");
        await field(form, "Reason").fill(reason);
        await form.getByRole("button", { name: "Set kill switch" }).click();
        const kill = s.page.locator(".ops-kill", { hasText: reason });
        await kill.waitFor({ timeout: 10000 }).catch(() => {});
        check("asked to confirm the kill", s.dialogs.some((m) => m.includes("drain") && m.includes(`#${CH}`)), s.dialogs);
        check("kill switch listed with its scope", await visible(kill) && (await kill.innerText()).includes(`#${CH}`));
        const server = (await api("GET", "/v1/ops/kills")).find((k) => k.reason === reason);
        if (server) { killId = server.id; created.kills.add(server.id); }
        check("server: kill switch set as drain on the channel tree", server?.mode === "drain" && server?.scope_kind === "channel_tree", server);
        check("member is not offered Lift", (await s.page.locator('[aria-label^="Lift kill switch"]').count()) === 0);
        check("no page errors", !s.errors.length, s.errors);

        const people = await open(ctx, "/settings");
        await people.page.locator(`summary[aria-label="Actions for @${READER}"]`).click();
        const history = people.page.locator(".action-menu button, details[open] button", { hasText: "History" });
        check("own History offered", await visible(history));
        await history.first().click();
        const dialog = people.page.locator('dialog[aria-labelledby="audit-dialog-title"]');
        await dialog.locator(".audit-row").first().waitFor({ timeout: 10000 }).catch(() => {});
        check("own History lists the revision that added them", await visible(dialog.locator(".audit-row", { hasText: "added" })));
        await shot(people.page, `history-member-${width}`);
        check("no History (or actions) on another member", (await people.page.locator(`summary[aria-label="Actions for @${ADMIN}"]`).count()) === 0);
        check("no History lookup by handle for a member", (await people.page.locator('form[aria-label="History of any member"]').count()) === 0);
        check("no page errors on People", !people.errors.length, people.errors);
        await ctx.close();
      }

      row = `O2@${width}`; // an admin: Health and Remotes; lifts the kill switch; opens another member's History
      {
        const ctx = await signIn(browser, ADMIN, width);
        const s = await open(ctx, "/ops");
        const health = s.page.locator('[aria-label="Health checks"] .ops-check');
        await health.first().waitFor({ timeout: 10000 }).catch(() => {});
        check("Health lists the doctor's checks", (await health.count()) >= 8, await health.count());
        check("a check reads as its label", await visible(s.page.locator(".ops-check", { hasText: "Failed threads" })));
        check("Remotes section shown", await visible(s.page.locator("#ops-remotes")));
        check("no remotes yet, said plainly", await visible(s.page.getByText("No remotes.")));
        const lift = s.page.locator(`[aria-label="Lift kill switch ${killId}"]`);
        if (!check("admin is offered Lift", killId && await visible(lift))) await shot(s.page, `o2-${width}`);
        await shot(s.page, `ops-admin-${width}`);
        if (killId) {
          await lift.click();
          await s.page.locator(".ops-kill", { hasText: reason }).waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
          check("asked to confirm the lift", s.dialogs.some((m) => m.includes(killId) && m.includes("Lift")), s.dialogs);
          check("kill switch gone from the list", (await s.page.locator(".ops-kill", { hasText: reason }).count()) === 0);
          const still = (await api("GET", "/v1/ops/kills")).some((k) => k.id === killId);
          check("server: kill switch lifted", !still);
          if (!still) created.kills.delete(killId);
        }
        check("no page errors", !s.errors.length, s.errors);

        const people = await open(ctx, "/settings");
        await people.page.locator(`summary[aria-label="Actions for @${READER}"]`).click();
        const history = people.page.locator("details[open] button", { hasText: "History" });
        check("History offered on another member", await visible(history));
        await history.first().click();
        const dialog = people.page.locator('dialog[aria-labelledby="audit-dialog-title"]');
        await dialog.locator(".audit-row").first().waitFor({ timeout: 10000 }).catch(() => {});
        check("their History opens with its title", (await dialog.locator("h2").innerText()) === `History of @${READER}`);
        check("their History lists the revision that added them", await visible(dialog.locator(".audit-row", { hasText: "added" })));
        await dialog.getByRole("button", { name: "Close" }).click();
        // F1: a removed member is not listed, yet their History opens by handle.
        check("removed member not listed", (await people.page.locator(`summary[aria-label="Actions for @${GONE}"]`).count()) === 0);
        const lookup = people.page.locator('form[aria-label="History of any member"]');
        await lookup.locator("input").fill(`@${GONE}`);
        await lookup.getByRole("button", { name: "Show history" }).click();
        await dialog.locator(".audit-row", { hasText: "removed" }).waitFor({ timeout: 10000 }).catch(() => {});
        check("removed member's History opens by handle", (await dialog.locator("h2").innerText()) === `History of @${GONE}`);
        const changes = await dialog.locator(".audit-row .chip").allInnerTexts();
        check("it lists added, changed and removed", JSON.stringify(changes) === JSON.stringify(["added", "changed", "removed"]), changes);
        await shot(people.page, `history-removed-${width}`);
        await dialog.getByRole("button", { name: "Close" }).click();
        await lookup.locator("input").fill(`${P}-never`);
        await lookup.getByRole("button", { name: "Show history" }).click();
        await dialog.getByText("No configuration revision has touched this file").waitFor({ timeout: 10000 }).catch(() => {});
        check("an unknown handle says so", await visible(dialog.getByText("No configuration revision has touched this file")));
        await dialog.getByRole("button", { name: "Close" }).click();
        check("no page errors on People", !people.errors.length, people.errors);
        await ctx.close();
      }

      row = `O7@${width}`; // an admin opens another member's History, is demoted to member: the History leaves the page
      {
        await api("POST", `/v1/people/${DEMOTED}/role`, { role: "admin" }).catch(() => {}); // admin again after the last width
        const ctx = await signIn(browser, DEMOTED, width);
        const people = await open(ctx, "/settings");
        await people.page.locator(`summary[aria-label="Actions for @${READER}"]`).click();
        await people.page.locator("details[open] button", { hasText: "History" }).first().click();
        const dialog = people.page.locator('dialog[aria-labelledby="audit-dialog-title"]');
        const rows = dialog.locator(".audit-row");
        await rows.first().waitFor({ timeout: 10000 }).catch(() => {});
        if (!check("before: the admin sees the other member's History", (await dialog.locator("h2").innerText()) === `History of @${READER}` && await visible(rows))) await shot(people.page, `o7-before-${width}`);
        await api("POST", `/v1/people/${DEMOTED}/role`, { role: "member" });
        const lookup = people.page.locator('form[aria-label="History of any member"]');
        check("demoted: the any-member lookup leaves", await lookup.waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false));
        const closed = await people.page.waitForFunction(() => !document.querySelector('dialog[aria-labelledby="audit-dialog-title"]')?.open, null, { timeout: 10000 }).then(() => true, () => false);
        if (!check("demoted: the History dialog closes without a reload", closed)) await shot(people.page, `o7-after-${width}`);
        check("demoted: its revisions are gone from the page", (await rows.count()) === 0, await rows.allInnerTexts());
        check("demoted: the other member's handle is gone from the dialog", !(await dialog.innerText().catch(() => "")).includes(READER));
        // Their own History still opens.
        await people.page.locator(`summary[aria-label="Actions for @${DEMOTED}"]`).click();
        await people.page.locator("details[open] button", { hasText: "History" }).first().click();
        await dialog.locator(".audit-row", { hasText: "changed" }).waitFor({ timeout: 10000 }).catch(() => {});
        check("demoted: their own History opens", (await dialog.locator("h2").innerText()) === `History of @${DEMOTED}` && await visible(dialog.locator(".audit-row", { hasText: "changed" })));
        await dialog.getByRole("button", { name: "Close" }).click();
        check("no page errors on People", !people.errors.length, people.errors);
        await ctx.close();
      }

      row = `O3@${width}`; // live: another client claims, ends the claim, sets a kill and lifts it; /ops follows each
      {
        const ctx = await signIn(browser, READER, width);
        const s = await open(ctx, "/ops");
        const t = await api("POST", `/v1/channels/${encodeURIComponent(CH)}/threads`, { title: `Live ${P} ${width}`, body: "" });
        created.threads.push(t.id);
        await api("POST", `/v1/threads/${t.id}/claim`, {});
        const claim = s.page.locator(`.ops-claim[href="/t/${t.id}"]`);
        check("a new claim appears without navigating", await claim.waitFor({ timeout: 10000 }).then(() => true, () => false));
        await api("POST", `/v1/threads/${t.id}/exit`, { exit: "done" });
        check("the ended claim leaves Live claims", await claim.waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false));
        check("its run appears under Ended runs", await s.page.locator(".ops-run", { hasText: `Live ${P} ${width}` }).waitFor({ timeout: 10000 }).then(() => true, () => false));
        const why = `live check ${P} at ${width}`;
        const k = await api("POST", "/v1/ops/kill", { scope: "channel_tree", target: CH, mode: "drain", reason: why });
        created.kills.add(k.id);
        const row_ = s.page.locator(".ops-kill", { hasText: why });
        check("a kill set elsewhere appears", await row_.waitFor({ timeout: 10000 }).then(() => true, () => false));
        await api("POST", `/v1/ops/kill/${k.id}/lift`, {});
        created.kills.delete(k.id);
        check("a kill lifted elsewhere disappears", await row_.waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false));
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `O4@${width}`; // F3: a failed read shows its own error; the rest of /ops and the app keep working
      {
        const ctx = await signIn(browser, ADMIN, width);
        const fail = (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ title: `Injected failure ${route.request().url().split("/v1/")[1]}` }) });
        const reads = { doctor: "ops/doctor", kills: "ops/kills", claims: "ops/claims", remotes: "ops/remotes" };
        const pattern = (path) => new RegExp(`/v1/${path}(\\?|$)`);
        // Members has no section: its failure shows at the kill form (whose agent list it fills), on load only.
        for (const [name, path] of Object.entries({ ...reads, members: "members" })) {
          await ctx.route(pattern(path), fail);
          const s = await open(ctx, "/ops");
          const alerts = s.page.locator(".ops-page .error[role=alert]", { hasText: "Injected failure" });
          await alerts.first().waitFor({ timeout: 10000 }).catch(() => {});
          // textContent: the members error sits in the kill form's closed <details>, where innerText is empty.
          check(`${name}: one section shows the error`, (await alerts.count()) === 1 && (await alerts.first().textContent()).includes(path), await alerts.allTextContents());
          check(`${name}: Ended runs still loads`, await s.page.locator('[aria-label="Ended runs"], .ops-page :text("No ended runs match")').first().waitFor({ timeout: 10000 }).then(() => true, () => false));
          if (name !== "kills") check(`${name}: kill switches still load`, await s.page.locator('[aria-label="Active kill switches"], .ops-page :text("No kill switch is set")').first().waitFor({ timeout: 10000 }).then(() => true, () => false));
          if (name === "members") {
            await s.page.locator(".ops-kill-form > summary").click();
            check("members: the error shows at the kill form", await visible(s.page.locator(".ops-kill-form .error[role=alert]", { hasText: "Injected failure" })));
            check("members: navigation still renders", (await s.page.locator('nav.sidebar a[href="/ops"]').count()) === 1);
            check("members: Live claims still load", await s.page.locator('[aria-label="Live claims"], .ops-page :text("No live claims")').first().waitFor({ timeout: 10000 }).then(() => true, () => false));
            check("members: Health still loads", await s.page.locator('[aria-label="Health checks"]').waitFor({ timeout: 10000 }).then(() => true, () => false));
          }
          check(`${name}: no page errors`, !s.errors.length, s.errors);
          await ctx.unroute(pattern(path), fail);
          await s.page.close();
        }
        // On a refetch: load cleanly, then fail all four and make each refetch (a kill set, a configuration change).
        const s = await open(ctx, "/ops");
        await s.page.locator('[aria-label="Health checks"]').waitFor({ timeout: 10000 }).catch(() => {});
        for (const path of Object.values(reads)) await ctx.route(pattern(path), fail);
        const why = `refetch check ${P} at ${width}`;
        const k = await api("POST", "/v1/ops/kill", { scope: "channel_tree", target: CH, mode: "drain", reason: why });
        created.kills.add(k.id);
        await applyConfig({ [`channels/${CH}/channel.yaml`]: ((f) => f.text ?? f.content)(await api("GET", `/v1/config/file?path=channels/${CH}/channel.yaml`)).replace(/title: .*/, `title: Ops fixtures (${P}, ${width})`) }, `ops-page ${P}: refetch`);
        const alerts = s.page.locator(".ops-page .error[role=alert]", { hasText: "Injected failure" });
        await s.page.waitForFunction(() => document.querySelectorAll(".ops-page .error[role=alert]").length >= 4, null, { timeout: 10000 }).catch(() => {});
        check("refetch: each failed section shows its error", (await alerts.count()) === 4, await alerts.allInnerTexts());
        check("refetch: Ended runs still shown", await visible(s.page.locator('[aria-label="Ended runs"], .ops-page :text("No ended runs match")')));
        check("refetch: no page errors", !s.errors.length, s.errors);
        // Phones keep the sidebar in a drawer behind the menu button.
        if (await visible(s.page.locator(".menu-btn"))) await s.page.locator(".menu-btn").click();
        await s.page.locator('nav.sidebar a[href="/settings"]').first().click();
        check("refetch: the app still navigates", await s.page.locator("h1", { hasText: "People" }).waitFor({ timeout: 10000 }).then(() => true, () => false));
        await ctx.unrouteAll();
        await api("POST", `/v1/ops/kill/${k.id}/lift`, {});
        created.kills.delete(k.id);
        await ctx.close();
      }

      row = `O5@${width}`; // F4: two admins lift the same switch; the second (no live feed) learns it is gone
      {
        const why = `double lift ${P} at ${width}`;
        const k = await api("POST", "/v1/ops/kill", { scope: "channel_tree", target: CH, mode: "drain", reason: why });
        created.kills.add(k.id);
        const first = await signIn(browser, ADMIN, width);
        const second = await signIn(browser, ADMIN2, width);
        // The second admin's live feed never connects to the server, so only the Lift's own refetch can drop the row.
        await second.routeWebSocket(/\/v1\/sync/, () => {});
        const a = await open(first, "/ops");
        const b = await open(second, "/ops");
        const lift = (s) => s.page.locator(`[aria-label="Lift kill switch ${k.id}"]`);
        await lift(b).waitFor({ timeout: 10000 }).catch(() => {});
        await lift(a).click();
        await lift(a).waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
        created.kills.delete(k.id);
        check("first admin: lifted and gone", (await lift(a).count()) === 0);
        check("second admin: the row is still there (no live feed)", (await lift(b).count()) === 1);
        await lift(b).click();
        await lift(b).waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
        check("second admin: told it is not found", await visible(b.page.locator(".ops-page > .error[role=alert]", { hasText: /not found/i })), await b.page.locator(".ops-page > .error[role=alert]").allInnerTexts());
        check("second admin: the stale row is gone", (await lift(b).count()) === 0);
        check("no page errors", !a.errors.length && !b.errors.length, [...a.errors, ...b.errors]);
        await first.close();
        await second.close();
      }

      row = `O6@${width}`; // a configuration change alone revokes, then restores, the member's read: /ops follows it
      {
        const ctx = await signIn(browser, READER, width);
        const s = await open(ctx, "/ops");
        // The fixtures' claim is held by a person, so no claim event fires: only the access change can refresh.
        const claim = s.page.locator(`.ops-claim[href="/t/${live.id}"]`);
        const run = s.page.locator(".ops-run", { hasText: titles.ended });
        check("before: the live claim is listed", await claim.waitFor({ timeout: 10000 }).then(() => true, () => false));
        check("before: the ended run is listed", await run.waitFor({ timeout: 10000 }).then(() => true, () => false));
        const path = `channels/${CH}/channel.yaml`;
        const text = ((f) => f.text ?? f.content)(await api("GET", `/v1/config/file?path=${path}`));
        const grant = `read: [member:${READER}]`;
        if (!check("the channel grants the member read", text.includes(grant), text)) await shot(s.page, `o6-${width}`);
        await applyConfig({ [path]: text.replace(grant, `read: [member:${ADMIN}]`) }, `ops-page ${P}: revoke read at ${width}`);
        check("revoked: the live claim leaves without a reload", await claim.waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false));
        check("revoked: the ended run leaves without a reload", await run.waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false));
        check("revoked: its titles are gone from the page", !(await s.page.locator(".ops-page").innerText()).includes(P), await s.page.locator(".ops-page").innerText());
        await shot(s.page, `ops-revoked-${width}`);
        await applyConfig({ [path]: text }, `ops-page ${P}: grant read back at ${width}`);
        check("granted: the live claim comes back", await claim.waitFor({ timeout: 10000 }).then(() => true, () => false));
        check("granted: the ended run comes back", await run.waitFor({ timeout: 10000 }).then(() => true, () => false));
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `O8@${width}`; // cloud runners: one without a key, its state, its own key, Stop and Start again
      {
        const member = await signIn(browser, READER, width);
        const m = await open(member, "/ops");
        check("a member sees no Cloud runners", (await m.page.locator("#ops-runners").count()) === 0);
        await member.close();
        const ctx = await signIn(browser, ADMIN, width);
        const s = await open(ctx, "/ops");
        const runner = s.page.locator(".ops-runner", { hasText: RUNNER });
        if (!created.runner) {
          check("none yet, said plainly", await s.page.getByText("No cloud runners.").waitFor({ timeout: 10000 }).then(() => true, () => false));
          await api("POST", "/v1/people/invite", { handle: LEAD, name: LEAD, kind: "agent" });
          created.members.push(LEAD);
          const secrets = await api("GET", "/v1/config/file?path=secrets.yaml").then((x) => x.text ?? x.content ?? "", () => "");
          await applyConfig({ "secrets.yaml": `${secrets}\n${P}-key: { description: Never set }\n`, [RUNNERS_FILE]: `${RUNNER}:\n  adapter: factory\n  secret: ${P}-key\n  agents: [${LEAD}]\n  runs: [{ model: gemini-4-neon, efforts: [medium] }]\n  workspaces: [main]\n  environments: { droid: env-1 }\n  runtime_mode: auto\n  max_budget: 500000\n` }, `ops-page ${P}: runner`);
          created.runner = { "secrets.yaml": secrets || null, [RUNNERS_FILE]: null }; // as it was
        }
        const shows = (text) => runner.filter({ hasText: text }).waitFor({ timeout: 15000 }).then(() => true, () => false);
        check("a runner without its vendor's key reads as blocked, with the reason", await shows("The Factory key is not set") && await visible(runner.locator(".chip", { hasText: "Blocked" })), await runner.allInnerTexts());
        check("what it spent of its budget", await shows("0 of 500,000 Factory credits this month"), await runner.allInnerTexts());
        check("it names its leads' agent", (await runner.innerText()).includes(`@${LEAD}`));
        await runner.getByRole("button", { name: `New key for ${RUNNER}` }).click();
        const made = s.page.locator('.ok[role="status"]', { hasText: `${RUNNER}'s new key` });
        check("its new key is shown, with the name to keep it under", await made.waitFor({ timeout: 10000 }).then(() => true, () => false) && (await made.innerText()).includes("MUE_RUNNER_KEY") && (await made.locator("pre").innerText()).length > 20);
        await made.getByRole("button", { name: "Done" }).click();
        check("Done puts the key away", (await made.count()) === 0);
        check("the row says who made it", await shows(`by @${ADMIN}, never used`), await runner.allInnerTexts());
        await runner.getByRole("button", { name: `Stop ${RUNNER}` }).click();
        check("stopped, and by whom", await shows(`Stopped by @${ADMIN}`), await runner.allInnerTexts());
        check("asked to confirm the stop", s.dialogs.some((d) => d.includes(`Stop ${RUNNER}?`)), s.dialogs);
        await shot(s.page, `ops-runner-${width}`);
        await runner.getByRole("button", { name: `Start ${RUNNER} again` }).click();
        check("started again", await runner.getByRole("button", { name: `Stop ${RUNNER}` }).waitFor({ timeout: 10000 }).then(() => true, () => false));
        await runner.getByRole("button", { name: `Revoke ${RUNNER}'s key` }).click();
        check("its key revoked", await shows("No key yet"), await runner.allInnerTexts());
        check("the page is no wider than the screen", await s.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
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
