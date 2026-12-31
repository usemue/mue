// The project page's acceptance matrix (ADR 0009). A Playwright script, not run by
// `bun test`. It seeds its own fixtures through the API under a run-unique prefix, signs browsers in with login
// tickets, runs every row at each width, and cleans up in `finally`. Point it at a throwaway server only: when they are
// missing it adds a leads channel (`leads:`) and a default lead template, and keeps them (lead threads live there); its
// own second template and path rule are removed again.
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/project-page.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_ROWS (e.g. D2,D3) to run
// some rows only, MUE_SKIP_ROWS to run all but some, MUE_SHOTS (a directory for screenshots of failures).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`project-page.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,390").split(",").map(Number);
const ROWS = process.env.MUE_ROWS ? new Set(process.env.MUE_ROWS.split(",")) : null;
const SKIP = new Set(process.env.MUE_SKIP_ROWS?.split(","));
const SHOTS = process.env.MUE_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

// ---- Admin API (bearer token).
const api = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};
const q = (o) => `?${new URLSearchParams(o)}`;
const configFile = async (path) => api("GET", `/v1/config/file${q({ path })}`).then((f) => f.text ?? f.content ?? null, () => null);
const applyConfig = async (files, title) => {
  const d = await api("POST", "/v1/config/drafts", { files, title });
  return api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });
};
const writeDoc = (path, text, base_rev = null) => api("PUT", "/v1/docs/file", { path, text, base_rev, message: "project-page matrix" });
const readDoc = (path) => api("GET", `/v1/docs/file${q({ path })}`);
const thread = (id) => api("GET", `/v1/threads/${id}`);
const post = (id, body) => api("POST", `/v1/threads/${id}/messages`, { body });

