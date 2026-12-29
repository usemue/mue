// Lead templates and the installation's leads channel in the UI (ADR 0009): every admin action a
// Playwright path, a dirty template form never disposed without asking (U1, U2), and a member who sees no admin buttons and reads who can, by role, with no file named. A Playwright
// script, not run by `bun test`. It seeds its own fixtures through the API under a run-unique prefix, signs browsers in
// with login tickets and cleans up in `finally`: `ops/installation.yaml` restored as it was, and its two leads channels
// removed unless they still hold lead threads (when the installation had no `leads:`, those threads stay where they
// are, so the channels do too). Point it at a throwaway server only.
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/lead-templates.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_ROWS (e.g. A1,M1) to run
// some rows only, MUE_SHOTS (a directory for screenshots of failures).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`lead-templates.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,390").split(",").map(Number);
const ROWS = process.env.MUE_ROWS ? new Set(process.env.MUE_ROWS.split(",")) : null;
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
const templates = async () => (await api("GET", "/v1/lead-templates")).templates;
const template = async (name) => (await templates()).find((t) => t.name === name);
const leadChannelOf = async (slug) => {
  const p = await api("GET", `/v1/projects/${slug}`);
  return (await api("GET", `/v1/threads/${p.lead_thread}`)).thread.channel_path;
};

