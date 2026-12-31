// Secrets on the Configuration page (web parity: secrets.list, secrets.set, secrets.reveal). The explorer's Secrets
// section lists the secrets the viewer holds a grant on (an outsider sees none, and the server refuses them both
// actions); a secret's pane shows Set/Rotate only to who may set it (can.set) and Reveal only to who may reveal it
// (can.reveal). Setting clears the box and never shows the value back; revealing asks first, shows the value in the
// pane only, and Hide or leaving the page wipes it. An admin does the whole of it on /secrets (secrets.delete and
// secrets.events too): from no secrets.yaml, a new secret with its first value, its definition and grants edited, its
// activity read, its value cleared and its definition removed. A value left with no definition is listed as such and
// cleared, and making a secret of that name asks to keep or clear it first; a merge refused with 409 leaves no draft open,
// one refused with 403 says Proposed. At no point is a value in the URL, an attribute, storage or the console.
// A Playwright script, not run by `bun test`. It seeds its own members and secrets under a run-unique prefix and
// restores secrets.yaml in `finally`. Point it at a throwaway server only.
//
//   MUE_BASE=http://127.0.0.1:7583 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/secrets.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_SHOTS (screenshots).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`secrets.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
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
  if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status} ${text}`), { status: r.status });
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

// ---- Fixtures: an edit holder, a reveal holder, a use-only member and an outsider; one secret per width.
const P = `sc${Date.now().toString(36)}`;
const BOSS = `${P}-boss`, KEEPER = `${P}-keeper`, READER = `${P}-reader`, RUNNER = `${P}-runner`, OUTSIDER = `${P}-outsider`;
const nameFor = (width) => `${P}-key${width}`;
// Per width, two more the keeper may both set and reveal: one set from outside while a synced pane is open, one while
// a pane gets no live sync (its socket is swallowed), so the set must still ask to rotate against the server's state.
const liveFor = (width) => `${P}-live${width}`, staleFor = (width) => `${P}-stale${width}`;
const keeperDef = (n, reveal = `member:${KEEPER}`) => `${n}:\n  description: Browser check ${P}\n  grants: { use: [member:${KEEPER}], reveal: [${reveal}], edit: [member:${KEEPER}] }\n`;
const created = { members: [], secrets: undefined };

const definitions = () => api("GET", "/v1/config/file?path=secrets.yaml").then((f) => f.text, (e) => (e.status === 404 ? null : Promise.reject(e)));

async function seedPeople() {
  for (const h of [BOSS, KEEPER, READER, RUNNER, OUTSIDER]) {
    await api("POST", "/v1/people/invite", { handle: h, name: h, kind: "human", ...(h === BOSS ? { role: "admin" } : {}) });
    created.members.push(h);
  }
  created.secrets = await definitions();
}

async function seedSecrets() {
  const cur = await definitions();
  const defs = WIDTHS.map((w) => `${nameFor(w)}:\n  description: Browser check ${P}\n  grants: { use: [member:${RUNNER}, member:${READER}], reveal: [member:${READER}], edit: [member:${KEEPER}] }\n${keeperDef(liveFor(w))}${keeperDef(staleFor(w))}`).join("");
  await applyConfig({ "secrets.yaml": `${cur ?? ""}${cur && !cur.endsWith("\n") ? "\n" : ""}${defs}` }, `secrets browser check ${P}`);
}

async function cleanup() {
  if (created.secrets !== undefined) {
    const files = { "secrets.yaml": created.secrets };
    await applyConfig(files, `secrets browser check ${P}: clean up`).catch((e) => console.log(`cleanup: definitions kept (${e.message.slice(0, 160)})`));
  }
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

/** Rewrites one keeper secret's definition in secrets.yaml (its reveal grant), keeping every other secret. */
async function setRevealGrant(n, reveal) {
  const cur = (await api("GET", "/v1/config/file?path=secrets.yaml")).text;
  const next = cur.replace(new RegExp(`^${n}:\\n(  .*\\n)+`, "m"), keeperDef(n, reveal));
  if (next === cur) throw new Error(`no definition of ${n} to rewrite`);
  await applyConfig({ "secrets.yaml": next }, `secrets browser check ${P}: ${n} reveal [${reveal}]`);
}

async function open(ctx, query) {
  const page = await ctx.newPage();
  const s = { page, dialogs: [], errors: [], console: [], dismiss: false };
  page.on("dialog", async (x) => { s.dialogs.push(x.message()); await (s.dismiss ? x.dismiss() : x.accept()).catch(() => {}); });
  page.on("pageerror", (e) => s.errors.push(String(e)));
  page.on("console", (m) => s.console.push(m.text()));
  await page.goto(`${BASE}/config${query}`);
  await page.locator(".page.config h1").waitFor({ timeout: 15000 });
  return s;
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }).catch(() => {});
}

/** Everywhere a value must never be: the URL, any attribute, storage, the console, and (unless revealed) the page's text. */
async function leaks(s, value, { textToo = true } = {}) {
  const where = await s.page.evaluate((v) => {
    const out = [];
    if (location.href.includes(v) || decodeURIComponent(location.href).includes(v)) out.push("url");
    for (const el of document.querySelectorAll("*")) for (const a of el.attributes) if (a.value.includes(v)) out.push(`attr ${el.tagName}.${a.name}`);
    for (const store of [localStorage, sessionStorage]) for (let i = 0; i < store.length; i++) { const k = store.key(i); if (k.includes(v) || (store.getItem(k) ?? "").includes(v)) out.push(`storage ${k}`); }
    for (const t of document.querySelectorAll("textarea, input")) if (t.value.includes(v)) out.push(`field ${t.tagName}`);
    return { out, text: document.body.innerText.includes(v) || document.documentElement.outerHTML.includes(v) };
  }, value);
  if (textToo && where.text) where.out.push("page text");
  if (s.console.some((m) => m.includes(value))) where.out.push("console");
  return where.out;
}

/** The status of a route as this browser's own session calls it (cookie, no bearer). */
const asViewer = (s, method, path, body) => s.page.evaluate(async ([m, p, b]) => (await fetch(p, { method: m, credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(b ?? {}) })).status, [method, path, body]);

const noHorizontalScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
const explorerSecrets = async (s) => {
  const toggle = s.page.locator(".file-picker-toggle");
  if (await toggle.isVisible() && (await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  const region = s.page.getByRole("region", { name: "Secrets" });
  await region.waitFor({ timeout: 10000 });
  await s.page.waitForFunction(() => !document.querySelector('[aria-label="Secrets"]')?.textContent?.includes("Loading"));
  return region.locator("button .tree-name").allTextContents();
};

/** An admin's whole path on /secrets, with no secrets.yaml at first (when the server had none). */
async function runAdmin(browser, width) {
  row = `${width} admin`;
  const n = `${P}-new${width}`, first = `f1rst-${P}-${width}-Lp3`, second = `s3cond-${P}-${width}-Wq8`;
  if (created.secrets === null && (await definitions()) !== null) await applyConfig({ "secrets.yaml": null }, `secrets browser check ${P}: no file`);
  const ctx = await signIn(browser, BOSS, width);
  const s = await open(ctx, "");
  const { page } = s;
  const main = page.locator(".secrets-page");
  const form = (name) => page.getByRole("form", { name, exact: true });
  const pane = page.getByRole("region", { name: `Secret: ${n}` });
  const stored = () => api("GET", "/v1/secrets").then((l) => l.find((x) => x.name === n));
  const activity = page.getByRole("region", { name: `Activity of ${n}` });
  // Every request a value travels in: it may be the body of its own set, nothing else.
  const carried = [];
  page.on("request", (r) => { for (const v of [first, second]) if (`${r.url()} ${r.postData() ?? ""}`.includes(v)) carried.push(`${r.method()} ${new URL(r.url()).pathname}`); });

  await explorerSecrets(s);
  check("Configuration's explorer offers a new secret", await page.getByRole("region", { name: "Secrets" }).getByRole("link", { name: "New secret" }).isVisible());
  if (width < 768) await page.getByRole("button", { name: /^Open .* workspace navigation$/ }).click();
  await page.getByRole("navigation", { name: "Workspace navigation" }).or(page.getByRole("dialog", { name: "Workspace navigation" })).getByRole("link", { name: "Secrets" }).click();
  await main.getByRole("heading", { name: "Secrets", exact: true }).waitFor({ timeout: 10000 });
  check("the sidebar's Secrets link opens the page", new URL(page.url()).pathname === "/secrets");
  if (created.secrets === null) {
    await main.getByText("No secrets yet").first().waitFor({ timeout: 10000 });
    check("with no secrets.yaml it says so", (await definitions()) === null);
  }
  await shot(page, `secrets-page-empty-${width}`);

  await main.locator(".page-head").getByRole("link", { name: "New secret" }).click();
  const f = form("New secret");
  await f.getByLabel("Name", { exact: true }).fill("NOT_A_NAME");
  await f.getByRole("button", { name: "Create and apply" }).click();
  check("a bad name is refused in words", (await f.getByRole("alert").innerText()).includes("lower-case"));
  await f.getByLabel("Name", { exact: true }).fill(n);
  check("the variable follows the name", (await f.getByLabel("Environment variable").inputValue()) === n.toUpperCase().replace(/-/g, "_"));
  await f.getByLabel("Description").fill("Made in the browser");
  await f.getByLabel("Agents' runs").check();
  await f.getByLabel("Add to Use").selectOption(`member:${RUNNER}`);
  await f.getByLabel("Add to Edit").selectOption("role:admin");
  await f.locator(".secret-input").fill(first);
  await f.getByRole("button", { name: "Propose" }).click();
  check("a value is not proposed", (await f.getByRole("alert").innerText()).includes("only once the secret is defined") && !carried.length);
  check("no horizontal scroll in the form", await noHorizontalScroll(page));
  await shot(page, `secrets-new-${width}`);
  // The definition is merged, then the set fails: only the value is sent again.
  await page.route("**/v1/secrets/*", (r) => r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ title: "Try later" }) }), { times: 1 });
  await f.getByRole("button", { name: "Create and apply" }).click();
  await f.getByText(`${n} is defined, but its value was not saved.`).waitFor({ timeout: 10000 });
  check("a refused first value says the secret is defined and not set", (await stored())?.set === false);
  await f.getByRole("button", { name: "Save the value" }).click();
  await main.getByText(`Created ${n}. Its value is saved as v1.`).or(main.getByText("Its value is saved as v1.")).first().waitFor({ timeout: 10000 });
  await pane.locator(".secret-panel").waitFor({ timeout: 10000 });
  check("the new secret opens at v1", (await pane.locator(".secret-facts").innerText()).includes("v1") && (await stored())?.version === 1);
  check("its definition is what the form said", (await definitions()).includes(`${n}:\n  description: Made in the browser\n  agent_visible: true\n  grants:\n    use: [member:${RUNNER}]\n    edit: [role:admin]\n`), await definitions());
  check("the value went in its own set and nowhere else", carried.length === 2 && carried.every((x) => x === `PUT /v1/secrets/${n}`), carried);
  check("and is nowhere on the page", (await leaks(s, first)).length === 0, await leaks(s, first));

  await pane.getByRole("button", { name: "Edit definition" }).click();
  const e = form(`Edit ${n}`);
  await e.getByLabel("Environment variable").waitFor({ timeout: 10000 });
  check("Save waits for a change", await e.getByRole("button", { name: "Save and apply" }).isDisabled());
  await e.getByLabel("Environment variable").fill("BROWSER_KEY");
  await e.getByLabel("Add to Reveal").selectOption(`member:${BOSS}`);
  await e.getByRole("button", { name: `Remove member:${RUNNER} from Use` }).click();
  await e.getByLabel("Add to Use").selectOption("kind:agent");
  // Someone else changes the same definition first: this edit is refused, not laid over it.
  const theirs = (await definitions()).replace("description: Made in the browser", "description: Theirs");
  await applyConfig({ "secrets.yaml": theirs }, `secrets browser check ${P}: meanwhile`);
  await e.getByRole("button", { name: "Save and apply" }).click();
  await e.getByText("changed while you were editing it").waitFor({ timeout: 10000 });
  check("an edit over someone else's change is refused", (await definitions()) === theirs);
  await e.getByRole("button", { name: "Cancel" }).click();
  await pane.getByRole("button", { name: "Edit definition" }).click();
  await e.getByLabel("Environment variable").fill("BROWSER_KEY");
  await e.getByLabel("Add to Reveal").selectOption(`member:${BOSS}`);
  await e.getByRole("button", { name: `Remove member:${RUNNER} from Use` }).click();
  await e.getByLabel("Add to Use").selectOption("kind:agent");
  await shot(page, `secrets-edit-${width}`);
  await e.getByRole("button", { name: "Save and apply" }).click();
  await pane.getByText("Definition saved.").waitFor({ timeout: 10000 });
  const edited = await stored();
  check("the edit is applied, the other keys kept", edited.var === "BROWSER_KEY" && edited.description === "Theirs" && edited.agent_visible && ["kind:agent", `member:${BOSS}`, "role:admin"].join() === ["use", "reveal", "edit"].map((g) => edited.grants[g].join()).join(), edited);
  // Proposing leaves the definition as it is.
  await pane.getByRole("button", { name: "Edit definition" }).click();
  await e.getByLabel("Description").fill("Proposed");
  await e.getByRole("button", { name: "Propose" }).click();
  await pane.getByText("Proposed: admins see it in Needs me.").waitFor({ timeout: 10000 });
  const openDraft = async (title) => (await api("GET", "/v1/config/drafts")).find((d) => d.title === title);
  const draft = await openDraft(`Edit secret ${n}`);
  check("a proposal is an open draft and changes nothing yet", !!draft && (await stored()).description === "Theirs");
  if (draft) await api("POST", `/v1/config/drafts/${draft.id}/close`, {}).catch(() => {});
  // secrets.yaml changes between the draft and its merge: refused with 409, and the draft is not left open.
  await pane.getByRole("button", { name: "Edit definition" }).click();
  check("the last action's notice is gone once the form is open", (await main.getByRole("status").count()) === 0);
  await e.getByLabel("Description").fill("Too late");
  const before = await definitions();
  await page.route("**/v1/config/drafts/*/merge", async (r) => { await applyConfig({ "secrets.yaml": `${before}# meanwhile\n` }, `secrets browser check ${P}: conflict`); await r.continue(); }, { times: 1 });
  await e.getByRole("button", { name: "Save and apply" }).click();
  await e.getByRole("alert").waitFor({ timeout: 10000 });
  check("a merge refused with 409 leaves no open draft", !(await openDraft(`Edit secret ${n}`)) && (await stored()).description === "Theirs");
  await e.getByRole("button", { name: "Cancel" }).click();
  await applyConfig({ "secrets.yaml": before }, `secrets browser check ${P}: conflict undone`);

  const reveal = pane.getByRole("button", { name: "Reveal value" });
  await reveal.click();
  await pane.getByLabel(`Value of ${n}`).waitFor({ state: "visible", timeout: 10000 });
  const pre = await pane.getByLabel(`Value of ${n}`).elementHandle();
  await activity.getByText(`@${BOSS} revealed the value`).waitFor({ timeout: 10000 });
  check("the activity lists the reveal over the set", (await activity.locator("li").allInnerTexts()).map((t) => t.split("\n")[0]).join("|").startsWith(`@${BOSS} revealed the value|@${BOSS} set v1`), await activity.innerText());
  check("and no value", !(await activity.innerText()).includes(first));
  s.dismiss = true;
  await pane.getByRole("button", { name: "Clear value" }).click();
  await page.waitForTimeout(300);
  check("Clear mentions no connection when none uses it", !s.dialogs.at(-1).includes("connection"), s.dialogs.at(-1));
  check("Clear asks first, and cancelling keeps the value", s.dialogs.some((d) => d.startsWith(`Clear the value of ${n}?`)) && (await stored()).set);
  s.dismiss = false;
  await pane.getByRole("button", { name: "Clear value" }).click();
  await pane.getByText(`Cleared the value of ${n}.`).waitFor({ timeout: 10000 });
  await pane.getByText("Not set").waitFor({ timeout: 10000 });
  check("clearing unsets it and wipes the revealed text, even from its detached node", !(await stored()).set && (await leaks(s, first)).length === 0 && (await pre.evaluate((el) => el.textContent)) === "");
  check("no Reveal or Clear is left", (await reveal.count()) === 0 && (await pane.getByRole("button", { name: "Clear value" }).count()) === 0);
  await activity.getByText(`@${BOSS} cleared v1`).waitFor({ timeout: 10000 });
  check("the activity lists the clear", true);
  await shot(page, `secrets-cleared-${width}`);

  await form(`Set ${n}`).locator("textarea").fill(second);
  await form(`Set ${n}`).getByRole("button", { name: "Set value" }).click();
  await pane.getByText(`Saved ${n} v2.`).waitFor({ timeout: 10000 });
  check("a new value is v2: a version is never used twice", (await stored()).version === 2);
  await pane.getByRole("button", { name: "Remove definition" }).click();
  await shot(page, `secrets-remove-${width}`);
  await pane.getByRole("button", { name: "Remove and apply" }).click();
  await main.getByText(`Removed ${n}. Its value is cleared.`).waitFor({ timeout: 10000 });
  check("removing takes it off the list and out of the file", !(await stored()) && !(await definitions())?.includes(n));
  check("and clears its value: an admin still reads the history", (await api("GET", `/v1/secrets/${n}/events?limit=1`))[0].kind === "secret.deleted");
  check("no values left on the page", (await leaks(s, second)).length === 0);

  // A value that outlives its definition: listed as not defined, and a secret made again under its name asks first.
  const o = `${P}-orphan${width}`, left = `l3ft-${P}-${width}-Rt5`;
  const leave = async () => {
    const cur = (await definitions()) ?? "";
    await applyConfig({ "secrets.yaml": `${cur}${o}: {}\n` }, `secrets browser check ${P}: ${o}`);
    await api("PUT", `/v1/secrets/${o}`, { value: left });
    await applyConfig({ "secrets.yaml": cur || null }, `secrets browser check ${P}: ${o} undefined`);
  };
  const orphan = () => api("GET", "/v1/secrets").then((l) => l.find((x) => x.name === o));
  const opane = page.getByRole("region", { name: `Secret: ${o}` });
  await leave();
  const link = page.getByRole("navigation", { name: "Secrets", exact: true }).getByRole("link", { name: new RegExp(o) });
  // It is listed as defined, then as set, before the merge that undefines it arrives.
  const notDefined = await link.filter({ hasText: "Not defined" }).waitFor({ timeout: 10000 }).then(() => true, () => false);
  check("a value with no definition is listed as such", notDefined && (await orphan()).defined === false);
  await link.click();
  await opane.getByRole("group", { name: `Stored value of ${o}` }).waitFor({ timeout: 10000 });
  check("its pane only clears it", (await opane.locator(".secret-set, .secret-reveal, .secret-actions").count()) === 0 && (await leaks(s, left)).length === 0);
  check("no horizontal scroll on it", await noHorizontalScroll(page));
  await shot(page, `secrets-orphan-${width}`);
  await opane.getByRole("button", { name: "Clear value" }).click();
  await main.getByText(`Cleared the value of ${o}.`).waitFor({ timeout: 10000 });
  check("clearing it takes it off the list", !(await orphan()) && (await link.count()) === 0);

  const make = async () => {
    await page.goto(`${BASE}/secrets?new=1`);
    await f.getByLabel("Name", { exact: true }).fill(o);
    await f.getByLabel("Add to Reveal").selectOption(`member:${BOSS}`);
    await f.getByRole("button", { name: "Create and apply" }).click();
    await f.getByRole("group", { name: `A value is already stored under ${o}` }).waitFor({ timeout: 10000 });
  };
  await leave();
  await make();
  await shot(page, `secrets-stored-${width}`);
  check("New secret on its name says so and creates nothing", (await f.getByRole("alert").innerText()).includes("nothing is created") && !(await orphan()).defined);
  await f.getByRole("button", { name: "Create and apply" }).click();
  await f.getByRole("button", { name: "Create and apply" }).and(page.locator(":enabled")).waitFor({ timeout: 10000 });
  check("nor on a second try with no choice", !(await orphan()).defined && (await orphan()).set);
  await f.getByLabel("Clear it").check();
  await f.getByRole("button", { name: "Create and apply" }).click();
  await main.getByText(`Created ${o}.`).waitFor({ timeout: 10000 });
  check("Clear: the new secret has no value", (await orphan()).defined && !(await orphan()).set);
  await applyConfig({ "secrets.yaml": null }, `secrets browser check ${P}: no file`);
  await leave();
  await make();
  await f.getByLabel("Keep it").check();
  await f.getByRole("button", { name: "Create and apply" }).click();
  await main.getByText(`Created ${o}. It has the value stored before.`).waitFor({ timeout: 10000 });
  check("Keep: the new secret has the old value", (await api("GET", "/v1/secrets")).some((x) => x.name === o && x.defined && x.set));
  // Removed with "Also clear" unticked: the page says the value stays.
  await opane.getByRole("button", { name: "Remove definition" }).click();
  await opane.getByLabel(/Also clear/).uncheck();
  await opane.getByRole("button", { name: "Remove and apply" }).click();
  await main.getByText(`Removed ${o}. Its value is still stored, listed as not defined.`).waitFor({ timeout: 10000 });
  await api("DELETE", `/v1/secrets/${o}`);

  // The server only lets it be proposed (403 on the merge): the page says so and sends no value.
  const q = `${P}-ask${width}`, unsent = `uns3nt-${P}-${width}`;
  await page.goto(`${BASE}/secrets?new=1`);
  await f.getByLabel("Name", { exact: true }).fill(q);
  await f.locator(".secret-input").fill(unsent);
  await page.route("**/v1/config/drafts/*/merge", (r) => r.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ title: "not permitted" }) }), { times: 1 });
  await f.getByRole("button", { name: "Create and apply" }).click();
  await main.getByText("Proposed: admins see it in Needs me. No value was set").waitFor({ timeout: 10000 });
  const asked = await openDraft(`New secret ${q}`);
  check("a merge refused with 403 is said to be proposed, with no value sent", !!asked && !(await api("GET", "/v1/secrets")).some((x) => x.name === q) && (await leaks(s, unsent)).length === 0);
  if (asked) await api("POST", `/v1/config/drafts/${asked.id}/close`, {}).catch(() => {});
  check("no horizontal scroll", await noHorizontalScroll(page));
  check("no page errors", s.errors.length === 0, s.errors);
  await ctx.close();
}