// ---- Results.
const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};
const run = (id) => (!ROWS || ROWS.has(id)) && !SKIP.has(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Fixtures.
const P = `pp${Date.now().toString(36)}`;
const ME = `${P}-me`, OTHER = `${P}-ro`, NOPOST = `${P}-np`;
// A member who is not an admin (MGR) manages an agent (AG) and may post in two department lead channels, not a third.
const MGR = `${P}-mgr`, AG = `${P}-ag`, DEPT = `${P}-dept`, DEPT2 = `${P}-dept2`, DEPTX = `${P}-deptx`;
const A = `${P}-alpha`, B = `${P}-beta`, LOCKED = `${P}-locked`;
const created = { members: [], projects: [], threads: [], config: null };
const TASKS = "# Matrix plan\nowner: matrix # kept\ntasks:\n  - key: one\n    title: First task\n    estimate: 3 # days\n  - key: two\n    title: Second task\n    after: [one]\n";

async function setupConfig() {
  const installation = await configFile("ops/installation.yaml");
  const tags = await configFile("taxonomy/tags.yaml");
  const files = {};
  let leads = /^leads:\s*(\S+)/m.exec(installation ?? "")?.[1];
  if (!leads) {
    leads = `${P}-leads`;
    fx.leadsOwned = true; // L1 changes this channel's grants, so only on a channel the matrix made itself
    files[`channels/${leads}/channel.yaml`] = `schema: 1\nid: ch_${P}leads\ntitle: Leads (matrix)\n`;
    files["ops/installation.yaml"] = `${installation.trimEnd()}\nleads: ${leads}\n`;
  }
  const templates = (await api("GET", "/v1/lead-templates")).templates;
  if (!templates.some((t) => t.name === "default")) files["policies/leads/default.md"] = "---\ntitle: Default lead\ndescription: Leads the project towards its goal.\n---\nYou lead this project.\n";
  files[`policies/leads/${P}.md`] = `---\ntitle: Matrix lead ${P}\ndescription: A second template for the matrix.\n---\nYou lead this project, carefully.\n`;
  const rule = `  "workspace:projects/${LOCKED}/": { grants: { edit: [member:${ME}] } }\n`;
  files["taxonomy/tags.yaml"] = `${(tags ?? "paths:\n").trimEnd()}\n${rule}`;
  // Restored afterwards: the path rule and the run's template (not the leads channel, which now holds lead threads).
  created.config = { "taxonomy/tags.yaml": tags, [`policies/leads/${P}.md`]: null };
  await applyConfig(files, `project-page matrix ${P}`);
  return leads;
}

async function cleanup() {
  for (const t of created.threads) await api("POST", `/v1/threads/${t}/cancel`, {}).catch(() => {});
  for (const slug of created.projects) {
    for (const f of ["tasks.yaml", "project.yaml"]) await api("DELETE", `/v1/docs/file${q({ path: `projects/${slug}/${f}` })}`).catch(() => {});
  }
  if (created.config) await applyConfig(created.config, `project-page matrix ${P}: clean up`).catch((e) => console.log(`cleanup: config not restored (${e.message})`));
  for (const h of created.members) await api("POST", `/v1/people/${h}/remove`, {}).catch(() => {});
}

/** A browser context signed in as `handle`, with a JSON API that acts as that member (cookie session). */
async function signIn(browser, handle, width) {
  const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.close();
  const as = async (method, path, data) => {
    const r = await ctx.request.fetch(BASE + path, { method, headers: { origin: BASE, "content-type": "application/json" }, ...(data === undefined ? {} : { data }) });
    if (!r.ok()) throw new Error(`${handle} ${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return { ctx, as };
}

/** A page with its dialogs answered by `mode` and recorded, and page errors collected. */
async function open(ctx) {
  const page = await ctx.newPage();
  const s = { page, dialogs: [], errors: [], mode: "dismiss" };
  page.on("dialog", async (d) => { s.dialogs.push(d.type() === "beforeunload" ? "beforeunload" : d.message()); await (s.mode === "accept" ? d.accept() : d.dismiss()).catch(() => {}); });
  page.on("pageerror", (e) => s.errors.push(String(e)));
  return s;
}

// ---- Page helpers.
const settle = (page, ms = 500) => page.waitForTimeout(ms);
const conv = (page) => page.locator(".project-messages");
const msgs = (page) => page.locator(".project-messages .msg");
const editBox = (page) => page.getByRole("textbox", { name: "Edit message" });
const composer = (page) => page.getByRole("textbox", { name: "Message the lead" });
/** An item of the project header's "…" menu (Project options); `click` and `count` open the menu first. */
const menuItem = (page, name) => {
  const open = async () => { if (!(await page.locator(".project-head details.menu").evaluate((d) => d.open))) await page.locator('.project-head summary[aria-label="Project options"]').click(); };
  const item = () => page.locator(".project-head .menu-body").getByRole("button", { name, exact: typeof name === "string" });
  return {
    click: async () => { await open(); await item().click(); },
    count: async () => { await open(); const n = await item().count(); await page.keyboard.press("Escape"); return n; },
  };
};
const planTab = (page) => menuItem(page, /^Plan ·/);
const leadTab = (page) => menuItem(page, "Conversation");
const projectRow = (page, slug) => page.locator(".inbox-row").filter({ hasText: slug }).first();
/** The project facts (behind About, in the header's menu, on a phone), shown. */
async function facts(page) {
  const el = page.locator(".project-head .project-facts");
  await page.locator(".project-head .project-heading").waitFor();
  if (!(await el.isVisible())) await menuItem(page, "About").click();
  return el;
}
/** Back from a conversation to the list (a phone shows one or the other). */
const backToList = (page) => page.locator(".project-head .chat-back").click();
/** Opens another project from the list, going back to it first on a phone. */
async function openRow(page, slug) {
  if (!(await projectRow(page, slug).isVisible())) await backToList(page);
  await projectRow(page, slug).click();
}
/** Opens the New project form (from the list, on a phone) with its "More options" (name, template, owner, parent) shown. */
async function newProject(page) {
  const button = page.locator(".inbox-list-head").getByRole("button", { name: "New", exact: true });
  if (!(await button.isVisible())) await backToList(page);
  await button.click();
  const more = page.locator("#new-project details.chat-new-more");
  await more.waitFor();
  if (!(await more.evaluate((d) => d.open))) await more.locator("summary").click();
  return page.locator("#new-project");
}
/** Closes the New project form as a person would: its Back on a phone, New again elsewhere (both ask when it is dirty). */
async function closeForm(page) {
  const back = page.locator("#new-project .chat-back");
  if (await back.isVisible()) await back.click();
  else await page.locator(".inbox-list-head").getByRole("button", { name: "New", exact: true }).click();
}
// The New project form's fields (a label's name also holds its control's value, hence the anchored patterns).
const nameField = (form) => form.getByLabel(/^Name/);
const keyField = (form) => form.getByLabel(/^Short name/);
const goalField = (form) => form.getByLabel(/^What is this project for\?/);
const leadField = (form) => form.locator("#new-project-lead");
/** Leaves the page for Docs through the navigation (the drawer, on a phone). */
async function leave(page) {
  const docs = page.locator("#workspace-navigation a[href='/docs']");
  if (!(await docs.isVisible())) await page.getByRole("button", { name: /workspace navigation$/ }).click();
  await docs.click();
}
const url = (page) => new URL(page.url());
const appDown = async (page) => (await page.getByText("This page couldn’t load").count()) > 0;
async function gotoProject(page, slug, extra = "") {
  await page.goto(`${BASE}/projects?p=${slug}${extra}`);
  await page.locator(".project-heading, .plan-editor").first().waitFor({ timeout: 15000 });
  await settle(page);
}
async function waitLead(page) {
  await msgs(page).first().waitFor({ timeout: 15000 });
  await settle(page, 300);
}
/** Marks a message row (to tell later whether it was recreated) and returns its locator. */
async function mark(locator, name) {
  await locator.evaluate((el, n) => { el.dataset.mark = n; }, name);
  return locator.page().locator(`[data-mark="${name}"]`);
}
/** Opens the edit of the oldest visible message in the conversation (it is ours) and types into it. */
async function editOldest(page, text, name = "edited") {
  const first = msgs(page).filter({ has: page.getByRole("button", { name: /^Edit your message/ }) }).first();
  const row = await mark(first, name);
  await row.hover();
  await row.getByRole("button", { name: /^Edit your message/ }).click();
  const box = row.getByRole("textbox", { name: "Edit message" });
  const body = await box.inputValue();
  if (text !== undefined) await box.fill(text);
  return { row, box, body };
}
/** Opens the edit of our own message with this text. */
async function editMessage(page, text, typed, name = "edited") {
  const row = await mark(msgs(page).filter({ hasText: text.split("\n")[0] }).first(), name);
  await row.hover();
  await row.getByRole("button", { name: /^Edit your message/ }).click();
  const box = row.getByRole("textbox", { name: "Edit message" });
  if (typed !== undefined) await box.fill(typed);
  return { row, box };
}
const lastHas = (page, text, sel = ".project-messages .msg:last-child") => page.waitForFunction(([s, t]) => document.querySelector(s)?.textContent.includes(t), [sel, text], { timeout: 15000 });
/** A message anywhere in a thread (paging back past the latest 200). */
async function findMessage(threadId, pred) {
  for (let before; ;) {
    const t = await api("GET", `/v1/threads/${threadId}${before ? q({ before }) : ""}`);
    const m = t.messages.find(pred);
    if (m || !t.older) return m;
    before = t.older;
  }
}
const messageId = async (threadId, body) => (await findMessage(threadId, (m) => m.body === body))?.id;
const bodyOf = async (threadId, id) => (await findMessage(threadId, (m) => m.id === id))?.body;
/** Holds the next matching request until released; `fail` answers it with an error instead of sending it. */
async function hold(page, pattern, method) {
  let release;
  const gate = new Promise((r) => { release = r; });
  let seen = false;
  const handler = async (route) => {
    if (route.request().method() !== method || seen) return route.fallback();
    seen = true;
    const how = await gate;
    if (how === "fail") await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ title: "Held and refused by the matrix", code: "matrix_refused" }) }).catch(() => {});
    else await route.fallback().catch(() => {});
    await page.unroute(pattern, handler).catch(() => {});
  };
  await page.route(pattern, handler);
  return { release: (how = "ok") => release(how), seen: () => seen };
}
/** Serves one malformed `projects.get` body (tasks: [null]): the page body copes, the view throws into its backstop. */
async function breakView(page, slug) {
  const pattern = `**/v1/projects/${slug}`;
  let done = false;
  await page.route(pattern, async (route) => {
    if (done || route.request().method() !== "GET") return route.fallback();
    done = true;
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { ...body, tasks: [null] } });
  });
  await api("POST", `/v1/projects/${slug}/lead`, { body: `Nudge ${Date.now()}` }).catch(() => post(fx.plain, `Nudge ${Date.now()}`));
  await page.locator(".backstop").waitFor({ timeout: 15000 });
  return async () => { await page.unroute(pattern); };
}

// ---- Fixtures through the API.
const fx = {};
async function seed(browser) {
  for (const h of [ME, OTHER, NOPOST]) { await api("POST", "/v1/people/invite", { handle: h, name: h, kind: "human" }); created.members.push(h); }
  fx.leads = await setupConfig();
  await seedLeads();
  for (const [slug, extra] of [[A, {}], [B, { parent: A }]]) {
    await api("POST", "/v1/projects", { slug, title: `Matrix ${slug}`, goal: `Prove the project page for ${slug}.\nDone when the matrix passes.`, lead: "claude", owner: ME, ...extra });
    created.projects.push(slug);
  }
  await writeDoc(`projects/${A}/tasks.yaml`, TASKS);
  fx.leadA = (await api("GET", `/v1/projects/${A}`)).lead_thread;
  fx.leadB = (await api("GET", `/v1/projects/${B}`)).lead_thread;
  const me = await signIn(browser, ME, 1440);
  // 216 of our own messages in A's lead thread (a full 200 window), a few in B's; a plain thread with 216 for T1.
  for (let i = 1; i <= 216; i++) await me.as("POST", `/v1/projects/${A}/lead`, { body: `Alpha note ${String(i).padStart(3, "0")}\n\nsecond line\n\nthird line` });
  for (let i = 1; i <= 6; i++) await me.as("POST", `/v1/projects/${B}/lead`, { body: `Beta note ${i}` });
  const t = await me.as("POST", "/v1/channels/general/threads", { title: `Matrix plain thread ${P}`, body: "Plain thread root" });
  fx.plain = t.id ?? t.thread?.id;
  created.threads.push(fx.plain);
  for (let i = 1; i <= 216; i++) await me.as("POST", `/v1/threads/${fx.plain}/messages`, { body: `Plain note ${String(i).padStart(3, "0")}` });
  // X1: thread A links to thread B in its root message.
  const xb = await me.as("POST", "/v1/channels/general/threads", { title: `Matrix X1 target ${P}`, body: "X1 target root" });
  fx.xb = xb.id ?? xb.thread?.id;
  const xa = await me.as("POST", "/v1/channels/general/threads", { title: `Matrix X1 source ${P}`, body: `X1 source root, see ${fx.xb}` });
  fx.xa = xa.id ?? xa.thread?.id;
  created.threads.push(fx.xa, fx.xb);
  await me.ctx.close();
}

/**
 * Fixtures: MGR manages AG and may post in DEPT and DEPT2, not DEPTX; LOCKED is a project without a lead that
 * only ME may edit. The department channels are kept afterwards: they hold lead threads (a throwaway server only).
 */
async function seedLeads() {
  for (const [h, kind] of [[MGR, "human"], [AG, "agent"]]) { await api("POST", "/v1/people/invite", { handle: h, name: h, kind }); created.members.push(h); }
  const agentFile = await configFile(`people/members/${AG}.yaml`);
  const dept = (id, title, post) => `schema: 1\nid: ch_${id}\ntitle: ${title}\naccess:\n  grants:\n    post: [${post}]\n`;
  await applyConfig({
    [`people/members/${AG}.yaml`]: `${agentFile.trimEnd()}\nmanager: ${MGR}\n`,
    [`channels/${DEPT}/channel.yaml`]: dept(`${P}dept`, `Department leads ${P}`, `member:${MGR}, member:${AG}`),
    [`channels/${DEPT2}/channel.yaml`]: dept(`${P}dept2`, `Department two leads ${P}`, `member:${MGR}, member:${AG}`),
    [`channels/${DEPTX}/channel.yaml`]: dept(`${P}deptx`, `Closed leads ${P}`, `member:${ME}`),
  }, `project-page matrix ${P}: department lead channels`);
  await writeDoc(`projects/${LOCKED}/project.yaml`, `title: Locked ${P}\ngoal: Nobody leads this yet.\n`);
  created.projects.push(LOCKED);
}

/** A plan-only, channel-less project with no lead thread (D7), one per width. */
async function planOnly(width) {
  const slug = `${P}-plan${width}`;
  await writeDoc(`projects/${slug}/project.yaml`, `title: Plan only ${width}\n`);
  await writeDoc(`projects/${slug}/tasks.yaml`, "tasks:\n  - key: only\n    title: The only task\n");
  created.projects.push(slug);
  return slug;
}

// ---- Rows.
async function D1(s, w) {
  const { page } = s;
  await gotoProject(page, B); await waitLead(page);
  const own = (await thread(fx.leadB)).messages.filter((m) => m.body.startsWith("Beta note 2")).at(-1).body;
  const text = `Beta note 2, edited (D1 ${w})`;
  const { row, box } = await editMessage(page, own, text);
  await post(fx.leadB, `D1 live reply ${Date.now()}`);
  await lastHas(page, "D1 live reply"); await settle(page);
  check("same row, same text", (await row.count()) === 1 && (await box.inputValue()) === text);
  const save = row.getByRole("button", { name: "Save", exact: true });
  check("Save enabled", await save.isEnabled());
  const id = await messageId(fx.leadB, own);
  await save.click(); await settle(page, 1200);
  check("saved to the original id", (await bodyOf(fx.leadB, id)) === text);
}

async function D2(s) {
  const { page } = s;
  await gotoProject(page, A, "&tab=lead"); await waitLead(page);
  await conv(page).evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
  const { row, box, body } = await editOldest(page, undefined, "d2");
  await box.fill(`${body} (D2 edit)`);
  const id = await messageId(fx.leadA, body);
  // Back to the bottom, typing in the composer.
  await conv(page).evaluate((el) => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); });
  await composer(page).click();
  await composer(page).fill("D2 composer draft");
  await composer(page).evaluate((el) => el.setSelectionRange(3, 3));
  const scrollY = await page.evaluate(() => window.scrollY);
  const reply = `D2 reply ${Date.now()}`;
  await post(fx.leadA, reply);
  await lastHas(page, reply); await settle(page);
  check("edited row pinned with its text", (await row.count()) === 1 && (await box.inputValue()) === `${body} (D2 edit)` && (await page.locator(".msg-pinned-note").count()) === 1);
  const focus = await page.evaluate(() => ({ composer: document.activeElement?.getAttribute("placeholder")?.startsWith("Message @"), caret: document.activeElement?.selectionStart }));
  check("composer keeps focus and caret", focus.composer && focus.caret === 3, focus);
  check("the page did not scroll", (await page.evaluate(() => window.scrollY)) === scrollY);
  const gap = await conv(page).evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
  check("the conversation follows the newest message", gap <= 4, { gap });
  await row.getByRole("button", { name: "Save", exact: true }).click(); await settle(page, 1200);
  check("saved to the original id", (await bodyOf(fx.leadA, id)) === `${body} (D2 edit)`);
  check("the pinned row leaves after save", (await row.count()) === 0 && (await page.locator(".msg-pinned-note").count()) === 0);
  await composer(page).fill("");
}

async function D3(s) {
  const { page } = s;
  await gotoProject(page, A, "&tab=lead"); await waitLead(page);
  await conv(page).evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
  // N replies while the edit stays open.
  const { row, box, body } = await editOldest(page, undefined, "d3");
  await box.fill(`${body} (D3)`);
  for (let i = 0; i < 4; i++) await post(fx.leadA, `D3 reply ${i} ${Date.now()}`);
  await lastHas(page, "D3 reply 3"); await settle(page);
  check("N replies: row pinned, text kept", (await row.count()) === 1 && (await box.inputValue()) === `${body} (D3)`);
  await row.getByRole("button", { name: "Cancel" }).click();
  s.mode = "accept"; await settle(page); s.mode = "dismiss";
  // Variant: typing in the edited message while replies evict it.
  await conv(page).evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
  const v = await editOldest(page, undefined, "d3v");
  const node = await v.box.evaluateHandle((el) => el);
  await v.box.click();
  await v.box.press("Control+End");
  const typed = [];
  for (let i = 0; i < 4; i++) {
    await post(fx.leadA, `D3 typing reply ${i} ${Date.now()}`);
    const chunk = ` k${i}`;
    await page.keyboard.type(chunk, { delay: 30 });
    typed.push(chunk);
    await settle(page, 350);
  }
  await lastHas(page, "D3 typing reply 3"); await settle(page);
  const state = await page.evaluate((n) => ({ same: document.activeElement === n, caret: document.activeElement?.selectionStart, value: document.activeElement?.value }), node);
  check("variant: the same textarea keeps focus", state.same, state);
  check("variant: every keystroke kept, caret at the end", state.value === `${v.body}${typed.join("")}` && state.caret === state.value.length, state);
  const id = await messageId(fx.leadA, v.body);
  await v.row.getByRole("button", { name: "Save", exact: true }).click(); await settle(page, 1200);
  check("variant: saved to the original id", (await bodyOf(fx.leadA, id)) === `${v.body}${typed.join("")}`);
}

async function D3s(s, w) {
  const { page } = s;
  // Message: a delayed PATCH while replies evict the row.
  for (const outcome of ["ok", "fail"]) {
    await gotoProject(page, A, "&tab=lead"); await waitLead(page);
    await conv(page).evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
    const { row, box, body } = await editOldest(page, undefined, `d3s-${outcome}`);
    await box.fill(`${body} (D3s ${outcome})`);
    const held = await hold(page, "**/v1/messages/*", "PATCH");
    await row.getByRole("button", { name: "Save", exact: true }).click();
    await settle(page, 300);
    check(`message ${outcome}: read-only while saving`, (await box.getAttribute("readonly")) !== null && held.seen());
    for (let i = 0; i < 3; i++) await post(fx.leadA, `D3s evict ${outcome} ${i} ${Date.now()}`);
    await lastHas(page, `D3s evict ${outcome} 2`); await settle(page);
    check(`message ${outcome}: pinned while saving`, (await row.count()) === 1 && (await box.inputValue()) === `${body} (D3s ${outcome})`);
    held.release(outcome); await settle(page, 1200);
    if (outcome === "ok") check("message ok: cleared, the row leaves", (await row.count()) === 0);
    else check("message fail: text kept with the error, writable", (await box.inputValue()) === `${body} (D3s fail)` && (await row.locator(".error").count()) === 1 && (await box.getAttribute("readonly")) === null);
    if (outcome === "fail") { s.mode = "accept"; await row.getByRole("button", { name: "Cancel" }).click(); await settle(page); s.mode = "dismiss"; }
  }
  // Plan: a delayed write across a boundary reset.
  for (const outcome of ["ok", "fail"]) {
    await gotoProject(page, A, "&tab=plan");
    await page.getByRole("button", { name: "Edit plan" }).click();
    const editor = page.locator("#project-plan-editor");
    await editor.locator(".plan-task-summary").first().click();
    const name = editor.locator(".plan-task-name").first();
    const title = `First task (D3s ${outcome} ${w})`;
    await name.fill(title);
    const held = await hold(page, "**/v1/docs/file*", "PUT");
    await editor.getByRole("button", { name: "Save plan" }).click(); await settle(page, 300);
    const restore = await breakView(page, A);
    await restore();
    await page.locator(".backstop").getByRole("button", { name: "Retry" }).click();
    await page.locator("#project-plan-editor").waitFor({ timeout: 10000 }); await settle(page);
    const restored = { saving: await page.getByRole("button", { name: "Saving…" }).count(), disabled: await page.locator("#project-plan-editor .plan-task-name").first().isDisabled(), url: page.url(), seen: held.seen() };
    check(`plan ${outcome}: restored after the reset, still saving`, restored.saving === 1 && restored.disabled, restored);
    held.release(outcome); await settle(page, 1500);
    if (outcome === "ok") check("plan ok: cleared and closed", !url(page).searchParams.has("edit") && (await page.locator("#project-plan-editor").count()) === 0 && (await readDoc(`projects/${A}/tasks.yaml`)).text.includes(title));
    else {
      await page.locator("#project-plan-editor .plan-task-summary").first().click();
      check("plan fail: text kept with the error", (await page.locator("#project-plan-editor .plan-task-name").first().inputValue()) === title && (await page.locator("#project-plan-editor .error").count()) >= 1);
      s.mode = "accept"; await page.locator("#project-plan-editor").getByRole("button", { name: "Cancel" }).first().click(); await settle(page); s.mode = "dismiss";
    }
  }
  // Each draft: a delayed save, an accepted page leave, return, reopen the same key and type, then the late completion.
  for (const outcome of ["ok", "fail"]) {
    // Message.
    await gotoProject(page, B); await waitLead(page);
    const own = (await thread(fx.leadB)).messages.filter((m) => m.body.startsWith("Beta note")).at(-1).body;
    let e = await editMessage(page, own, `${own} (late ${outcome})`, `late-${outcome}`);
    let held = await hold(page, "**/v1/messages/*", "PATCH");
    await e.row.getByRole("button", { name: "Save", exact: true }).click(); await settle(page, 300);
    s.mode = "accept"; await leave(page); await page.waitForURL((u) => u.pathname === "/docs"); s.mode = "dismiss";
    await page.goBack(); await waitLead(page);
    e = await editMessage(page, own, `${own} reopened`, `reopen-${outcome}`);
    held.release(outcome); await settle(page, 1500);
    check(`message ${outcome}: the reopened edit survives the late completion`, (await e.box.count()) === 1 && (await e.box.inputValue()) === `${own} reopened` && (await e.row.locator(".error").count()) === 0);
    s.mode = "accept"; await e.row.getByRole("button", { name: "Cancel" }).click(); await settle(page); s.mode = "dismiss";
    // Plan.
    await gotoProject(page, A, "&tab=plan");
    await page.getByRole("button", { name: "Edit plan" }).click();
    let editor = page.locator("#project-plan-editor");
    await editor.locator(".plan-task-summary").first().click();
    await editor.locator(".plan-task-name").first().fill(`Late plan ${outcome}`);
    held = await hold(page, "**/v1/docs/file*", "PUT");
    await editor.getByRole("button", { name: "Save plan" }).click(); await settle(page, 300);
    s.mode = "accept"; await leave(page); await page.waitForURL((u) => u.pathname === "/docs"); s.mode = "dismiss";
    await page.goBack(); await page.locator("#project-plan-editor .plan-task-summary").first().waitFor({ timeout: 10000 });
    editor = page.locator("#project-plan-editor");
    await editor.locator(".plan-task-summary").first().click();
    await editor.locator(".plan-task-name").first().fill(`Reopened plan ${outcome}`);
    held.release(outcome); await settle(page, 1500);
    check(`plan ${outcome}: the reopened editor survives the late completion`, url(page).searchParams.get("edit") === "plan" && (await editor.locator(".plan-task-name").first().inputValue()) === `Reopened plan ${outcome}` && (await editor.locator(".error").count()) === 0);
    s.mode = "accept"; await editor.getByRole("button", { name: "Cancel" }).first().click(); await settle(page); s.mode = "dismiss";
    // New project.
    await gotoProject(page, A, "&tab=lead");
    const slug = `${P}-late-${outcome}-${w}`;
    const form = await newProject(page);
    await nameField(form).fill(`Late ${slug}`);
    await keyField(form).fill(slug);
    await goalField(form).fill("Late start.");
    await leadField(form).selectOption(ME);
    held = await hold(page, "**/v1/projects", "POST");
    await form.getByRole("button", { name: "Start" }).click(); await settle(page, 300);
    s.mode = "accept"; await leave(page); await page.waitForURL((u) => u.pathname === "/docs"); s.mode = "dismiss";
    await page.goBack(); await page.locator(w >= 600 ? ".project-heading" : "#projects-heading").waitFor({ timeout: 10000 }); // a phone came from the list
    await newProject(page);
    await nameField(form).fill(`Reopened ${outcome}`);
    const before = page.url();
    held.release(outcome); await settle(page, 1500);
    if (outcome === "ok") created.projects.push(slug);
    check(`new project ${outcome}: the reopened form survives, the URL stays`, page.url() === before && (await form.count()) === 1 && (await nameField(form).inputValue()) === `Reopened ${outcome}` && (await form.locator(".error").count()) === 0);
    s.mode = "accept"; await closeForm(page); await settle(page); s.mode = "dismiss";
  }
}

/** Opens a dirty message edit on project `slug`'s lead view, triggers a navigation, checks prompt/cancel/accept. */
async function guarded(s, label, slug, leadId, trigger, after) {
  const { page } = s;
  await gotoProject(page, slug, "&tab=lead"); await waitLead(page);
  const own = (await thread(leadId)).messages.filter((m) => /^(Alpha|Beta) note/.test(m.body)).at(-1).body;
  const { box } = await editMessage(page, own, `${own} (D4 ${label})`, `d4-${label}`);
  const at = page.url();
  s.dialogs.length = 0;
  await trigger(page); await settle(page);
  check(`${label}: prompts; cancel keeps everything`, s.dialogs.length === 1 && page.url() === at && (await box.inputValue()) === `${own} (D4 ${label})`, s.dialogs);
  s.mode = "accept"; s.dialogs.length = 0;
  await trigger(page); await settle(page, 800);
  s.mode = "dismiss";
  check(`${label}: accept moves on`, s.dialogs.length === 1 && page.url() !== at, page.url());
  if (after) await after(page);
  await gotoProject(page, slug, "&tab=lead"); await waitLead(page);
  check(`${label}: returning shows no editor`, (await editBox(page).count()) === 0);
  await page.goto(`${BASE}/t/${leadId}`); await page.locator(".conversation .msg").first().waitFor();
  check(`${label}: the lead thread shows no editor`, (await page.getByRole("textbox", { name: "Edit message" }).count()) === 0);
}

async function D4(s, w) {
  await guarded(s, "plan tab", A, fx.leadA, (p) => planTab(p).click());
  if (w >= 600) await guarded(s, "project row", A, fx.leadA, (p) => projectRow(p, B).click());
  else await guarded(s, "back to projects", A, fx.leadA, (p) => backToList(p));
  await guarded(s, "parent link", B, fx.leadB, async (p) => (await facts(p)).locator("a").first().click());
  await guarded(s, "page leave", A, fx.leadA, (p) => leave(p));
}

async function D5(s, w) {
  const { page } = s;
  // The plan editor: Lead → Plan → Edit plan (push) → dirty → Back.
  await gotoProject(page, A, "&tab=lead");
  await planTab(page).click(); await settle(page);
  await page.getByRole("button", { name: "Edit plan" }).click();
  const editor = page.locator("#project-plan-editor");
  await editor.locator(".plan-task-summary").first().click();
  const name = editor.locator(".plan-task-name").first();
  const server = await name.inputValue();
  await name.fill("D5 dirty title");
  s.dialogs.length = 0;
  await page.goBack(); await settle(page);
  check("plan: Back prompts; cancel keeps the editor and the text", s.dialogs.length === 1 && url(page).searchParams.get("edit") === "plan" && (await name.inputValue()) === "D5 dirty title", { dialogs: s.dialogs, url: page.url() });
  s.mode = "accept"; s.dialogs.length = 0;
  await page.goBack(); await settle(page, 800); s.mode = "dismiss";
  check("plan: accept shows the Plan list, heading Projects", s.dialogs.length === 1 && url(page).searchParams.get("tab") === "plan" && !url(page).searchParams.has("edit") && (await editor.count()) === 0 && (await page.locator("h1").innerText()) === "Projects", page.url());
  await page.goForward(); await page.locator("#project-plan-editor .plan-task-summary").first().waitFor({ timeout: 10000 });
  await page.locator("#project-plan-editor .plan-task-summary").first().click();
  check("plan: Forward opens a fresh editor from the server", (await page.locator("#project-plan-editor .plan-task-name").first().inputValue()) === server);
  s.dialogs.length = 0;
  await page.goBack(); await settle(page);
  check("plan: a clean editor goes Back without a prompt", s.dialogs.length === 0 && !url(page).searchParams.has("edit") && (await editor.count()) === 0);
  // A message edit: B → A (push; through the list on a phone) → dirty → Back.
  await gotoProject(page, B); await openRow(page, A);
  await page.waitForURL((u) => u.searchParams.get("p") === A); await waitLead(page);
  const own = (await thread(fx.leadA)).messages.filter((m) => m.body.startsWith("Alpha note")).at(-1).body;
  const { box } = await editMessage(page, own, `${own} (D5)`, "d5");
  s.dialogs.length = 0;
  await page.goBack(); await settle(page);
  check("message: Back prompts; cancel keeps the edit", s.dialogs.length === 1 && url(page).searchParams.get("p") === A && (await box.inputValue()) === `${own} (D5)`);
  s.mode = "accept"; await page.goBack(); await settle(page, 800); s.mode = "dismiss";
  check("message: accept goes back", url(page).searchParams.get("p") === (w >= 600 ? B : null), page.url());
  await page.goForward(); await waitLead(page);
  check("message: Forward shows no editor", (await editBox(page).count()) === 0);
}

async function D6(s, w) {
  const { page } = s;
  const clean = async (label, slug, leadId, trigger) => {
    await gotoProject(page, slug, "&tab=lead"); await waitLead(page);
    const own = (await thread(leadId)).messages.filter((m) => /^(Alpha|Beta) note/.test(m.body)).at(-1).body;
    await editMessage(page, own, undefined, `d6-${label}`);
    s.dialogs.length = 0;
    await trigger(page); await settle(page, 800);
    check(`${label}: no prompt`, s.dialogs.length === 0, s.dialogs);
    await gotoProject(page, slug, "&tab=lead"); await waitLead(page);
    check(`${label}: no restored draft`, (await editBox(page).count()) === 0);
  };
  await clean("plan tab", A, fx.leadA, (p) => planTab(p).click());
  await clean(w >= 600 ? "project row" : "back to projects", A, fx.leadA, (p) => (w >= 600 ? projectRow(p, B).click() : backToList(p)));
  await clean("parent link", B, fx.leadB, async (p) => (await facts(p)).locator("a").first().click());
  await clean("page leave", A, fx.leadA, (p) => leave(p));
  await clean("Back", A, fx.leadA, (p) => p.goBack());
  // A clean plan editor: Back without a prompt, and nothing restored (Forward opens it fresh: D5).
  await gotoProject(page, A, "&tab=plan");
  await page.getByRole("button", { name: "Edit plan" }).click(); await page.locator("#project-plan-editor .plan-task-summary").first().waitFor();
  s.dialogs.length = 0;
  await leave(page); await settle(page, 800);
  check("clean plan editor: page leave without a prompt", s.dialogs.length === 0 && url(page).pathname === "/docs");
}

async function D7(s, w) {
  const { page } = s;
  const slug = await planOnly(w);
  await gotoProject(page, slug);
  check("plan-only project opens on the plan", (await page.getByRole("button", { name: "Edit plan" }).count()) === 1);
  await page.getByRole("button", { name: "Edit plan" }).click();
  await page.locator("#project-plan-editor .plan-task-summary").first().waitFor();
  check("Edit plan pins the view in the URL", url(page).searchParams.get("tab") === "plan" && url(page).searchParams.get("edit") === "plan", page.url());
  const editor = await mark(page.locator("#project-plan-editor"), "d7");
  await editor.locator(".plan-task-summary").first().click();
  await editor.locator(".plan-task-name").first().fill("D7 dirty title");
  s.dialogs.length = 0;
  await writeDoc(`projects/${slug}/project.yaml`, `title: Plan only ${w}\nlead: claude\ngoal: Now with a lead.\n`, `r${(await readDoc(`projects/${slug}/project.yaml`)).rev}`);
  await page.waitForFunction(async (sl) => (await (await fetch(`/v1/projects/${sl}`)).json()).lead_thread, slug, { timeout: 10000 }); await settle(page, 1200);
  check("a lead thread appears: editor stays, draft intact, no prompt", (await editor.count()) === 1 && (await editor.locator(".plan-task-name").first().inputValue()) === "D7 dirty title" && s.dialogs.length === 0);
  await writeDoc(`projects/${slug}/tasks.yaml`, "tasks: []\n", `r${(await readDoc(`projects/${slug}/tasks.yaml`)).rev}`);
  await settle(page, 1500);
  check("its last task removed: editor stays, draft intact, no prompt", (await editor.count()) === 1 && (await editor.locator(".plan-task-name").first().inputValue()) === "D7 dirty title" && s.dialogs.length === 0);
  s.mode = "accept"; await editor.getByRole("button", { name: "Cancel" }).first().click(); await settle(page); s.mode = "dismiss";
  s.dialogs.length = 0;
  await leave(page); await settle(page);
  check("no ghost prompt afterwards", s.dialogs.length === 0 && url(page).pathname === "/docs");
}

async function D8(s) {
  const { page } = s;
  await gotoProject(page, A, "&tab=lead"); await waitLead(page);
  await composer(page).fill("D8 composer draft");
  s.dialogs.length = 0;
  await planTab(page).click(); await settle(page); await leadTab(page).click(); await waitLead(page);
  check("tab: text comes back", (await composer(page).inputValue()) === "D8 composer draft");
  await gotoProject(page, B); await page.goBack(); await waitLead(page);
  check("project: text comes back", (await composer(page).inputValue()) === "D8 composer draft");
  await page.reload(); await waitLead(page);
  check("reload: text comes back, no prompt", (await composer(page).inputValue()) === "D8 composer draft" && s.dialogs.length === 0, s.dialogs);
  await composer(page).fill("");
}

async function D9(s, w) {
  const { page } = s;
  const form = page.locator("#new-project");
  const openForm = async () => { await gotoProject(page, A, "&tab=lead"); await newProject(page); };
  const leavePrompts = async (label) => {
    s.dialogs.length = 0;
    await leave(page); await settle(page);
    check(`${label}: a page leave prompts`, s.dialogs.length === 1 && url(page).pathname === "/projects", s.dialogs);
    s.dialogs.length = 0;
    await closeForm(page); await settle(page);
    check(`${label}: closing the form prompts`, s.dialogs.length === 1 && (await form.count()) === 1);
    s.mode = "accept"; await closeForm(page); await settle(page); s.mode = "dismiss";
  };
  // The short name alone.
  await openForm();
  await keyField(form).fill(`${P}-only-key`);
  await leavePrompts("short name only");
  // A template alone; the default chosen explicitly is not a change.
  const template = form.getByLabel(/^Lead template/);
  await openForm();
  await template.selectOption(P);
  await leavePrompts("template only");
  await openForm();
  await template.selectOption(await template.inputValue());
  s.dialogs.length = 0;
  await closeForm(page); await settle(page);
  check("default template chosen explicitly: closing without a prompt", s.dialogs.length === 0 && (await form.count()) === 0);
  // The whole form survives moves inside the page (Back, Forward): it belongs to the page, not to the URL. It takes the
  // conversation's place, so the Plan tab is not there to move to; a project row asks before it goes.
  await gotoProject(page, B); await openRow(page, A); await page.waitForURL((u) => u.searchParams.get("p") === A);
  await newProject(page);
  await nameField(form).fill("D9 full draft");
  await goalField(form).fill("D9 goal");
  await form.locator(`#new-project-lead option[value="${ME}"]`).waitFor({ state: "attached", timeout: 10000 });
  await leadField(form).selectOption(ME);
  const kept = async (label) => check(`full: survives ${label}`, s.dialogs.length === 0 && (await form.count()) === 1 && (await nameField(form).inputValue()) === "D9 full draft" && (await goalField(form).inputValue()) === "D9 goal" && (await leadField(form).inputValue()) === ME, { dialogs: s.dialogs, url: page.url() });
  s.dialogs.length = 0;
  if (w >= 600) {
    const at = page.url();
    await projectRow(page, B).click(); await settle(page);
    check("full: a project row asks first; cancel keeps the form", s.dialogs.length === 1 && page.url() === at && (await nameField(form).inputValue()) === "D9 full draft", { dialogs: s.dialogs, url: page.url() });
    s.dialogs.length = 0;
  }
  await page.goBack(); await settle(page); await kept("Back");
  await page.goForward(); await settle(page); await kept("Forward");
  await leavePrompts("full");
}

async function D10(s, w) {
  const { page } = s;
  await gotoProject(page, A, "&tab=plan");
  await page.getByRole("button", { name: "Edit plan" }).click();
  const editor = page.locator("#project-plan-editor");
  await editor.locator(".plan-task-summary").first().click();
  const title = `First task (D10 ${w})`;
  await editor.locator(".plan-task-name").first().fill(title);
  // Someone else saves the same plan, a few lines away (the serializer rewrites `after: [one]`, so an edit next to it
  // would not merge cleanly: that case reports stale_base, as before).
  const doc = await readDoc(`projects/${A}/tasks.yaml`);
  const theirs = doc.text.replace("owner: matrix # kept", `owner: matrix # kept, D10 concurrent ${w}`);
  await writeDoc(`projects/${A}/tasks.yaml`, theirs, `r${doc.rev}`);
  const restore = await breakView(page, A);
  check("the view throws into its backstop, not the app's", (await page.locator(".backstop").count()) === 1 && !(await appDown(page)));
  await restore();
  await page.locator(".backstop").getByRole("button", { name: "Retry" }).click();
  await page.locator("#project-plan-editor .plan-task-summary").first().waitFor({ timeout: 10000 });
  await page.locator("#project-plan-editor .plan-task-summary").first().click();
  check("draft restored from the stored source", (await page.locator("#project-plan-editor .plan-task-name").first().inputValue()) === title);
  await page.locator("#project-plan-editor").getByRole("button", { name: "Save plan" }).click(); await settle(page, 1500);
  const saved = (await readDoc(`projects/${A}/tasks.yaml`)).text;
  const notice = await page.locator(".ok[role=status]").innerText().catch(() => "");
  // Absent when the save worked: no wait for it.
  const error = await page.locator("#project-plan-editor .error").innerText({ timeout: 100 }).catch(() => "");
  check("Save merges with the concurrent change, keeping unknown fields and comments", saved.includes(title) && saved.includes(`# kept, D10 concurrent ${w}`) && saved.includes("estimate: 3 # days") && saved.includes("# Matrix plan") && /other recent updates/.test(notice), { notice, error, saved });
}

async function E1(s) {
  const { page } = s;
  const failing = async (label, pattern, trigger, assertKept) => {
    let n = 0;
    await page.route(pattern, (r) => (r.request().method() === "GET" ? (n++, r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ title: "Matrix outage" }) })) : r.fallback()));
    await trigger(); await page.locator(".load-error").waitFor({ timeout: 10000 }).catch(() => {});
    await settle(page, 600);
    const ok = (await page.locator(".load-error").count()) === 1 && !(await appDown(page)) && (await page.locator(".backstop").count()) === 0 && (await assertKept());
    check(`${label} fails: banner beside the data, drafts and nodes kept`, ok && n > 0, { n, banner: await page.locator(".load-error").count(), app: await appDown(page) });
    await page.unroute(pattern);
    await page.locator(".load-error").getByRole("button", { name: "Retry" }).click(); await settle(page, 1200);
    check(`${label}: Retry recovers`, (await page.locator(".load-error").count()) === 0);
  };
  const nudgeThreads = () => post(fx.leadA, `E1 nudge ${Date.now()}`);
  const nudgeConfig = () => applyConfig({ [`policies/${P}-nudge.md`]: `Nudge ${Date.now()}\n` }, "matrix nudge");
  const stillGuarded = async (label) => {
    s.dialogs.length = 0;
    await leave(page); await settle(page);
    check(`${label}: navigation still guarded afterwards`, s.dialogs.length === 1 && url(page).pathname === "/projects");
    check(`${label}: unload still guarded afterwards`, await page.evaluate(() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; }));
  };
  // Lead pass: a dirty message edit.
  await gotoProject(page, A, "&tab=lead"); await waitLead(page);
  const own = (await thread(fx.leadA)).messages.filter((m) => m.body.startsWith("Alpha note")).at(-1).body;
  const { box } = await editMessage(page, own, `${own} (E1)`, "e1");
  const boxNode = await box.evaluateHandle((el) => el);
  const leadKept = async () => page.evaluate((b) => b.isConnected && b.value.endsWith("(E1)"), boxNode);
  await failing("threads.get", `**/v1/threads/${fx.leadA}*`, nudgeThreads, leadKept);
  await failing("projects.get (lead)", `**/v1/projects/${A}`, nudgeThreads, leadKept);
  await failing("projects.list (lead)", "**/v1/projects", nudgeThreads, leadKept);
  await stillGuarded("lead");
  s.mode = "accept"; await box.locator("xpath=ancestor::div[contains(@class,'msg')]").getByRole("button", { name: "Cancel" }).click(); await settle(page); s.mode = "dismiss";
  // Form pass: a dirty New project form (it takes the conversation's place, so it is not open beside the edit).
  const form = await newProject(page);
  await nameField(form).fill("E1 draft");
  const nameNode = await nameField(form).evaluateHandle((el) => el);
  const formKept = async () => page.evaluate((n) => n.isConnected && n.value === "E1 draft", nameNode);
  await failing("leads.templates", "**/v1/lead-templates", nudgeConfig, formKept);
  await failing("lead-options", "**/v1/lead-options*", nudgeConfig, formKept);
  await failing("projects.list (form)", "**/v1/projects", nudgeThreads, formKept);
  await stillGuarded("form");
  s.mode = "accept"; await closeForm(page); await settle(page); s.mode = "dismiss";
  // Plan pass: a dirty plan draft.
  await gotoProject(page, A, "&tab=plan");
  await page.getByRole("button", { name: "Edit plan" }).click();
  await page.locator("#project-plan-editor .plan-task-summary").first().click();
  const plan = page.locator("#project-plan-editor .plan-task-name").first();
  await plan.fill("E1 plan draft");
  const planNode = await plan.evaluateHandle((el) => el);
  const planKept = async () => page.evaluate((n) => n.isConnected && n.value === "E1 plan draft", planNode);
  await failing("access.path", "**/v1/access/path*", nudgeConfig, planKept);
  await failing("projects.get (plan)", `**/v1/projects/${A}`, nudgeThreads, planKept);
  await failing("projects.list (plan)", "**/v1/projects", nudgeThreads, planKept);
  s.dialogs.length = 0;
  await page.goBack(); await settle(page);
  check("plan: Back still guarded afterwards", s.dialogs.length === 1 && url(page).searchParams.get("edit") === "plan");
  s.mode = "accept"; await page.locator("#project-plan-editor").getByRole("button", { name: "Cancel" }).first().click(); await settle(page); s.mode = "dismiss";
}