// ---- Results.
const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};
const run = (id) => !ROWS || ROWS.has(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Polls `fn` until it is truthy (the UI's change has been applied), or gives up after `ms`. */
async function until(fn, ms = 10000) {
  for (const end = Date.now() + ms; ;) {
    const v = await fn().catch(() => undefined);
    if (v || Date.now() > end) return v;
    await sleep(250);
  }
}

// ---- Fixtures.
const P = `lt${Date.now().toString(36)}`;
const MEMBER = `${P}-member`;
const L1 = `${P}-leads1`, L2 = `${P}-leads2`;
const FOLLOWS = `${P}-follows`;
const created = { members: [], projects: [], templates: new Set(), installation: undefined, channels: [] };
let adminHandle = "";

async function seed() {
  adminHandle = (await api("GET", "/v1/me")).handle ?? (await api("GET", "/v1/me")).member?.handle;
  await api("POST", "/v1/people/invite", { handle: MEMBER, name: MEMBER, kind: "human" });
  created.members.push(MEMBER);
  created.installation = await configFile("ops/installation.yaml");
  // Two leads channels of our own, L1 the installation's for now; a default template if there is none.
  const files = {
    [`channels/${L1}/channel.yaml`]: `schema: 1\nid: ch_${P}l1\ntitle: Leads one (${P})\n`,
    [`channels/${L2}/channel.yaml`]: `schema: 1\nid: ch_${P}l2\ntitle: Leads two (${P})\n`,
  };
  created.channels.push(L1, L2);
  const inst = created.installation ?? "";
  files["ops/installation.yaml"] = /^leads:/m.test(inst) ? inst.replace(/^leads:.*$/m, `leads: ${L1}`) : `${inst.trimEnd()}\nleads: ${L1}\n`;
  if (!(await template("default"))) { files["policies/leads/default.md"] = "---\ntitle: Default lead\ndescription: Leads the project towards its goal.\n---\nYou lead this project.\n"; created.templates.add("default"); }
  await applyConfig(files, `lead-templates matrix ${P}`);
  // A project that follows the installation's leads channel, to see its lead thread move.
  await api("POST", "/v1/projects", { slug: FOLLOWS, title: `Follows ${P}`, goal: "Follow the leads channel.", lead: "claude", template: "default" });
  created.projects.push(FOLLOWS);
}

async function cleanup() {
  for (const slug of created.projects) {
    for (const f of ["tasks.yaml", "project.yaml"]) await api("DELETE", `/v1/docs/file${q({ path: `projects/${slug}/${f}` })}`).catch(() => {});
  }
  for (const name of created.templates) if (await template(name).catch(() => null)) await api("DELETE", `/v1/lead-templates/${name}`, { force: true }).catch((e) => console.log(`cleanup: template ${name} kept (${e.message})`));
  // The installation as it was; lead threads that follow it move back with it.
  if (created.installation !== undefined) await applyConfig({ "ops/installation.yaml": created.installation }, `lead-templates matrix ${P}: restore`).catch((e) => console.log(`cleanup: installation not restored (${e.message})`));
  const gone = Object.fromEntries(created.channels.map((c) => [`channels/${c}/channel.yaml`, null]));
  if (created.channels.length) await applyConfig(gone, `lead-templates matrix ${P}: channels`).catch((e) => console.log(`cleanup: channels kept (${e.message.slice(0, 160)})`));
  for (const h of created.members) await api("POST", `/v1/people/${h}/remove`, {}).catch(() => {});
}

/** A browser context signed in as `handle`. */
async function signIn(browser, handle, width) {
  const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.close();
  return ctx;
}

/** A page with its dialogs answered by `mode` and recorded, and page errors collected. */
async function open(ctx) {
  const page = await ctx.newPage();
  const s = { page, dialogs: [], errors: [], mode: "dismiss" };
  page.on("dialog", async (d) => { s.dialogs.push(d.message()); await (s.mode === "accept" ? d.accept() : d.dismiss()).catch(() => {}); });
  page.on("pageerror", (e) => s.errors.push(String(e)));
  return s;
}

// ---- Page helpers.
const panel = (page) => page.locator("#lead-templates");
const rowOf = (page, name) => panel(page).locator(`[data-template="${name}"]`);
// The Projects list's header buttons: Templates (admins) and New.
const templatesButton = (page) => page.locator(".inbox-list-head").getByRole("button", { name: "Templates", exact: true });
const newButton = (page) => page.locator(".inbox-list-head").getByRole("button", { name: "New", exact: true });
async function openPanel(page) {
  await page.goto(`${BASE}/projects`);
  await templatesButton(page).click();
  await panel(page).locator(".lead-template-list, .muted").first().waitFor({ timeout: 15000 });
}
async function fillTemplate(form, v) {
  if (v.name !== undefined) await form.getByLabel("Name (required)").fill(v.name);
  if (v.title !== undefined) await form.getByLabel("Title (required)").fill(v.title);
  if (v.description !== undefined) await form.getByLabel("Description (required)").fill(v.description);
  if (v.model !== undefined) await form.getByLabel("Model").fill(v.model);
  if (v.effort !== undefined) await form.getByLabel("Effort").fill(v.effort);
  if (v.prompt !== undefined) await form.getByLabel("Standing prompt (required)").fill(v.prompt);
}
/**
 * Opens the New project form with its "More options" (name, template, owner, parent) shown. A phone shows the list or a
 * conversation, so New is reached through the conversation's Back there.
 */
async function openNewProject(page) {
  const create = page.locator("#new-project");
  await page.locator("#projects-heading").waitFor({ state: "attached", timeout: 15000 });
  if (!(await create.isVisible())) {
    if (!(await newButton(page).isVisible())) await page.locator(".project-head .chat-back").click();
    await newButton(page).click();
  }
  const more = create.locator("details.chat-new-more");
  await more.waitFor({ timeout: 15000 });
  if (!(await more.evaluate((d) => d.open))) await more.locator("summary").click();
  return create;
}
/** Closes the New project form as a person would: its Back on a phone, New again elsewhere (both ask when it is dirty). */
async function closeNewProject(page) {
  const back = page.locator("#new-project .chat-back");
  if (await back.isVisible()) await back.click();
  else await newButton(page).click();
}
// The New project form's fields (a label's name also holds its control's value, hence the anchored patterns).
const nameField = (form) => form.getByLabel(/^Name/);
const keyField = (form) => form.getByLabel(/^Short name/);
const goalField = (form) => form.getByLabel(/^What is this project for\?/);
const leadField = (form) => form.locator("#new-project-lead");
const templateField = (form) => form.getByLabel(/^Lead template/);
/** No text on the page names a configuration file. */
const namesNoFile = async (page) => !/policies\/|installation\.yaml|leads:/.test(await page.locator("main, .page").first().innerText());

// ---- Rows. Each is one admin action, end to end; M1 is the member.
/** A1: a new template from the panel. */
async function A1(s, w) {
  const name = `${P}-a${w}`;
  await openPanel(s.page);
  check("the panel opens from the Projects header, its URL says so", new URL(s.page.url()).searchParams.get("manage") === "leads");
  await panel(s.page).getByRole("button", { name: "New template" }).click();
  const form = panel(s.page).locator("form.lead-template-form");
  await fillTemplate(form, { name, title: `Alpha ${name}`, description: "Leads alpha work.", model: "opus", effort: "high", prompt: "You lead alpha.\nShip it." });
  await form.getByRole("button", { name: "Add template" }).click();
  created.templates.add(name);
  await rowOf(s.page, name).waitFor({ timeout: 15000 });
  check("the new template is listed", (await rowOf(s.page, name).innerText()).includes(`Alpha ${name}`));
  check("it is configuration: title, description, run settings and prompt", JSON.stringify(await template(name)) === JSON.stringify({ name, title: `Alpha ${name}`, description: "Leads alpha work.", model: "opus", effort: "high", run: null, prompt: "You lead alpha.\nShip it.", used_by: [] }), await template(name));
  // The configuration's own rule, shown as its message.
  await panel(s.page).getByRole("button", { name: "New template" }).click();
  await fillTemplate(form, { name, title: "Again", description: "Again.", prompt: "Again." });
  await form.getByRole("button", { name: "Add template" }).click();
  await form.getByRole("alert").waitFor({ timeout: 10000 });
  check("a taken name is refused in words", (await form.getByRole("alert").innerText()).includes("already exists"));
  await form.getByRole("button", { name: "Cancel" }).click();
  check("cancelling a dirty form asks first", s.dialogs.some((d) => d.includes("Discard your unsaved lead template")));
  check("no file named", await namesNoFile(s.page));
}

/** A2: edit a template: description changed, model cleared; the name stays. */
async function A2(s, w) {
  const name = `${P}-a${w}`;
  await openPanel(s.page);
  await rowOf(s.page, name).getByRole("button", { name: "Edit" }).click();
  const form = panel(s.page).locator("form.lead-template-form");
  check("the name is read-only when editing", (await form.getByLabel("Name (required)").getAttribute("readonly")) !== null);
  check("the form opens with the template's prompt", (await form.getByLabel("Standing prompt (required)").inputValue()) === "You lead alpha.\nShip it.");
  await fillTemplate(form, { description: "Leads alpha work, edited.", model: "" });
  await form.getByRole("button", { name: "Save template" }).click();
  const t = await until(async () => { const x = await template(name); return x?.description === "Leads alpha work, edited." && x; });
  check("the edit is applied", !!t && t.model === null && t.effort === "high", t);
  await panel(s.page).getByRole("status").filter({ hasText: "Saved the lead template" }).waitFor({ timeout: 10000 });
}

/**
 * A6: two admins edit one template. A opens Edit and changes only the title; B changes the description meanwhile; A
 * saves: A's title and B's description both stay. Saving with nothing changed sends no request.
 */
async function A6(s, w) {
  const name = `${P}-lu${w}`;
  await api("POST", "/v1/lead-templates", { name, title: "Lost update", description: "As loaded.", prompt: "You lead.", model: "opus", effort: "high" });
  created.templates.add(name);
  await openPanel(s.page);
  const patches = [];
  s.page.on("request", (r) => { if (r.method() === "PATCH" && r.url().includes(`/v1/lead-templates/${name}`)) patches.push(r.postDataJSON()); });
  await rowOf(s.page, name).getByRole("button", { name: "Edit" }).click();
  const form = panel(s.page).locator("form.lead-template-form");
  await form.getByRole("button", { name: "Save template" }).click();
  await panel(s.page).getByRole("status").filter({ hasText: "Saved the lead template" }).waitFor({ timeout: 10000 });
  check("saving an unchanged form sends nothing", patches.length === 0, patches);
  await rowOf(s.page, name).getByRole("button", { name: "Edit" }).click();
  await fillTemplate(form, { title: "Lost update, A's title" });
  await api("PATCH", `/v1/lead-templates/${name}`, { description: "B's description." });
  await form.getByRole("button", { name: "Save template" }).click();
  await panel(s.page).getByRole("status").filter({ hasText: "Saved the lead template" }).waitFor({ timeout: 10000 });
  check("only the title is sent", JSON.stringify(patches) === JSON.stringify([{ title: "Lost update, A's title" }]), patches);
  const t = await template(name);
  check("A's title and B's description both stay", t?.title === "Lost update, A's title" && t?.description === "B's description." && t?.model === "opus" && t?.effort === "high", t);
}

/** A3: "New template" from the New project form's template choice; the new template is then chosen. */
async function A3(s, w) {
  const name = `${P}-g${w}`;
  await s.page.goto(`${BASE}/projects`);
  const create = await openNewProject(s.page);
  await create.getByRole("button", { name: "New template" }).click();
  const form = s.page.locator("#gallery-template");
  await fillTemplate(form, { name, title: `Gallery ${name}`, description: "Made from the gallery.", prompt: "You lead from the gallery." });
  await form.getByRole("button", { name: "Add template" }).click();
  created.templates.add(name);
  const option = templateField(create).locator(`option[value="${name}"]`);
  await option.waitFor({ state: "attached", timeout: 15000 });
  check("the template choice lists it", (await option.count()) === 1);
  check("and it is the chosen template", await until(async () => (await templateField(create).inputValue()) === name));
  check("the template form closed", (await form.count()) === 0);
  check("it is configuration", (await template(name))?.title === `Gallery ${name}`);
  s.mode = "accept";
  await closeNewProject(s.page);
}

/** A4: removing a template a project uses shows that project and asks; dismissed keeps it, accepted removes it. */
async function A4(s, w) {
  const name = `${P}-g${w}`;
  const slug = `${P}-uses${w}`;
  await api("POST", "/v1/projects", { slug, title: `Uses ${name}`, goal: "Use a template.", lead: "claude", template: name });
  created.projects.push(slug);
  await openPanel(s.page);
  check("the row says which projects use it", (await rowOf(s.page, name).innerText()).includes(`Used by ${slug}`));
  s.mode = "dismiss";
  await rowOf(s.page, name).getByRole("button", { name: "Remove" }).click();
  check("the confirmation names the project", s.dialogs.at(-1)?.includes(slug) && s.dialogs.at(-1)?.includes("missing"), s.dialogs.at(-1));
  await sleep(500);
  check("dismissed: the template stays", !!(await template(name)));
  s.mode = "accept";
  await rowOf(s.page, name).getByRole("button", { name: "Remove" }).click();
  check("accepted: removed", await until(async () => !(await template(name))));
  created.templates.delete(name);
  await rowOf(s.page, name).waitFor({ state: "detached", timeout: 10000 });
  const p = await api("GET", `/v1/projects/${slug}`);
  check("the project shows its template as missing", p.lead_template?.missing === true, p.lead_template);
}

/** A5: set the installation's leads channel, then clear it; a lead thread that follows it moves. */
async function A5(s) {
  await openPanel(s.page);
  const select = panel(s.page).getByLabel("Installation leads channel");
  // The options fill in when channels.list answers, after the panel shows.
  await select.locator(`option[value="${L2}"]`).waitFor({ state: "attached", timeout: 15000 });
  const values = await select.locator("option").evaluateAll((os) => os.map((o) => o.value));
  check("the picker offers ordinary channels and None", values.includes("") && values.includes(L2));
  await select.selectOption(L2);
  await panel(s.page).getByRole("button", { name: "Save leads channel" }).click();
  check("leads: is set", await until(async () => (await api("GET", "/v1/lead-templates")).leads === L2));
  check("a lead thread that follows it moved", await until(async () => (await leadChannelOf(FOLLOWS)) === L2));
  const inst = await configFile("ops/installation.yaml");
  check("the file's other keys stay", (created.installation ?? "").split("\n").filter((l) => l && !l.startsWith("leads:")).every((l) => inst.includes(l)));
  await select.selectOption("");
  await panel(s.page).getByRole("button", { name: "Save leads channel" }).click();
  check("cleared", await until(async () => (await api("GET", "/v1/lead-templates")).leads === null));
  check("the lead thread stays where it is", (await leadChannelOf(FOLLOWS)) === L2);
  // Back to L1 for the other rows and widths.
  await select.selectOption(L1);
  await panel(s.page).getByRole("button", { name: "Save leads channel" }).click();
  await until(async () => (await api("GET", "/v1/lead-templates")).leads === L1);
  check("no file named", await namesNoFile(s.page));
}

/** Answers the next dialogs with `mode`, runs `act`, and says how many dialogs it raised and what they said. */
async function answered(s, mode, act) {
  s.mode = mode;
  const n = s.dialogs.length;
  await act();
  await sleep(400);
  return s.dialogs.slice(n);
}

/** U1: a dirty template form in the panel, new or edit, is never disposed without asking: Close, the header toggle, Back. */
async function U1(s) {
  const controls = {
    Close: () => panel(s.page).getByRole("button", { name: "Close" }).click(),
    toggle: () => templatesButton(s.page).click(),
    Back: () => s.page.goBack(),
  };
  for (const kind of ["New", "Edit"]) {
    for (const [control, act] of Object.entries(controls)) {
      await openPanel(s.page);
      if (kind === "New") await panel(s.page).getByRole("button", { name: "New template" }).click();
      else await rowOf(s.page, "default").getByRole("button", { name: "Edit" }).click();
      const form = panel(s.page).locator("form.lead-template-form");
      const text = `Unsaved ${kind} ${control}`;
      await fillTemplate(form, { title: text });
      const asked = await answered(s, "dismiss", act);
      check(`${kind}, ${control}, declined: asked once`, asked.length === 1 && asked[0].includes("Discard"), asked);
      check(`${kind}, ${control}, declined: the form keeps its text`, (await form.count()) === 1 && (await form.getByLabel("Title (required)").inputValue()) === text);
      check(`${kind}, ${control}, declined: the panel stays in the URL`, new URL(s.page.url()).searchParams.get("manage") === "leads", s.page.url());
      await answered(s, "accept", act);
      check(`${kind}, ${control}, accepted: the form is gone`, await until(async () => (await form.count()) === 0, 5000));
    }
  }
}

/**
 * U2: the New project form's template form: Back (a phone; there is no Cancel), Escape, and the New toggle and
 * a project row (elsewhere) ask before disposing it, and reopening shows no stale form; with no templates yet, closing asks too;
 * Start with a valid project asks too: declined sends nothing, accepted starts the project.
 */
async function U2(s, w) {
  const gallery = s.page.locator("#gallery-template");
  const create = s.page.locator("#new-project");
  const newProject = () => openNewProject(s.page);
  const tryControl = async (control, act, openTemplate) => {
    await newProject();
    await openTemplate();
    const text = `Unsaved gallery ${control}`;
    await fillTemplate(gallery, { title: text });
    const asked = await answered(s, "dismiss", act);
    check(`${control}, declined: asked about the lead template`, asked.length === 1 && asked[0].includes("lead template"), asked);
    check(`${control}, declined: the template form keeps its text`, (await gallery.count()) === 1 && (await gallery.getByLabel("Title (required)").inputValue()) === text);
    check(`${control}, declined: New project stays open`, (await create.count()) === 1);
    await answered(s, "accept", act);
    check(`${control}, accepted: both forms are gone`, await until(async () => (await gallery.count()) === 0 && (await create.count()) === 0, 5000));
    await newProject();
    await create.waitFor({ timeout: 15000 });
    check(`${control}: reopened, no stale template form`, (await gallery.count()) === 0);
    await answered(s, "accept", () => closeNewProject(s.page));
  };
  const fromGallery = async () => {
    await create.getByRole("button", { name: "New template" }).click();
    await gallery.waitFor({ timeout: 10000 });
  };
  await s.page.goto(`${BASE}/projects`);
  await newButton(s.page).waitFor({ timeout: 15000 });
  // A phone shows the form alone (Back, no New); a wider screen shows the list beside it (New and the rows, no Back).
  const controls = w < 600
    ? { Back: () => create.locator(".chat-back").click(), Escape: () => goalField(create).press("Escape") }
    : { Escape: () => goalField(create).press("Escape"), "New project": () => newButton(s.page).click(), "a project row": () => s.page.locator(".inbox-row").filter({ hasText: `Follows ${P}` }).click() };
  for (const [control, act] of Object.entries(controls)) await tryControl(control, act, fromGallery);
  // No templates yet: New template is still offered, and closing asks.
  await s.page.route("**/v1/lead-templates", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ leads: L1, templates: [], can_manage: true }) }));
  await s.page.reload();
  await newButton(s.page).waitFor({ timeout: 15000 });
  await tryControl("no templates, close", () => closeNewProject(s.page), fromGallery);
  await s.page.unroute("**/v1/lead-templates");
  // Start: a valid project form and a dirty template form.
  const slug = `${P}-start${w}`;
  const text = "Unsaved gallery Start";
  await s.page.goto(`${BASE}/projects`);
  await newButton(s.page).waitFor({ timeout: 15000 });
  await newProject();
  await fromGallery();
  await fillTemplate(gallery, { title: text });
  await nameField(create).fill(`Start ${slug}`);
  await keyField(create).fill(slug);
  await goalField(create).fill("Start with a dirty template form.");
  await leadField(create).selectOption("claude");
  await sleep(1000);
  const start = () => create.getByRole("button", { name: "Start", exact: true }).click();
  const exists = () => api("GET", `/v1/projects/${slug}`).then(() => true, () => false);
  const asked = await answered(s, "dismiss", start);
  check("Start, declined: asked about the lead template", asked.length === 1 && asked[0].includes("lead template"), asked);
  await sleep(1000);
  check("Start, declined: no project", !(await exists()));
  check("Start, declined: the template form keeps its text", (await gallery.count()) === 1 && (await gallery.getByLabel("Title (required)").inputValue()) === text);
  check("Start, declined: the project form keeps its text", (await create.count()) === 1 && (await keyField(create).inputValue()) === slug);
  created.projects.push(slug);
  await answered(s, "accept", start);
  check("Start, accepted: the project is created", await until(exists));
  check("Start, accepted: both forms are gone", await until(async () => (await gallery.count()) === 0 && (await create.count()) === 0, 5000));
}