/** What clearing breaks: named to an admin, in general words to an edit holder, and in the remove form. */
async function runConnections(browser, width) {
  row = `${width} connections`;
  const n = nameFor(width), db = `${P}-db${width}`;
  await applyConfig({ [`databases/${db}.yaml`]: `engine: postgres\nconnection: { host: 127.0.0.1, database: none, admin_user: mue, admin_secret: ${n} }\nroles:\n  read: { access: read, members: [member:${BOSS}] }\n` }, `secrets browser check ${P}: ${db}`);
  try {
    for (const [who, words] of [[BOSS, `Connections that use it can stop working: database ${db}.`], [KEEPER, "If a database, email, Slack or sign-in connection uses it"]]) {
      const ctx = await signIn(browser, who, width);
      const s = await open(ctx, `?secret=${n}`);
      s.dismiss = true;
      const pane = s.page.getByRole("region", { name: `Secret: ${n}` });
      await pane.getByRole("button", { name: "Clear value" }).click();
      await s.page.waitForTimeout(300);
      check(`Clear warns ${who === BOSS ? "an admin by name" : "an edit holder in general"}`, s.dialogs.at(-1)?.includes(words), s.dialogs);
      if (who === BOSS) {
        await pane.getByRole("button", { name: "Remove definition" }).click();
        check("so does the remove form", (await pane.getByRole("group", { name: `Remove ${n}` }).innerText()).includes(words));
      } else check("and does not name it to them", !s.dialogs.join().includes(db));
      check("no page errors", s.errors.length === 0, s.errors);
      await ctx.close();
    }
  } finally {
    await applyConfig({ [`databases/${db}.yaml`]: null }, `secrets browser check ${P}: ${db} removed`);
  }
}