async function S(s, delay) {
  const { page } = s;
  const tag = delay ? ` (thread GETs held ${delay} ms)` : "";
  if (delay) await page.route("**/v1/threads/*", async (r) => { if (r.request().method() === "GET") await sleep(delay); await r.fallback(); });
  const pos = () => conv(page).evaluate((el) => ({ gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight), n: el.querySelectorAll(".msg").length }));
  const anchor = () => conv(page).evaluate((el) => { const a = el.getBoundingClientRect(); const m = [...el.querySelectorAll(".msg")].find((x) => x.getBoundingClientRect().top >= a.top); return { text: m.textContent.slice(0, 40), y: Math.round(m.getBoundingClientRect().top - a.top) }; });
  const wait = (t) => lastHas(page, t).then(() => settle(page, 400 + (delay ?? 0)));
  await gotoProject(page, A, "&tab=lead"); await waitLead(page); await settle(page, delay ?? 0);
  // A full window: the latest 200 messages, less the feed's digests, which the page does not show.
  const latest = await thread(fx.leadA);
  const full = latest.older ? latest.messages.filter((m) => m.kind !== "digest").length : -1;
  check(`S1 full window opens at the bottom${tag}`, (await pos()).gap <= 4 && (await pos()).n === full, { ...(await pos()), full });
  const live = `S2 live ${Date.now()}`; await post(fx.leadA, live); await wait(live);
  check(`S2 a bottom reader follows a live reply at a full window${tag}`, (await pos()).gap <= 4, await pos());
  const mine = `S3 sent ${Date.now()}`;
  await conv(page).evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
  await composer(page).fill(mine); await page.getByRole("button", { name: "Send" }).click(); await wait(mine);
  check(`S3 your own Send ends at the bottom${tag}`, (await pos()).gap <= 4, await pos());
  await conv(page).evaluate((el) => { el.scrollTop = 300; el.dispatchEvent(new Event("scroll")); }); await settle(page, 200);
  const before = await anchor();
  const up = `S4 while reading ${Date.now()}`; await post(fx.leadA, up); await wait(up);
  const after = await anchor();
  check(`S4 a reader scrolled up stays put${tag}`, after.text === before.text && Math.abs(after.y - before.y) <= 2 && (await pos()).gap > 400, { before, after });
  await openRow(page, B);
  await page.waitForURL((u) => u.searchParams.get("p") === B); await msgs(page).filter({ hasText: "Beta note" }).first().waitFor({ timeout: 15000 }); await settle(page, 600 + (delay ?? 0));
  check(`S1 switching opens at the bottom${tag}`, (await pos()).gap <= 4, await pos());
  if (delay) await page.unroute("**/v1/threads/*");
}