/**
 * M1: a member: no admin buttons; with no templates or no lead channel, the form still starts from a goal (the built-in
 * lead, ADR 0009) and says who can change that, by role; no file named.
 */
async function M1(s) {
  const create = s.page.locator("#new-project");
  await s.page.goto(`${BASE}/projects`);
  await newButton(s.page).waitFor({ timeout: 15000 });
  check("no Lead templates button", (await templatesButton(s.page).count()) === 0);
  await s.page.goto(`${BASE}/projects?manage=leads`);
  await newButton(s.page).waitFor({ timeout: 15000 });
  check("?manage=leads shows no panel", (await panel(s.page).count()) === 0);
  await openNewProject(s.page);
  check("no New template in the form", (await create.getByRole("button", { name: /New template/ }).count()) === 0);
  await closeNewProject(s.page);
  // No templates: the server's answer for this member, with nothing in it.
  await s.page.route("**/v1/lead-templates", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ leads: L1, templates: [], can_manage: false }) }));
  await s.page.reload();
  await openNewProject(s.page);
  await goalField(create).fill("A goal with no template.");
  check("no templates: the project still starts from a goal", await until(() => create.getByRole("button", { name: "Start", exact: true }).isEnabled()));
  check("no New template button", (await s.page.getByRole("button", { name: "New template" }).count()) === 0);
  check("no file named (templates)", await namesNoFile(s.page));
  s.mode = "accept";
  await closeNewProject(s.page);
  s.mode = "dismiss";
  // No leads channel and no channel where this member may create a lead (the lead options).
  await s.page.unroute("**/v1/lead-templates");
  await s.page.route("**/v1/lead-templates", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ leads: null, templates: [{ name: "default", title: "Default lead", description: "x", model: null, effort: null, prompt: "x", used_by: [] }], can_manage: false }) }));
  await s.page.route("**/v1/lead-options**", async (r) => {
    const res = await r.fetch();
    r.fulfill({ response: res, json: { ...(await res.json()), leads: null, channels: [] } });
  });
  await s.page.reload();
  await openNewProject(s.page);
  await s.page.getByText("An administrator can give you a lead channel; you can add a lead later.").waitFor({ timeout: 15000 });
  check("no leads channel: who can, by role", true);
  check("no Set the leads channel button", (await s.page.getByRole("button", { name: "Set the leads channel" }).count()) === 0);
  check("no file named (leads)", await namesNoFile(s.page));
}

// ---- Main.
const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
try {
  console.log(`lead-templates matrix: ${BASE}, prefix ${P}, widths ${WIDTHS.join(", ")}${ROWS ? `, rows ${[...ROWS].join(", ")}` : ""}`);
  await seed();
  for (const w of WIDTHS) {
    for (const [who, rows] of [[adminHandle, [["A1", A1], ["A2", A2], ["A3", A3], ["A4", A4], ["A5", A5], ["A6", A6], ["U1", U1], ["U2", U2]]], [MEMBER, [["M1", M1]]]]) {
      const ctx = await signIn(browser, who, w);
      for (const [id, fn] of rows) {
        if (!run(id)) continue;
        row = `${w} ${id}`;
        const s = await open(ctx);
        try {
          await fn(s, w);
          check("no page errors", s.errors.length === 0, s.errors);
        } catch (e) {
          check("ran to the end", false, String(e).split("\n")[0]);
          if (SHOTS) await s.page.screenshot({ path: `${SHOTS}/${w}-${id}.png`, fullPage: true }).catch(() => {});
        } finally {
          await s.page.close().catch(() => {});
        }
      }
      await ctx.close();
    }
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