async function run(browser, width) {
  const name = nameFor(width);
  const value = `v4lue-${P}-${width}-Zq9`;
  const rotated = `r0tated-${P}-${width}-Xk2`;
  const pane = (s, n = name) => s.page.getByRole("region", { name: `Secret: ${n}` });
  const facts = (s, n) => pane(s, n).locator(".secret-facts").innerText();
  const version = async (n) => (await api("GET", "/v1/secrets").then((l) => l.find((x) => x.name === n)))?.version ?? null;

  row = `${width} outsider`;
  {
    const ctx = await signIn(browser, OUTSIDER, width);
    const s = await open(ctx, "");
    check("the explorer lists none of the run's secrets", !(await explorerSecrets(s)).some((n) => n.startsWith(P)));
    await s.page.goto(`${BASE}/config?secret=${name}`);
    await pane(s).getByText(`No secret named ${name} that you hold a grant on.`).waitFor({ timeout: 10000 });
    check("the secret's URL says there is no such secret for them", true);
    check("no Set or Reveal is offered", (await s.page.locator(".secret-set, .secret-reveal").count()) === 0);
    check("the server refuses their set (403)", (await asViewer(s, "PUT", `/v1/secrets/${name}`, { value: "nope" })) === 403);
    check("the server refuses their reveal (403)", (await asViewer(s, "POST", `/v1/secrets/${name}/reveal`)) === 403);
    check("the server refuses their clear and history (403)", (await asViewer(s, "DELETE", `/v1/secrets/${name}`)) === 403 && (await s.page.evaluate(async (p) => (await fetch(p)).status, `/v1/secrets/${name}/events`)) === 403);
    await s.page.goto(`${BASE}/secrets?new=1`);
    await s.page.locator(".secrets-page h1").waitFor({ timeout: 10000 });
    await s.page.getByText("No secrets you hold a grant on.").waitFor({ timeout: 10000 });
    check("the Secrets page offers them no new secret", (await s.page.getByRole("form").count()) === 0 && (await s.page.getByRole("link", { name: "New secret" }).count()) === 0);
    check("no page errors", s.errors.length === 0, s.errors);
    await ctx.close();
  }

  row = `${width} editor`;
  {
    const ctx = await signIn(browser, KEEPER, width);
    const s = await open(ctx, "");
    check("the explorer lists the secret", (await explorerSecrets(s)).includes(name));
    await s.page.getByRole("region", { name: "Secrets" }).getByRole("button", { name: new RegExp(name) }).click();
    await pane(s).locator(".secret-panel").waitFor({ timeout: 10000 });
    check("the URL names the secret", new URL(s.page.url()).searchParams.get("secret") === name);
    check("the grants are listed", (await pane(s).locator(".secret-grants").innerText()).includes(`member:${READER}`));
    const form = s.page.getByRole("form", { name: `Set ${name}` });
    check("Set the value is offered", await form.isVisible());
    check("Reveal is not offered", (await s.page.locator(".secret-reveal").count()) === 0);
    check("Set value is disabled while the box is empty", await form.getByRole("button", { name: "Set value" }).isDisabled());
    await form.locator("textarea").fill(`${value}\n`);
    check("the box is masked", (await form.locator("textarea").evaluate((t) => getComputedStyle(t).getPropertyValue("-webkit-text-security"))) === "disc");
    await form.getByRole("button", { name: "Set value" }).click();
    await pane(s).getByText(`Saved ${name} v1.`).waitFor({ timeout: 10000 });
    check("saving clears the box", (await form.locator("textarea").inputValue()) === "");
    check("the pane shows v1", (await pane(s).locator(".secret-facts").innerText()).includes("v1"));
    check("the value is nowhere on the page", (await leaks(s, value)).length === 0, await leaks(s, value));
    const stored = await api("GET", "/v1/secrets").then((l) => l.find((x) => x.name === name));
    check("the server holds v1, no value in the list", stored?.version === 1 && !JSON.stringify(stored).includes(value));
    await shot(s.page, `secrets-set-${width}`);
    // Rotate: asks first; cancelling keeps v1.
    await form.locator("textarea").fill(rotated);
    s.dismiss = true;
    await form.getByRole("button", { name: "Rotate" }).click();
    await s.page.waitForTimeout(300);
    check("Rotate asks first", s.dialogs.some((d) => d.startsWith(`Rotate ${name}?`)), s.dialogs);
    check("cancelling keeps v1", (await api("GET", "/v1/secrets").then((l) => l.find((x) => x.name === name)))?.version === 1);
    s.dismiss = false;
    await form.getByRole("button", { name: "Rotate" }).click();
    await pane(s).getByText(`Saved ${name} v2.`).waitFor({ timeout: 10000 });
    check("rotating saves v2 and clears the box", (await form.locator("textarea").inputValue()) === "");
    check("the rotated value is nowhere on the page", (await leaks(s, rotated)).length === 0, await leaks(s, rotated));
    check("the server refuses their reveal (403)", (await asViewer(s, "POST", `/v1/secrets/${name}/reveal`)) === 403);
    check("no horizontal scroll", await noHorizontalScroll(s.page));
    check("no page errors", s.errors.length === 0, s.errors);
    await ctx.close();
  }

  row = `${width} use-only`;
  {
    const ctx = await signIn(browser, RUNNER, width);
    const s = await open(ctx, `?secret=${name}`);
    await pane(s).locator(".secret-panel").waitFor({ timeout: 10000 });
    check("sees the secret and its grants", (await pane(s).locator(".secret-grants").innerText()).includes(`member:${RUNNER}`));
    check("no Set or Reveal is offered", (await s.page.locator(".secret-set, .secret-reveal").count()) === 0);
    check("says they may not set or reveal it", await pane(s).getByText("You may not set or reveal this secret.").isVisible());
    check("the server refuses their set (403)", (await asViewer(s, "PUT", `/v1/secrets/${name}`, { value: "nope" })) === 403);
    check("the server refuses their reveal (403)", (await asViewer(s, "POST", `/v1/secrets/${name}/reveal`)) === 403);
    check("no page errors", s.errors.length === 0, s.errors);
    await ctx.close();
  }

  row = `${width} reveal holder`;
  {
    const ctx = await signIn(browser, READER, width);
    const s = await open(ctx, `?secret=${name}`);
    await pane(s).locator(".secret-panel").waitFor({ timeout: 10000 });
    const reveal = pane(s).getByRole("button", { name: "Reveal value" });
    check("Reveal is offered", await reveal.isVisible());
    check("Set is not offered", (await s.page.locator(".secret-set").count()) === 0);
    check("the pane says what a reveal records", (await pane(s).locator(".secret-reveal").innerText()).includes("secret.revealed"));
    check("nothing is on the page before a reveal", (await leaks(s, rotated)).length === 0);
    s.dismiss = true;
    await reveal.click();
    await s.page.waitForTimeout(300);
    check("Reveal asks first, and cancelling shows nothing", s.dialogs.some((d) => d.startsWith(`Reveal the value of ${name}?`)) && (await leaks(s, rotated)).length === 0);
    s.dismiss = false;
    await reveal.click();
    const shown = pane(s).getByLabel(`Value of ${name}`);
    await shown.waitFor({ state: "visible", timeout: 10000 });
    check("the revealed value is the current one", (await shown.innerText()) === rotated);
    check("only as text: no URL, attribute, storage or console", (await leaks(s, rotated, { textToo: false })).length === 0, await leaks(s, rotated, { textToo: false }));
    await shot(s.page, `secrets-revealed-${width}`);
    await pane(s).getByRole("button", { name: "Hide" }).click();
    check("Hide wipes it", (await leaks(s, rotated)).length === 0 && !(await shown.isVisible()));
    await reveal.click();
    await shown.waitFor({ state: "visible", timeout: 10000 });
    // Leave the secret inside the app, then come back with the browser's Back: nothing is restored.
    await s.page.evaluate(() => { history.pushState(null, "", "/queue"); dispatchEvent(new PopStateEvent("popstate")); });
    await s.page.waitForURL(/\/queue$/);
    await s.page.waitForTimeout(300);
    check("leaving the page wipes it", (await leaks(s, rotated)).length === 0);
    await s.page.goBack();
    await pane(s).locator(".secret-panel").waitFor({ timeout: 10000 });
    check("coming back shows it hidden again", (await leaks(s, rotated)).length === 0 && (await reveal.isVisible()));
    check("the server refuses their set (403)", (await asViewer(s, "PUT", `/v1/secrets/${name}`, { value: "nope" })) === 403);
    check("no horizontal scroll", await noHorizontalScroll(s.page));
    check("no page errors", s.errors.length === 0, s.errors);
    await ctx.close();
  }

  row = `${width} stale pane`;
  {
    const n = staleFor(width);
    const ctx = await signIn(browser, KEEPER, width);
    // No live sync for this pane: it keeps showing what it loaded.
    await ctx.routeWebSocket(/\/v1\/sync/, () => {});
    const s = await open(ctx, `?secret=${n}`);
    await pane(s, n).locator(".secret-panel").waitFor({ timeout: 10000 });
    check("starts at Not set", (await facts(s, n)).includes("Not set"));
    await api("PUT", `/v1/secrets/${n}`, { value: `outside-${P}-${width}` });
    await s.page.waitForTimeout(1000);
    check("without sync the pane still says Not set", (await facts(s, n)).includes("Not set"));
    const form = s.page.getByRole("form", { name: `Set ${n}` });
    await form.locator("textarea").fill(`mine-${P}-${width}`);
    s.dismiss = true;
    await form.getByRole("button", { name: "Set value" }).click();
    await pane(s, n).getByRole("button", { name: "Rotate" }).waitFor({ timeout: 10000 });
    check("a set over a value set elsewhere asks to rotate", s.dialogs.some((d) => d.startsWith(`Rotate ${n}?`)), s.dialogs);
    check("cancelling keeps the value set elsewhere (v1)", (await version(n)) === 1);
    check("the pane now shows v1", (await facts(s, n)).includes("v1"));
    check("no page errors", s.errors.length === 0, s.errors);
    await ctx.close();
  }

  row = `${width} live pane`;
  {
    const n = liveFor(width);
    const v = `l1ve-${P}-${width}-Qm4`;
    const ctx = await signIn(browser, KEEPER, width);
    const s = await open(ctx, `?secret=${n}`);
    await pane(s, n).locator(".secret-panel").waitFor({ timeout: 10000 });
    check("starts at Not set, no Reveal", (await facts(s, n)).includes("Not set") && (await s.page.locator(".secret-reveal").count()) === 0);
    await api("PUT", `/v1/secrets/${n}`, { value: v });
    const reveal = pane(s, n).getByRole("button", { name: "Reveal value" });
    await reveal.waitFor({ timeout: 10000 }).catch(() => {});
    check("a set elsewhere updates the open pane to v1 with Reveal", (await facts(s, n)).includes("v1") && (await reveal.isVisible()));
    const form = s.page.getByRole("form", { name: `Set ${n}` });
    await form.locator("textarea").fill(`n0pe-${P}`);
    s.dismiss = true;
    await form.getByRole("button", { name: "Rotate" }).click();
    await s.page.waitForTimeout(300);
    check("a submit then asks to rotate, and cancelling keeps v1", s.dialogs.some((d) => d.startsWith(`Rotate ${n}?`)) && (await version(n)) === 1);
    await form.locator("textarea").fill("");
    s.dismiss = false;
    // Losing the reveal grant while the value is shown wipes it; a regrant offers Reveal again, nothing shown.
    await reveal.click();
    const shown = pane(s, n).getByLabel(`Value of ${n}`);
    await shown.waitFor({ state: "visible", timeout: 10000 });
    const pre = await shown.elementHandle();
    await setRevealGrant(n, "");
    await s.page.locator(".secret-reveal").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
    check("losing reveal removes the Reveal section", (await s.page.locator(".secret-reveal").count()) === 0);
    check("and wipes the value, even from its detached node", (await leaks(s, v)).length === 0 && (await pre.evaluate((el) => el.textContent)) === "");
    await setRevealGrant(n, `member:${KEEPER}`);
    await reveal.waitFor({ timeout: 10000 }).catch(() => {});
    check("a regrant offers Reveal value again", await reveal.isVisible());
    check("with the value hidden and empty", (await shown.isHidden()) && (await shown.evaluate((el) => el.textContent)) === "" && (await pane(s, n).getByRole("button", { name: "Hide" }).count()) === 0);
    // A reveal that answers after leaving the secret writes nothing.
    await s.page.route("**/v1/secrets/*/reveal", async (r) => { await new Promise((ok) => setTimeout(ok, 1200)); await r.continue().catch(() => {}); });
    const late = await shown.elementHandle();
    await reveal.click();
    await s.page.evaluate(() => { history.pushState(null, "", "/queue"); dispatchEvent(new PopStateEvent("popstate")); });
    await s.page.waitForURL(/\/queue$/);
    await s.page.waitForTimeout(2000);
    check("a late reveal after leaving writes into no node", (await leaks(s, v)).length === 0 && (await late.evaluate((el) => el.textContent)) === "");
    check("no page errors", s.errors.length === 0, s.errors);
    await ctx.close();
  }
}

const browser = await chromium.launch({ executablePath: CHROMIUM });
try {
  await seedPeople();
  for (const w of WIDTHS) await runAdmin(browser, w);
  await seedSecrets();
  for (const w of WIDTHS) { await run(browser, w); await runConnections(browser, w); }
} catch (e) {
  check("the run finished", false, e.message);
} finally {
  await cleanup();
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