async function T1(s) {
  const { page } = s;
  await page.goto(`${BASE}/t/${fx.plain}`);
  const rows = page.locator(".conversation .msg");
  await rows.first().waitFor(); await settle(page);
  const first = rows.filter({ has: page.getByRole("button", { name: /^Edit your message/ }) }).first();
  const row = await mark(first, "t1");
  await row.getByRole("button", { name: /^Edit your message/ }).click();
  const box = row.getByRole("textbox", { name: "Edit message" });
  const body = await box.inputValue();
  await box.fill(`${body} (T1)`);
  for (let i = 0; i < 3; i++) await post(fx.plain, `T1 reply ${i} ${Date.now()}`);
  await lastHas(page, "T1 reply 2", ".conversation .msg:last-of-type"); await settle(page, 800);
  check("a rolling latest page keeps the edited row pinned with its text", (await row.count()) === 1 && (await box.inputValue()) === `${body} (T1)` && (await page.locator(".msg-pinned-note").count()) === 1);
  const older = page.getByRole("link", { name: "Older messages" }).first();
  s.dialogs.length = 0;
  await older.click(); await settle(page);
  check("?before= paging prompts; cancel keeps the edit", s.dialogs.length === 1 && !url(page).searchParams.has("before") && (await box.inputValue()) === `${body} (T1)`);
  s.mode = "accept"; await older.click(); await page.waitForURL((u) => u.searchParams.has("before")); s.mode = "dismiss";
  await page.goto(`${BASE}/t/${fx.plain}`); await rows.first().waitFor(); await settle(page);
  check("accepting discards the edit", (await page.getByRole("textbox", { name: "Edit message" }).count()) === 0);
}

async function N1(s, w) {
  const { page } = s;
  await gotoProject(page, A, "&tab=lead");
  const slug = `${P}-n1-${w}`;
  const form = await newProject(page);
  await nameField(form).fill(`N1 ${slug}`);
  await keyField(form).fill(slug);
  await goalField(form).fill("Check notices.");
  // An agent not below the member is not offered; the form says why, by role.
  await form.locator(`#new-project-lead option[value="${ME}"]`).waitFor({ state: "attached", timeout: 10000 });
  const offered = await leadField(form).locator("option").evaluateAll((os) => os.map((o) => o.value));
  const why = await form.locator(".lead-left-out").textContent().catch(() => "");
  check("an agent not below the member is not offered, and the form says why in the server's words", !offered.includes("claude") && /@claude: @claude is not below you in People/.test(why), { offered, why });
  // A person lead has no org-chart condition: the member leads it themselves.
  await leadField(form).selectOption(ME);
  await form.getByRole("button", { name: "Start" }).click();
  await page.waitForURL((u) => u.searchParams.get("p") === slug, { timeout: 10000 });
  created.projects.push(slug);
  const notice = page.locator(".ok[role=status]");
  await settle(page);
  check("a new project arrives with its notice", /Project started/.test(await notice.innerText().catch(() => "")));
  // A dirty edit of our own message in its lead thread holds the next navigation.
  const r = await page.request.post(`${BASE}/v1/projects/${slug}/lead`, { headers: { origin: BASE }, data: { body: "N1 own message" } });
  await msgs(page).filter({ hasText: "N1 own message" }).waitFor({ timeout: 10000 });
  await editMessage(page, "N1 own message", "N1 unsaved", "n1");
  s.dialogs.length = 0;
  await leave(page); await settle(page);
  check("a cancelled navigation keeps the notice", r.ok() && s.dialogs.length === 1 && /Project started/.test(await notice.innerText().catch(() => "")));
  s.mode = "accept";
  await openRow(page, A);
  await page.waitForURL((u) => u.searchParams.get("p") === A); await settle(page); s.mode = "dismiss";
  check("an accepted one clears it", (await notice.count()) === 0);
}

async function R1(ctx) {
  const unload = async (label, prepare) => {
    const s = await open(ctx);
    await prepare(s.page);
    // The page adds its beforeunload listener on the edit; on a busy machine a close sent at once can reach Chromium
    // before it knows of the listener, and the tab closes without asking. One round trip to the page lets it know.
    await s.page.evaluate(() => {});
    await s.page.close({ runBeforeUnload: true });
    await sleep(800);
    check(`${label}: closing the tab asks first`, s.dialogs.includes("beforeunload"), s.dialogs);
    if (!s.page.isClosed()) await s.page.close();
  };
  await unload("dirty message edit", async (page) => { await gotoProject(page, A, "&tab=lead"); await waitLead(page); const own = (await thread(fx.leadA)).messages.filter((m) => m.body.startsWith("Alpha note")).at(-1).body; await editMessage(page, own, `${own} (R1)`, "r1"); });
  await unload("dirty plan draft", async (page) => { await gotoProject(page, A, "&tab=plan"); await page.getByRole("button", { name: "Edit plan" }).click(); await page.locator("#project-plan-editor .plan-task-summary").first().click(); await page.locator("#project-plan-editor .plan-task-name").first().fill("R1 plan"); });
  await unload("dirty New project form", async (page) => { await gotoProject(page, A, "&tab=lead"); await keyField(await newProject(page)).fill(`${P}-r1`); });
}

async function C1(browser, w) {
  for (const [who, expectBlocked] of [[OTHER, true], [ME, false]]) {
    const { ctx } = await signIn(browser, who, w);
    const s = await open(ctx);
    await s.page.goto(`${BASE}/projects`);
    const form = await newProject(s.page);
    await goalField(form).fill("C1 goal."); // Start also waits for a prompt: only the access may disable it here
    await keyField(form).fill(LOCKED); await settle(s.page, 1200);
    const told = (await form.getByText("You can’t create a project named").count()) === 1;
    const disabled = await form.getByRole("button", { name: "Start" }).isDisabled();
    if (expectBlocked) check("a member without edit access is told before Start; Start disabled", told && disabled, { told, disabled });
    else check("a member with edit access is not (control)", !told && !disabled, { told, disabled });
    await keyField(form).fill(`${P}-open-${w}`); await settle(s.page, 1200);
    if (expectBlocked) check("another short name clears it", (await form.getByText("You can’t create a project named").count()) === 0 && !(await form.getByRole("button", { name: "Start" }).isDisabled()));
    await ctx.close();
  }
}

/** The create-access lookup fails (500, then the network): unknown, never "allowed"; Retry on the same name recovers. */
async function C2(browser, w) {
  const { ctx } = await signIn(browser, OTHER, w);
  const s = await open(ctx);
  const { page } = s;
  try {
    let mode = "500", n = 0;
    await page.route("**/v1/access/path*", (r) => {
      if (r.request().method() !== "GET" || !r.request().url().includes("project.yaml")) return r.fallback();
      n++;
      if (mode === "500") return r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ title: "Matrix outage" }) });
      if (mode === "network") return r.abort("failed");
      return r.fallback();
    });
    await page.goto(`${BASE}/projects`);
    const form = await newProject(page);
    await goalField(form).fill("C2 goal."); // Start also waits for a prompt: only the lookup may disable it here
    const name = keyField(form);
    const state = async () => ({
      banner: await page.locator(".load-error").count(),
      retry: await page.locator(".load-error").getByRole("button", { name: "Retry" }).count(),
      denied: await form.getByText("You can’t create a project named").count(),
      startDisabled: await form.getByRole("button", { name: "Start" }).isDisabled(),
    });
    const retry = async () => { await page.locator(".load-error").getByRole("button", { name: "Retry" }).click(); await settle(page, 1200); };
    // No answer known yet: a failure is unknown, not "allowed".
    await name.fill(LOCKED); await settle(page, 1200);
    let st = await state();
    check("lookup 500: banner with Retry, no denial claimed, Start not enabled", st.banner === 1 && st.retry === 1 && st.denied === 0 && st.startDisabled && n > 0, st);
    mode = "network"; await retry();
    st = await state();
    check("lookup network failure on Retry: still unknown, Start not enabled", st.banner === 1 && st.retry === 1 && st.denied === 0 && st.startDisabled, st);
    mode = "ok"; await retry();
    st = await state();
    check("Retry on the same short name recovers: denied, Start disabled, banner gone", st.banner === 0 && st.denied === 1 && st.startDisabled, st);
    // A denial known for this name stays through a failed lookup for it.
    mode = "500";
    await name.fill(`${LOCKED}x`); await settle(page, 1200);
    st = await state();
    check("another name failing: banner, no denial for it, Start not enabled", st.banner === 1 && st.denied === 0 && st.startDisabled, st);
    await name.fill(LOCKED); await settle(page, 1200);
    st = await state();
    check("back to the denied name, lookup 500: denial kept, banner, Start disabled", st.banner === 1 && st.denied === 1 && st.startDisabled, st);
    mode = "network"; await retry();
    st = await state();
    check("network failure on Retry: denial kept, Start disabled", st.banner === 1 && st.denied === 1 && st.startDisabled, st);
    mode = "ok"; await retry();
    st = await state();
    check("healthy Retry: denied (edit=false), Start disabled, banner gone", st.banner === 0 && st.denied === 1 && st.startDisabled, st);
    check("no page errors", s.errors.length === 0, s.errors);
    check("the app never fell over", !(await appDown(page)));
  } catch (e) {
    check("ran to the end", false, String(e).split("\n")[0]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${w}-C2.png`, fullPage: true }).catch(() => {});
  } finally {
    await ctx.close();
  }
}

/** Thread A to thread B through A's rendered link while B's GET fails: never A's content under B's actions. */
async function X1(s) {
  const { page } = s;
  const rows = page.locator(".conversation .msg");
  await page.goto(`${BASE}/t/${fx.xa}`);
  await rows.first().waitFor(); await settle(page);
  const pattern = `**/v1/threads/${fx.xb}*`; // a refetch adds ?since=
  let n = 0;
  const fail = (r) => (r.request().method() === "GET" ? (n++, r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ title: "Matrix outage" }) })) : r.fallback());
  await page.route(pattern, fail);
  const counts = async () => [(await thread(fx.xa)).messages.length, (await thread(fx.xb)).messages.length];
  const before = await counts();
  await rows.locator(`a[href="/t/${fx.xb}"]`).first().click();
  await page.waitForURL((u) => u.pathname === `/t/${fx.xb}`); await settle(page, 1000);
  const shown = {
    aHeading: await page.getByRole("heading", { name: `Matrix X1 source ${P}` }).count(),
    aMessages: await rows.filter({ hasText: "X1 source root" }).count(),
    reply: await page.locator("#thread-reply").count(),
    edit: await page.getByRole("button", { name: /^Edit your message/ }).count(),
    threadActions: await page.locator(".thread-head .actions").count(),
    retry: await page.getByRole("button", { name: "Retry" }).count(),
  };
  check("B fails after A: A's heading and messages are not shown as B", n > 0 && shown.aHeading === 0 && shown.aMessages === 0, shown);
  check("no Reply, message Edit or thread action aimed at B", shown.reply === 0 && shown.edit === 0 && shown.threadActions === 0, shown);
  check("B's failure offers Retry", shown.retry === 1, shown);
  await page.unroute(pattern, fail);
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByRole("heading", { name: `Matrix X1 target ${P}` }).waitFor({ timeout: 10000 }).catch(() => {});
  await settle(page);
  check("a healthy Retry loads B", (await page.getByRole("heading", { name: `Matrix X1 target ${P}` }).count()) === 1 && (await rows.filter({ hasText: "X1 target root" }).count()) === 1 && (await page.locator("#thread-reply").count()) === 1);
  const after = await counts();
  check("nothing was written to either thread", after[0] === before[0] && after[1] === before[1], { before, after });
  // A failed refresh of the same thread keeps it, beside the banner.
  await page.route(pattern, fail);
  await post(fx.xb, `X1 nudge ${Date.now()}`);
  await page.locator(".load-error").waitFor({ timeout: 10000 }).catch(() => {});
  check("a failed refresh of B keeps B beside the banner", (await page.locator(".load-error").count()) === 1 && (await page.getByRole("heading", { name: `Matrix X1 target ${P}` }).count()) === 1 && (await page.locator("#thread-reply").count()) === 1);
  await page.unroute(pattern, fail);
  await page.locator(".load-error").getByRole("button", { name: "Retry" }).click(); await settle(page, 1200);
  check("Retry clears the banner", (await page.locator(".load-error").count()) === 0);
}

/**
 * L1: the project page follows the lead thread's channel. A member who may read the leads channel but not
 * post there sees the conversation with no composer and no Edit; one who may not read it is told so, and sees no
 * conversation.
 */
async function L1(browser, w) {
  if (!fx.leadsOwned) return check("skipped: the leads channel is not the matrix's own", true);
  const path = `channels/${fx.leads}/channel.yaml`;
  const yaml = await configFile(path);
  const grants = (read) => `${yaml.trimEnd()}\naccess:\n  grants:\n    read: [${read}]\n    post: [member:${ME}, member:${OTHER}, kind:agent]\n`;
  try {
    await applyConfig({ [path]: grants("role:member") }, `project-page matrix ${P}: L1 read only`);
    let { ctx } = await signIn(browser, NOPOST, w);
    let s = await open(ctx);
    await gotoProject(s.page, A, "&tab=lead");
    await s.page.locator(".project-messages").waitFor({ timeout: 15000 });
    check("read without post: the conversation is shown", (await msgs(s.page).count()) > 0);
    check("read without post: no composer", (await composer(s.page).count()) === 0);
    check("read without post: no Edit on anyone's message", (await s.page.locator(".project-messages").getByRole("button", { name: /^Edit your message/ }).count()) === 0);
    await ctx.close();
    await applyConfig({ [path]: grants(`member:${ME}, member:${OTHER}, kind:agent`) }, `project-page matrix ${P}: L1 no read`);
    ({ ctx } = await signIn(browser, NOPOST, w));
    s = await open(ctx);
    await gotoProject(s.page, A, "&tab=lead");
    await s.page.getByText("The lead thread is in a channel you cannot read.").waitFor({ timeout: 15000 });
    check("no read: told why, and no conversation", (await s.page.locator(".project-messages").count()) === 0 && (await composer(s.page).count()) === 0);
    await ctx.close();
  } finally {
    await applyConfig({ [path]: yaml }, `project-page matrix ${P}: L1 restore`);
  }
}

/**
 * P1: MGR, a member who is not an admin, creates a project with the agent they manage as its lead in a
 * department lead channel, entirely in the UI. The pickers offer only what the server accepts and say why for the rest.
 */
async function P1(browser, w) {
  const { ctx, as } = await signIn(browser, MGR, w);
  const s = await open(ctx);
  const { page } = s;
  try {
    const slug = `${P}-p1-${w}`;
    await page.goto(`${BASE}/projects`);
    const form = await newProject(page);
    await nameField(form).fill(`P1 ${slug}`);
    await keyField(form).fill(slug);
    await goalField(form).fill("Prove a member can start a project led by their own agent.");
    const channel = form.getByLabel("Lead channel");
    await channel.locator(`option[value="${DEPT}"]`).waitFor({ state: "attached", timeout: 10000 });
    const channels = await channel.locator("option").evaluateAll((os) => os.map((o) => o.value));
    check("the channel picker lists the department channels they may post in, not the closed one", channels.includes(DEPT) && channels.includes(DEPT2) && !channels.includes(DEPTX), channels);
    // The installation's leads channel is offered (the empty choice) exactly where they may make a lead there.
    const { leads } = await as("GET", "/v1/lead-options");
    const first = await channel.locator("option").first().innerText();
    check("the installation's leads channel is offered only where they may post in it", /the installation's leads channel/.test(first) === !!leads?.allowed, { leads, first });
    await channel.selectOption(DEPT);
    const lead = leadField(form);
    await form.locator(`#new-project-lead option[value="${AG}"]`).waitFor({ state: "attached", timeout: 10000 });
    const offered = await lead.locator("option").evaluateAll((os) => os.map((o) => o.value));
    check("the lead picker offers the agent they manage, not one they don't", offered.includes(AG) && !offered.includes("claude"), offered);
    const why = await form.locator(".lead-left-out").textContent().catch(() => "");
    check("those left out are listed with why, by role, naming no file", /@claude/.test(why) && /not below you in People/.test(why) && !/\.ya?ml|policies\//.test(why), why);
    const owners = await form.getByLabel("Owner").locator("option").evaluateAll((os) => os.map((o) => o.value));
    check("the owner picker offers themselves (no one is above them)", owners.length === 1 && owners[0] === MGR, owners);
    await lead.selectOption(AG);
    await form.getByRole("button", { name: "Start" }).click();
    await page.waitForURL((u) => u.searchParams.get("p") === slug, { timeout: 15000 });
    created.projects.push(slug);
    fx[`p1-${w}`] = slug;
    const p = await api("GET", `/v1/projects/${slug}`);
    check("created with the agent as lead, owned by them, its lead thread in the department channel", p.lead === AG && p.lead_channel?.path === DEPT && p.lead_channel?.missing === false && !!p.lead_thread, { lead: p.lead, ch: p.lead_channel, thread: p.lead_thread });
    await page.locator(".project-heading").waitFor();
    const text = await page.locator(".page").innerText();
    check("the Projects page names no file", !/project\.yaml|installation\.yaml|policies\/|lead_channel:|feed_every:/.test(text));
    check("no page errors", s.errors.length === 0, s.errors);
  } catch (e) {
    check("ran to the end", false, String(e).split("\n")[0]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${w}-P1.png`, fullPage: true }).catch(() => {});
  } finally {
    await ctx.close();
  }
}

/**
 * P2: MGR edits that project in the UI: the lead channel moves to DEPT2 (the thread moves); a file changed
 * under the form is a refusal the form shows, with the latest version a click away; removing the lead leaves a missing
 * piece shown as an action that opens the form at the lead.
 */
async function P2(browser, w) {
  const slug = fx[`p1-${w}`];
  if (!slug) return check("skipped: P1 made no project", false);
  const { ctx } = await signIn(browser, MGR, w);
  const s = await open(ctx);
  const { page } = s;
  try {
    const form = page.locator("#project-edit");
    const openForm = async () => {
      await page.goto(`${BASE}/projects?p=${slug}`);
      await menuItem(page, "Edit").click();
      await form.getByLabel("Project name (required)").waitFor({ timeout: 10000 });
    };
    await openForm();
    check("Edit project is a form on the Projects page, not the file", url(page).pathname === "/projects" && url(page).searchParams.get("edit") === "project");
    await form.locator(`#project-edit-lead_channel option[value="${DEPT2}"]`).waitFor({ state: "attached", timeout: 10000 });
    await form.getByLabel("Lead channel").selectOption(DEPT2);
    await form.locator(`#project-edit-lead option[value="${AG}"]`).waitFor({ state: "attached", timeout: 10000 });
    await form.getByRole("button", { name: "Save" }).click();
    await form.waitFor({ state: "detached", timeout: 15000 });
    let p = await api("GET", `/v1/projects/${slug}`);
    check("changing the lead channel saves and moves the lead thread", p.lead === AG && p.lead_channel?.path === DEPT2 && p.lead_channel?.missing === false, p.lead_channel);
    check("saved: the notice, the URL without the form", /Project saved/.test(await page.locator(".ok[role=status]").innerText().catch(() => "")) && !url(page).searchParams.get("edit"));
    // A change under the open form: Save is refused and shown; the latest version loads on request.
    await openForm();
    await form.getByLabel("Project name (required)").fill(`P2 title ${w}`);
    const file = await readDoc(`projects/${slug}/project.yaml`);
    await writeDoc(`projects/${slug}/project.yaml`, file.text.replace(/^goal:.*$/m, "goal: Changed under the form."), `r${file.rev}`);
    await form.getByRole("button", { name: "Save" }).click();
    await form.getByRole("alert").filter({ hasText: "Someone changed this project" }).waitFor({ timeout: 10000 });
    check("a stale save is refused and shown, by role, naming no file", !/\.ya?ml/.test(await form.getByRole("alert").first().innerText()));
    s.mode = "accept";
    await form.getByRole("button", { name: "Load the latest version" }).click(); await settle(page, 1200);
    s.mode = "dismiss";
    check("the latest version loads into the form", (await form.getByLabel("Goal (required)").inputValue()).startsWith("Changed under the form.") && (await form.getByLabel("Project name (required)").inputValue()) !== `P2 title ${w}`);
    // Removing the lead.
    await form.locator("#project-edit-lead").selectOption("");
    await form.getByRole("button", { name: "Save" }).click();
    await form.waitFor({ state: "detached", timeout: 15000 });
    p = await api("GET", `/v1/projects/${slug}`);
    check("removing the lead saves", p.lead === null);
    const fix = (await facts(page)).getByRole("button", { name: "Choose a lead", exact: true });
    await fix.waitFor({ timeout: 10000 });
    check("no lead (its lead thread stays): shown as an action", (await page.locator(".project-facts").innerText()).startsWith("No lead") && (await fix.count()) === 1);
    const focusedLead = () => page.waitForFunction(() => document.activeElement?.id === "project-edit-lead", null, { timeout: 10000 }).then(() => true, () => false);
    await fix.click();
    await form.getByLabel("Project name (required)").waitFor({ timeout: 10000 });
    check("the action opens the form at the lead", url(page).searchParams.get("field") === "lead" && (await focusedLead()));
    await form.getByRole("button", { name: "Cancel" }).click();
    // The lead picker waits for lead-options: the focus waits with it, however late it answers.
    const slow = "**/v1/lead-options**";
    await page.route(slow, async (route) => { await sleep(2500); await route.fallback().catch(() => {}); });
    try {
      await facts(page); await fix.click();
      await form.getByLabel("Project name (required)").waitFor({ timeout: 10000 });
      check("lead-options answering late: the form still opens at the lead", await focusedLead());
      await form.getByRole("button", { name: "Cancel" }).click();
    } finally {
      await page.unroute(slow).catch(() => {});
    }
    check("no page errors", s.errors.length === 0, s.errors);
  } catch (e) {
    check("ran to the end", false, String(e).split("\n")[0]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${w}-P2.png`, fullPage: true }).catch(() => {});
  } finally {
    await ctx.close();
  }
}

/**
 * P4: a member who may edit a project but may not post in the installation's leads channel saves a goal-only
 * edit of a project that follows that channel, with a lead and with none: the channel is not required (nothing assigns
 * a lead there) and shows the current default, and the save is sent and kept.
 */
async function P4(browser, w) {
  if (!fx.leadsOwned) return check("skipped: the leads channel is not the matrix's own", true);
  const path = `channels/${fx.leads}/channel.yaml`;
  const yaml = await configFile(path);
  const led = `${P}-p4l-${w}`, none = `${P}-p4n-${w}`;
  for (const slug of [led, none]) {
    await api("POST", "/v1/projects", { slug, title: `P4 ${slug}`, goal: "Before.", lead: "claude", owner: ME });
    created.projects.push(slug);
  }
  await api("PATCH", `/v1/projects/${none}`, { lead: null });
  await applyConfig({ [path]: `${yaml.trimEnd()}\naccess:\n  grants:\n    read: [role:member]\n    post: [member:${ME}, member:${OTHER}, kind:agent]\n` }, `project-page matrix ${P}: P4 no post`);
  const { ctx } = await signIn(browser, NOPOST, w);
  const s = await open(ctx);
  const { page } = s;
  try {
    for (const [label, slug] of [["with a lead", led], ["with no lead", none]]) {
      let patches = 0;
      const count = (r) => { if (r.method() === "PATCH" && r.url().includes(`/v1/projects/${slug}`)) patches++; };
      page.on("request", count);
      const form = page.locator("#project-edit");
      await page.goto(`${BASE}/projects?p=${slug}`);
      await menuItem(page, "Edit").click();
      await form.getByLabel("Goal (required)").waitFor({ timeout: 10000 });
      const channel = form.locator("#project-edit-lead_channel");
      await page.waitForFunction(() => document.querySelector("#project-edit-lead_channel")?.disabled === false, null, { timeout: 10000 });
      const first = await channel.locator("option").first().innerText();
      check(`${label}: the channel shows the current default, not a choice to make`, first.includes(`#${fx.leads}`) && /current/.test(first) && !(await channel.evaluate((el) => el.required)), first);
      await form.getByLabel("Goal (required)").fill(`P4 goal ${label} ${w}`);
      await form.getByRole("button", { name: "Save" }).click();
      await form.waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
      page.off("request", count);
      const p = await api("GET", `/v1/projects/${slug}`);
      check(`${label}: a goal-only edit is sent and kept`, patches === 1 && p.goal === `P4 goal ${label} ${w}\n` && p.lead === (slug === led ? "claude" : null), { patches, goal: p.goal, lead: p.lead });
    }
    check("no page errors", s.errors.length === 0, s.errors);
  } catch (e) {
    check("ran to the end", false, String(e).split("\n")[0]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${w}-P4.png`, fullPage: true }).catch(() => {});
  } finally {
    await ctx.close();
    await applyConfig({ [path]: yaml }, `project-page matrix ${P}: P4 restore`);
  }
}

/** P3: a missing piece's button is shown only to those who may edit the project; others read who can. */
async function P3(browser, w) {
  for (const [who, edits] of [[OTHER, false], [ME, true]]) {
    const { ctx } = await signIn(browser, who, w);
    const s = await open(ctx);
    try {
      await s.page.goto(`${BASE}/projects?p=${LOCKED}`);
      await s.page.getByText("This project has no lead to talk to.").waitFor({ timeout: 10000 });
      await facts(s.page);
      const shown = {
        fix: await s.page.getByRole("button", { name: "Choose a lead" }).count(),
        edit: await menuItem(s.page, "Edit").count(),
        who: await s.page.getByText("Members with edit access to this project can fix this").count(),
      };
      if (edits) check("an editor gets the action and Edit project", shown.fix === 1 && shown.edit === 1 && shown.who === 0, shown);
      else check("a member who may not edit gets no button, and reads who can", shown.fix === 0 && shown.edit === 0 && shown.who === 1, shown);
    } catch (e) {
      check("ran to the end", false, String(e).split("\n")[0]);
    } finally {
      await ctx.close();
    }
  }
}

/**
 * P5: a member who is not an admin clears an explicit lead template back to the default in the form; and
 * repairs a lead-less project whose explicit template a merged draft removed while no template is installed at all:
 * the missing piece opens the form, the empty choice (the built-in default) clears it, and the save is kept.
 */
async function P5(browser, w) {
  const clear = `${P}-p5c-${w}`, repair = `${P}-p5r-${w}`, gone = `${P}-t5-${w}`;
  await api("POST", "/v1/projects", { slug: clear, title: `P5 ${clear}`, goal: "Clear my template.", lead: "claude", owner: ME, template: P });
  created.projects.push(clear);
  await applyConfig({ [`policies/leads/${gone}.md`]: `---\ntitle: Gone ${gone}\ndescription: Removed below.\n---\nYou lead.\n` }, `project-page matrix ${P}: P5 template`);
  await writeDoc(`projects/${repair}/project.yaml`, `title: P5 ${repair}\ngoal: Repair my template.\nlead_template: ${gone}\n`);
  created.projects.push(repair);
  const { ctx } = await signIn(browser, MGR, w);
  const s = await open(ctx);
  const { page } = s;
  const form = page.locator("#project-edit");
  const select = form.locator("#project-edit-lead_template");
  const enabled = () => page.waitForFunction(() => document.querySelector("#project-edit-lead_template")?.disabled === false, null, { timeout: 10000 });
  const fileOf = async (slug) => (await readDoc(`projects/${slug}/project.yaml`)).text;
  const def = await configFile("policies/leads/default.md");
  try {
    await page.goto(`${BASE}/projects?p=${clear}`);
    await menuItem(page, "Edit").click();
    await enabled();
    const first = await select.locator("option").first();
    check("an explicit template: the default is still offered", (await first.getAttribute("value")) === "" && /\(the default\)/.test(await first.innerText()) && (await select.inputValue()) === P, await first.innerText());
    await select.selectOption("");
    await form.getByRole("button", { name: "Save" }).click();
    await form.waitFor({ state: "detached", timeout: 15000 });
    check("a member who is not an admin clears the template: the key leaves project.yaml", !/^lead_template:/m.test(await fileOf(clear)), await fileOf(clear));
    // No template installed: the run's own, the one the project names and the default are all removed.
    await applyConfig({ [`policies/leads/${gone}.md`]: null, [`policies/leads/${P}.md`]: null, "policies/leads/default.md": null }, `project-page matrix ${P}: P5 no templates`);
    await page.goto(`${BASE}/projects?p=${repair}`);
    const fix = (await facts(page)).getByRole("button", { name: "Choose a template" });
    await fix.waitFor({ timeout: 10000 });
    await fix.click();
    await form.getByLabel("Goal (required)").waitFor({ timeout: 10000 });
    await enabled();
    const labels = await select.locator("option").evaluateAll((os) => os.map((o) => [o.value, o.textContent]));
    check("the missing template opens the form at the template, the built-in default offered", url(page).searchParams.get("field") === "lead_template" && labels.some(([v, t]) => v === "" && /\(the default\)/.test(t)) && labels.some(([v, t]) => v === gone && /missing/.test(t)), labels);
    await select.selectOption("");
    await form.getByLabel("Goal (required)").fill(`P5 repaired ${w}`);
    const saved = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().includes(`/v1/projects/${repair}`), { timeout: 15000 });
    await form.getByRole("button", { name: "Save" }).click();
    const status = (await saved).status();
    await form.waitFor({ state: "detached", timeout: 15000 });
    const text = await fileOf(repair);
    check("the repair saves (200) and project.yaml has no lead_template", status === 200 && !/^lead_template:/m.test(text) && text.includes(`P5 repaired ${w}`), { status, text });
    check("no page errors", s.errors.length === 0, s.errors);
  } catch (e) {
    check("ran to the end", false, String(e).split("\n")[0]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${w}-P5.png`, fullPage: true }).catch(() => {});
  } finally {
    await ctx.close();
    await applyConfig({ "policies/leads/default.md": def, [`policies/leads/${P}.md`]: `---\ntitle: Matrix lead ${P}\ndescription: A second template for the matrix.\n---\nYou lead this project, carefully.\n` }, `project-page matrix ${P}: P5 restore`);
  }
}

/**
 * P6: an agent lead is given project.yaml only while its last writer may post in the lead's channel (I4),
 * so Edit project warns a member who may edit the project but not post there, and not one who may.
 */
async function P6(browser, w) {
  const slug = `${P}-p6-${w}`;
  const mgr = await signIn(browser, MGR, w);
  await mgr.as("POST", "/v1/projects", { slug, title: `P6 ${slug}`, goal: "Reach the lead.", lead: AG, lead_channel: DEPT });
  created.projects.push(slug);
  await mgr.ctx.close();
  for (const [who, warned] of [[ME, true], [MGR, false]]) {
    const { ctx } = await signIn(browser, who, w);
    const s = await open(ctx);
    const { page } = s;
    try {
      await page.goto(`${BASE}/projects?p=${slug}`);
      await menuItem(page, "Edit").click();
      await page.waitForFunction(() => document.querySelector("#project-edit-lead")?.disabled === false, null, { timeout: 10000 });
      const note = page.locator("#project-edit .project-warn");
      const text = (await note.count()) ? await note.innerText() : "";
      if (warned) check("a member who may not post in the lead channel is told the save will not reach the lead", text.includes("will not reach the lead") && text.includes(`#${DEPT}`), text);
      else check("a member who may post there is not warned", text === "", text);
      check("no page errors", s.errors.length === 0, s.errors);
    } catch (e) {
      check("ran to the end", false, String(e).split("\n")[0]);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${w}-P6.png`, fullPage: true }).catch(() => {});
    } finally {
      await ctx.close();
    }
  }
}

/**
 * P7: a parent project lists the projects below it, each a link to its page; a child keeps "Part of" its
 * parent as its first fact (D4, D6 click it), and lists none below.
 */
async function P7(s) {
  const { page } = s;
  await gotoProject(page, A);
  const below = (await facts(page)).locator(".project-children");
  check("A lists B below it", (await below.count()) === 1 && (await below.innerText()).includes(`Below: ${B}`), (await below.count()) ? await below.innerText() : "");
  await below.getByRole("link", { name: B }).click();
  await page.waitForURL((u) => u.searchParams.get("p") === B, { timeout: 10000 });
  await page.locator(".project-heading").waitFor({ timeout: 10000 });
  check("the link opens B", (await page.locator(".project-heading").innerText()) === `Matrix ${B}`);
  check("B lists nothing below and its first fact link is its parent", (await page.locator(".project-facts .project-children").count()) === 0 && (await page.locator(".project-facts a").first().innerText()) === A);
}

/**
 * An instance whose kind offers 13 departments (ADR 0025): the Departments panel scrolls and leaves the message box in
 * reach at every size; a failed read of the follows, at first or after a follow, is an error in that panel alone.
 */
async function F1(s, w) {
  const { page } = s;
  if (!fx.instance) {
    const depts = Array.from({ length: 13 }, (_, i) => `${P}-dep${String(i + 1).padStart(2, "0")}`);
    for (const d of depts) await writeDoc(`projects/${d}/project.yaml`, `title: Department ${d}\ngoal: A department.\n`);
    const kind = `${P}-kind`;
    await writeDoc(`projects/${kind}/project.yaml`, `title: Kind ${P}\ngoal: Assist one person.\nlead: claude\ndepartments: [${depts.join(", ")}]\n`);
    await api("PATCH", `/v1/projects/${kind}`, { kind: true });
    fx.instance = (await api("POST", "/v1/projects", { kind, slug: `${P}-inst`, goal: "Assist the matrix." })).slug;
    fx.departments = depts;
    // The instance before its kind: a kind with instances keeps its file.
    created.projects.push(fx.instance, kind, ...depts);
    await api("POST", `/v1/projects/${fx.instance}/transfer`, { to: ME });
  }
  const panel = page.locator("#project-follows");
  const last = fx.departments.at(-1);
  const line = (d) => panel.locator(".row").filter({ has: page.getByRole("link", { name: d, exact: true }) });
  const size = page.viewportSize();
  for (const [width, height] of w < 600 ? [[390, 844]] : [[1440, 900], [1280, 720], [1180, 820]]) {
    await page.setViewportSize({ width, height });
    await gotoProject(page, fx.instance); await waitLead(page);
    await panel.waitFor({ timeout: 10000 });
    const at = `${width}x${height}`;
    // Seen by the reader: on top at its own centre, and inside the chat and the screen.
    const box = await composer(page).evaluate((el) => {
      const r = el.getBoundingClientRect(), c = el.closest(".chat").getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return { bottom: Math.round(r.bottom), chat: Math.round(c.bottom), onTop: el === top || el.contains(top), inside: r.bottom <= Math.min(c.bottom, innerHeight) + 1 };
    });
    check(`${at}: the message box is in reach`, box.onTop && box.inside, box);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/F1-${at}.png` });
    check(`${at}: every department is listed`, (await panel.locator(".row").count()) === 13);
    const button = line(last).getByRole("button");
    await button.scrollIntoViewIfNeeded();
    const reached = await button.evaluate((el) => { const r = el.getBoundingClientRect(); return el === document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); });
    check(`${at}: the last department's button is reached by scrolling the panel`, reached);
    await composer(page).fill(`At ${at}`);
    check(`${at}: the message box takes text`, (await composer(page).inputValue()) === `At ${at}`);
    await composer(page).fill("");
  }
  await page.setViewportSize(size);
  const follows = (u) => u.pathname === `/v1/projects/${fx.instance}/follows`;
  const fail = (r) => r.fulfill({ status: 500, contentType: "application/problem+json", body: JSON.stringify({ code: "internal", title: "internal", status: 500, detail: "no" }) });
  const alone = async () => (await panel.getByRole("alert").count()) === 1 && (await composer(page).isVisible()) && (await msgs(page).count()) > 0 && (await page.getByText("This part of the page couldn’t be shown").count()) === 0;
  // The read after a follow fails: the panel keeps what it had, beside the error.
  await gotoProject(page, fx.instance); await panel.waitFor({ timeout: 10000 });
  await page.route(follows, fail);
  await line(last).getByRole("button", { name: "Follow", exact: true }).click();
  await panel.getByRole("alert").waitFor({ timeout: 10000 });
  check("a failed read after a follow is the panel's alone, which keeps its list", (await alone()) && (await panel.locator(".row").count()) === 13);
  await page.unroute(follows, fail);
  await panel.getByRole("button", { name: "Retry" }).click();
  await line(last).getByRole("button", { name: "Unfollow", exact: true }).waitFor({ timeout: 10000 });
  check("Retry reads it: followed, no error", (await panel.getByRole("alert").count()) === 0);
  await line(last).getByRole("button", { name: "Unfollow", exact: true }).click();
  await line(last).getByRole("button", { name: "Follow", exact: true }).waitFor({ timeout: 10000 });
  // The first read fails.
  await page.route(follows, fail);
  await gotoProject(page, fx.instance);
  await panel.getByRole("alert").waitFor({ timeout: 10000 });
  check("a failed first read is the panel's alone", await alone());
  await page.unroute(follows, fail);
}

/**
 * Update instances (ADR 0009, I-5), as an installation admin: a preview changes nothing, another choice drops it, a
 * preview the kind has moved past is refused and dropped, and a fresh one applies.
 */
async function K1(browser, w) {
  const kind = `${P}-ka${w}`, inst = `${P}-ka${w}-one`, path = `projects/${kind}/project.yaml`;
  const kindFile = async (every) => writeDoc(path, `title: Apply ${w}\ngoal: Assist one person.\nlead: claude\ninstances: { feed_every: ${every} }\n`, every === "1h" ? null : `r${(await readDoc(path)).rev}`);
  const has = async (every) => (await readDoc(`projects/${inst}/project.yaml`)).text.includes(`feed_every: ${every}\n`);
  await kindFile("1h");
  await api("PATCH", `/v1/projects/${kind}`, { kind: true });
  await api("POST", "/v1/projects", { kind, slug: inst, goal: "Assist the matrix." });
  created.projects.push(inst, kind);
  await kindFile("2h");
  const { ctx } = await signIn(browser, (await api("GET", "/v1/me")).member.handle, w);
  const s = await open(ctx);
  const { page } = s;
  try {
    await gotoProject(page, kind);
    await menuItem(page, "Update instances").click();
    const panel = page.locator("#project-kind-apply"), rows = panel.locator(".kind-apply-rows");
    const update = panel.getByRole("button", { name: "Update 1 instance", exact: true });
    const preview = async () => { await panel.getByRole("button", { name: "Preview", exact: true }).click(); await rows.waitFor({ timeout: 10000 }); };
    check("nothing to preview before a choice", await panel.getByRole("button", { name: "Preview", exact: true }).isDisabled());
    await panel.getByLabel("Feed interval").check();
    await preview();
    check("the preview shows the change and makes none", /Feed interval: 1h\s*→\s*2h/.test(await rows.innerText()) && (await update.count()) === 1 && (await has("1h")));
    await panel.getByLabel("Instructions").check();
    check("another choice drops the preview", (await rows.count()) === 0 && (await update.count()) === 0);
    await preview();
    await kindFile("3h");
    await update.click();
    await panel.getByRole("alert").waitFor({ timeout: 10000 });
    check("a stale preview is refused, dropped and applies nothing", /Preview it again/.test(await panel.getByRole("alert").innerText()) && (await rows.count()) === 0 && (await has("1h")));
    await preview();
    await update.click();
    await rows.getByText("1 changed, 0 not changed, 0 skipped.").waitFor({ timeout: 10000 });
    check("a fresh one applies", await has("3h"));
    check("no page errors", s.errors.length === 0, s.errors);
  } finally {
    await ctx.close();
  }
}

// ---- Main.
const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
try {
  console.log(`project-page matrix: ${BASE}, prefix ${P}, widths ${WIDTHS.join(", ")}${ROWS ? `, rows ${[...ROWS].join(", ")}` : ""}`);
  await seed(browser);
  for (const w of WIDTHS) {
    const { ctx } = await signIn(browser, ME, w);
    const rows = [["D1", D1], ["D2", D2], ["D3", D3], ["D3s", D3s], ["D4", D4], ["D5", D5], ["D6", D6], ["D7", D7], ["D8", D8], ["D9", D9], ["D10", D10], ["E1", E1], ["S", (s) => S(s)], ["S-delay", (s) => S(s, 600)], ["T1", T1], ["N1", N1], ["X1", X1], ["P7", P7], ["F1", F1]];
    for (const [id, fn] of rows) {
      if (!run(id.replace(/-delay$/, "")) && !run(id)) continue;
      row = `${w} ${id}`;
      const s = await open(ctx);
      try {
        await fn(s, w);
        check("no page errors", s.errors.length === 0, s.errors);
        check("the app never fell over", !(await appDown(s.page)));
      } catch (e) {
        check("ran to the end", false, String(e).split("\n")[0]);
        if (SHOTS) await s.page.screenshot({ path: `${SHOTS}/${w}-${id}.png`, fullPage: true }).catch(() => {});
      } finally {
        await s.page.close().catch(() => {});
      }
    }
    if (run("R1")) { row = `${w} R1`; await R1(ctx).catch((e) => check("ran to the end", false, String(e).split("\n")[0])); }
    await ctx.close();
    if (run("C1")) { row = `${w} C1`; await C1(browser, w).catch((e) => check("ran to the end", false, String(e).split("\n")[0])); }
    if (run("C2")) { row = `${w} C2`; await C2(browser, w); }
    if (run("L1")) { row = `${w} L1`; await L1(browser, w).catch((e) => check("ran to the end", false, String(e).split("\n")[0])); }
    if (run("P1")) { row = `${w} P1`; await P1(browser, w); }
    if (run("P2")) { row = `${w} P2`; await P2(browser, w); }
    if (run("P3")) { row = `${w} P3`; await P3(browser, w); }
    if (run("P4")) { row = `${w} P4`; await P4(browser, w).catch((e) => check("ran to the end", false, String(e).split("\n")[0])); }
    if (run("P5")) { row = `${w} P5`; await P5(browser, w).catch((e) => check("ran to the end", false, String(e).split("\n")[0])); }
    if (run("K1")) { row = `${w} K1`; await K1(browser, w).catch((e) => check("ran to the end", false, String(e).split("\n")[0])); }
    if (run("P6")) { row = `${w} P6`; await P6(browser, w).catch((e) => check("ran to the end", false, String(e).split("\n")[0])); }
  }
} catch (e) {
  row = "setup";
  check("the matrix ran", false, String(e).split("\n")[0]);
} finally {
  await browser.close().catch(() => {});
  await cleanup().catch((e) => console.log(`cleanup failed: ${e.message}`));
}
const failed = results.filter((r) => !r.ok);
const byRow = new Map();
for (const r of results) { const x = byRow.get(r.row) ?? { pass: 0, fail: 0 }; x[r.ok ? "pass" : "fail"]++; byRow.set(r.row, x); }
console.log("\nSummary");
for (const [k, v] of byRow) console.log(`  ${k.padEnd(14)} ${v.pass}/${v.pass + v.fail}${v.fail ? "  FAIL" : ""}`);
console.log(failed.length ? `${failed.length} of ${results.length} checks FAILED` : `ALL ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
