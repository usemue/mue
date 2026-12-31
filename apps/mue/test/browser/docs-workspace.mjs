// Docs, slice 1 v2 (step 8): the library and the workspace over the Docs session, in a real browser, at 1440, 1024, 768
// and 390. Every wait is on the page's own state: the workspace root's `data-status` / `data-loaded` / `data-lock`
// (the session's, never a settle sleep), or what the server stores.
//
// Rows (a growing suite; each a named regression):
//   L1 the library lists a seeded document under its tag and opens it;
//   W1 typing in the canvas saves the page (data-status saved; the server holds the text);
//   W2 a title typed in the header and committed with Enter is the document's title;
//   W3 a tag added in the header is the document's tag;
//   W4 Add page makes a single file a multi-page document, the new page in the rail;
//   W5 Raw edits the file, front matter included, and saves;
//   W6 History lists the page's revisions;
//   W7 a New document is made by its first save and the URL names its ID;
//   W8 Delete document asks first, then goes back to the library, which says so.
//   R-* PR #261 fix round 1: F5 a change during the opening read, F6 New's Raw, F7 a plain index.md's leave, F8 an
//       unreadable receipt, F9 Details (owner and reader), F11 a deleted document's kept draft and its three actions.
//   R2-1-* PR #261 fix round 2, #1: a live read of a page visited earlier is shown when it is opened again (and the
//       open page's control).
//   R3-2-* PR #261 fix round 3, #2: a file with no ID (front matter that does not parse) opens read-only with its text,
//       in the canvas and in Raw, and nothing is written (and a valid file's control).
//   R4-1 PR #261 fix round 4, #1: a learnings/ note (edit, no restructure) is deleted from the workspace; D2 holds every
//       live read so the stale delete is refused deterministically, with a caught-up control (#2).
//
// A Playwright script, not run by `bun test`; run it with test/browser/run.sh docs-workspace against a throwaway server.
//   MUE_BASE MUE_TOKEN MUE_PLAYWRIGHT [MUE_CHROMIUM] [MUE_WIDTHS=1440,1024,768,390] [MUE_SHOTS]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`docs-workspace.mjs needs ${missing.join(", ")}.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,1024,768,390").split(",").map(Number);
const SHOTS = process.env.MUE_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const api = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status} ${text}`), { status: r.status });
  return text ? JSON.parse(text) : {};
};
const read = (path) => api("GET", `/v1/docs/file?path=${encodeURIComponent(path)}`);
const document = (q) => api("GET", `/v1/docs/document?${new URLSearchParams(q)}`);

const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};
/** Wait until `fn` holds, polling what the server or the page says (never a fixed sleep). */
async function until(fn, timeout = 15000) {
  const end = Date.now() + timeout;
  for (;;) {
    try { if (await fn()) return true; } catch { /* not yet */ }
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const P = `dw${Date.now().toString(36)}`;
// The owner run.sh starts the server with (dev --owner ci).
const me = process.env.MUE_HANDLE ?? "ci";

async function signIn(browser, width) {
  const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle: me });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.close();
  return ctx;
}
const ws = (page) => page.locator(".docs-workspace-root");
const loaded = (page) => ws(page).and(page.locator("[data-loaded='1']")).waitFor({ timeout: 15000 });
const saved = (page) => until(async () => (await ws(page).getAttribute("data-status")) === "saved" || (await ws(page).getAttribute("data-status")) === "clean");

async function run(browser, width) {
  const ctx = await signIn(browser, width);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  // A 404 or 409 the page asked for (a read after a deletion, a refused save) is the browser's note, not a page error.
  page.on("console", (m) => { if (m.type() === "error" && !/status of 40[49]/.test(m.text())) errors.push(`console: ${m.text()}`); });
  globalThis.__page = page;
  page.on("dialog", (d) => d.accept().catch(() => {}));
  const path = `docs/${P}-w${width}.md`;
  const made = await api("PUT", "/v1/docs/file", { path, text: `---\ntitle: Plan ${width}\ntags:\n  - ${P}\n---\nFirst paragraph.\n`, base_rev: null });

  row = `L1@${width}`;
  await page.goto(`${BASE}/docs`);
  const link = page.locator(".doc-row", { hasText: `Plan ${width}` });
  check("the library lists the document", await link.first().waitFor({ timeout: 15000 }).then(() => true, () => false));
  await link.first().click();
  await loaded(page);
  check("it opens in the workspace", (await page.locator(".doc-canvas").innerText()).includes("First paragraph."));

  row = `W1@${width}`;
  await page.locator(".doc-canvas p", { hasText: "First paragraph." }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Typed here.");
  check("data-status reaches saved", await saved(page));
  check("the server holds the text", await until(async () => (await read(path)).text.includes("First paragraph. Typed here.")));

  row = `W2@${width}`;
  const title = page.locator("input.doc-title");
  await title.fill(`Plan ${width} retitled`);
  await title.press("Enter");
  check("the title is the document's", await until(async () => (await read(path)).text.includes(`title: Plan ${width} retitled`)));

  row = `W3@${width}`;
  await page.locator("button.add-tag").click();
  await page.locator(".tag-editor input").fill(`${P}-extra`);
  await page.locator(".tag-editor input").press("Enter");
  check("the tag is the document's", await until(async () => (await read(path)).text.includes(`- ${P}-extra`)));

  row = `W4@${width}`;
  // Under 760 px of page the rail folds into "Pages ▾".
  if (!(await page.locator("button.add-page").isVisible())) await page.locator(".pages-toggle").click();
  await page.locator("button.add-page").click();
  await page.locator(".page-new-form input").fill("Second page");
  await page.locator(".page-new-form input").press("Enter");
  const folder = path.slice(0, -3);
  check("the document became multi-page", await until(async () => (await document({ id: made.id })).folder === folder));
  // In the tree (the rail overlay closes after adding under 760 px).
  check("the new page is in the rail", await page.locator(".page-tree .page-link", { hasText: "Second page" }).waitFor({ state: "attached", timeout: 15000 }).then(() => true, () => false));

  row = `W5@${width}`;
  await page.locator("button", { hasText: /^Raw$/ }).click();
  const raw = page.locator("#raw-text");
  await raw.waitFor();
  const text = await raw.inputValue();
  await raw.fill(`${text.trimEnd()}\n\nFrom Raw.\n`);
  await raw.blur();
  check("Raw saves the file", await until(async () => (await document({ id: made.id })).pages.some((p) => p.text?.includes("From Raw."))));
  await page.locator("button", { hasText: "Back to the page" }).click();

  row = `W6@${width}`;
  await page.locator("[aria-label='Document actions']").click();
  await page.locator(".menu-body button", { hasText: /^History$/ }).click();
  check("History lists revisions", await page.locator(".document-history-row").first().waitFor({ timeout: 15000 }).then(() => true, () => false));
  await page.locator(".back-to-page").click();

  row = `W8@${width}`;
  await page.locator("[aria-label='Document actions']").click();
  await page.locator(".menu-body button", { hasText: "Delete document" }).click();
  await page.locator(".confirm-row button.danger").click();
  check("back in the library, which says so", await page.locator(".ok[role=status]", { hasText: `Deleted Plan ${width} retitled.` }).waitFor({ timeout: 15000 }).then(() => true, () => false));
  check("the server no longer has it", await until(async () => (await document({ id: made.id }).then(() => false, (e) => e.status === 404))));

  row = `W7@${width}`;
  await page.goto(`${BASE}/docs?new=doc`);
  await loaded(page);
  await page.locator("input.doc-title").fill(`New ${P} ${width}`);
  await page.locator("input.doc-title").press("Enter");
  await page.locator(".doc-canvas").click();
  await page.keyboard.type("Body of the new document.");
  await page.keyboard.press("Control+s");
  check("the URL names its ID", await until(async () => /[?&]id=doc_/.test(page.url())));
  const id = new URL(page.url()).searchParams.get("id");
  check("the server holds it", await until(async () => (await document({ id })).pages.some((p) => p.text?.includes("Body of the new document.")) || (await document({ id })).text?.includes("Body of the new document.")));

  if (SHOTS) await page.screenshot({ path: `${SHOTS}/workspace-${width}.png`, fullPage: true });
  await bRows(page, width);
  row = `errors@${width}`;
  check("no page errors", errors.length === 0, errors.slice(0, 3));
  await ctx.close();
}

// ---- B rows (plan r4, step 8): what a live read, a fast keystroke, another writer and leaving must not break ----
const put = (path, text, base_rev) => api("PUT", "/v1/docs/file", { path, text, base_rev });
const pagesOf = async (id) => (await document({ id })).pages;
async function openDoc(page, id, file) {
  await page.goto(`${BASE}/docs?id=${encodeURIComponent(id)}${file ? `&file=${encodeURIComponent(file)}` : ""}`);
  await loaded(page);
}
/** Another writer edits a file (this session never sent it): the page reads it on the content event. */
async function theirs(path, fn) {
  const cur = await read(path);
  return put(path, fn(cur.text), `r${cur.rev}`);
}
async function bRows(page, width) {
  const folderDoc = async (name) => {
    const d = await api("PUT", "/v1/docs/file", { path: `docs/${P}-${name}-w${width}.md`, text: `---\ntitle: ${name} ${width}\n---\nOne.\n`, base_rev: null });
    await api("POST", "/v1/docs/pages", { id: d.id, op: { kind: "add", title: "Two" }, bases: { [`${P}-${name}-w${width}.md`]: d.rev } });
    return { id: d.id, folder: `docs/${P}-${name}-w${width}` };
  };

  row = `B-panels-survive-read@${width}`;
  {
    const d = await folderDoc("panels");
    await openDoc(page, d.id, `${P}-panels-w${width}.md`);
    await page.locator("button", { hasText: /^Raw$/ }).click();
    await page.locator("#raw-text").waitFor();
    await theirs(`${d.folder}/${P}-panels-w${width}.md`, (t) => `${t}Theirs, read live.\n`);
    check("Raw takes the read and stays open", await until(async () => (await page.locator("#raw-text").inputValue()).includes("Theirs, read live.")));
    check("Raw is still open", await page.locator("#raw-text").isVisible());
    await page.locator("button", { hasText: "Back to the page" }).click();
  }

  row = `B-menu-survives-read@${width}`;
  {
    const d = await folderDoc("menu");
    await openDoc(page, d.id, `${P}-menu-w${width}.md`);
    if (!(await page.locator(".page-tree").isVisible())) await page.locator(".pages-toggle").click();
    await page.locator("[aria-label^='Page actions for']").first().click();
    await page.locator(".menu-body").first().waitFor();
    await theirs(`${d.folder}/two.md`, (t) => `${t}Theirs.\n`);
    check("the read lands", await until(async () => (await pagesOf(d.id)).some((p) => p.text?.includes("Theirs."))) && await until(async () => (await page.locator(".docs-workspace-root").getAttribute("data-status")) !== "saving"));
    check("the page menu is still open", await page.locator(".menu-body").first().isVisible());
    await page.keyboard.press("Escape");
  }

  row = `B-rename-survives-read@${width}`;
  {
    const d = await folderDoc("rename");
    await openDoc(page, d.id, `${P}-rename-w${width}.md`);
    if (!(await page.locator(".page-tree").isVisible())) await page.locator(".pages-toggle").click();
    await page.locator("[aria-label^='Page actions for Two']").click();
    await page.locator(".menu-body button:visible", { hasText: "Rename" }).click();
    const input = page.locator(".page-rename-form input");
    await input.waitFor();
    await input.fill("Renamed under");
    await theirs(`${d.folder}/${P}-rename-w${width}.md`, (t) => `${t}Theirs.\n`);
    await until(async () => (await read(`${d.folder}/${P}-rename-w${width}.md`)).text.includes("Theirs."));
    check("the rename input survives the read, its text kept", (await input.isVisible()) && (await input.inputValue()) === "Renamed under");
    await input.press("Enter");
    check("Enter renames the page", await until(async () => (await read(`${d.folder}/two.md`)).text.includes("title: Renamed under")));
  }

  row = `B-type-after-title-blur@${width}`;
  for (const kind of ["single", "new"]) {
    let id = null, path = `docs/${P}-blur-w${width}.md`;
    if (kind === "single") { id = (await api("PUT", "/v1/docs/file", { path, text: "---\ntitle: Blur\n---\nStart.\n", base_rev: null })).id; await openDoc(page, id); }
    else { await page.goto(`${BASE}/docs?new=doc`); await loaded(page); }
    const title = page.locator("input.doc-title");
    await title.fill(`Blurred ${kind} ${width}`);
    // Blur the title by clicking the canvas, and type at once (within 50 ms).
    await page.locator(".doc-canvas").click();
    await page.keyboard.type(" Typed at once.", { delay: 0 });
    await page.keyboard.press("Control+s");
    if (kind === "new") { await until(async () => /[?&]id=doc_/.test(page.url())); id = new URL(page.url()).searchParams.get("id"); }
    const text = async () => { const d = await document({ id }); return d.text + (d.pages ?? []).map((p) => p.text ?? "").join(""); };
    const ok = await until(async () => { const t = await text(); return t.includes(`title: Blurred ${kind} ${width}`) && t.includes("Typed at once."); });
    check(`${kind}: both the title and the typed text are saved`, ok, ok ? undefined : { url: page.url(), stored: await text().catch((e) => String(e)) });
  }

  row = `B-two-new@${width}`;
  {
    const ids = [];
    for (const n of [1, 2]) {
      await page.goto(`${BASE}/docs?new=doc`);
      await loaded(page);
      await page.locator("input.doc-title").fill(`Two new ${n} ${P} ${width}`);
      await page.locator("input.doc-title").press("Enter");
      await page.locator(".doc-canvas").click();
      await page.keyboard.type(`New body ${n}.`);
      await page.keyboard.press("Control+s");
      await until(async () => /[?&]id=doc_/.test(page.url()));
      ids.push(new URL(page.url()).searchParams.get("id"));
    }
    check("two New documents are two documents", ids[0] && ids[1] && ids[0] !== ids[1], ids);
  }

  row = `B-convert-live-both-orders@${width}`;
  for (const dirty of [false, true]) {
    const path = `docs/${P}-conv${dirty ? "d" : "c"}-w${width}.md`;
    const d = await api("PUT", "/v1/docs/file", { path, text: "---\ntitle: Converted\n---\nBefore.\n", base_rev: null });
    await openDoc(page, d.id);
    if (dirty) { await page.locator(".doc-canvas p", { hasText: "Before." }).click(); await page.keyboard.press("End"); await page.keyboard.type(" Mine while converting."); }
    await api("POST", "/v1/docs/pages", { id: d.id, op: { kind: "add", title: "Theirs" }, bases: { [path.split("/").pop()]: d.rev } });
    check(`${dirty ? "dirty" : "clean"}: the workspace follows into the folder`, await page.locator(".page-tree .page-link", { hasText: "Theirs" }).waitFor({ state: "attached", timeout: 15000 }).then(() => true, () => false));
    if (dirty) {
      await page.keyboard.press("Control+s");
      check("dirty: the typed text lands on the first page", await until(async () => (await pagesOf(d.id)).some((p) => p.text?.includes("Mine while converting."))));
    }
  }

  row = `B-leave-flush-fails@${width}`;
  {
    const path = `docs/${P}-leave-w${width}.md`;
    const d = await api("PUT", "/v1/docs/file", { path, text: "---\ntitle: Leave fails\n---\nBefore.\n", base_rev: null });
    // Opened from the library (in-app), so leaving is the app's, not a page unload.
    await page.goto(`${BASE}/docs`);
    await page.locator(".doc-row", { hasText: "Leave fails" }).first().click();
    await loaded(page);
    await page.locator(".doc-canvas p", { hasText: "Before." }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Unsaved when it went.");
    // Another writer deletes it: leaving flushes, the save is refused, the Shell says so. The page's reads and saves are
    // held from before the deletion until it has left: a read that told it first would make the leave ask to discard the
    // text, and an autosave refused first would too.
    const reads = await holdAll(page, "GET", "/v1/docs/document"), saves = await holdAll(page, "PUT", "/v1/docs/file");
    let refused;
    try {
      await api("DELETE", `/v1/docs/file?path=${encodeURIComponent(path)}&base_rev=r${d.rev}`);
      await page.goBack();
      await page.locator(".docs-page.mode-library").waitFor({ timeout: 15000 });
      refused = page.waitForResponse((r) => r.request().method() === "PUT" && new URL(r.url()).pathname === "/v1/docs/file", { timeout: 15000 }).catch(() => null);
    } finally {
      await saves.release();
      await reads.release();
    }
    // The banner also shows while the save is in flight, so it is checked once the save is answered.
    const r = await refused;
    check("the save is refused (409)", r?.status() === 409, r?.status());
    check("the Shell names what was not saved", await page.locator(".docs-unsaved", { hasText: "Leave fails" }).waitFor({ timeout: 15000 }).then(() => true, () => false));
  }

  row = `B-back-forward-unload@${width}`;
  {
    const path = `docs/${P}-back-w${width}.md`;
    const d = await api("PUT", "/v1/docs/file", { path, text: "---\ntitle: Back\n---\nBefore.\n", base_rev: null });
    await page.goto(`${BASE}/docs`);
    await page.locator(".doc-row", { hasText: "Back" }).first().click();
    await loaded(page);
    await page.locator(".doc-canvas p", { hasText: "Before." }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Typed before Back.");
    await page.goBack();
    check("Back leaves, and the leave flushes the text", await until(async () => (await read(path)).text.includes("Typed before Back.")));
    await page.goForward();
    await loaded(page);
    check("Forward opens it again with the text", (await page.locator(".doc-canvas").innerText()).includes("Typed before Back."));
    await page.locator(".doc-canvas p", { hasText: "Typed before Back." }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" And before unload.");
    let unload = false;
    page.once("dialog", (dl) => { unload = dl.type() === "beforeunload"; dl.dismiss().catch(() => {}); });
    await page.close({ runBeforeUnload: true });
    check("unload with unsaved text asks first", await until(async () => unload, 5000));
  }
}

// ---- L rows (ported from slice 1): the library's facets, filters, no-match and search; and S rows: sizes ----
import YAML from "yaml";
const fm = (meta, b = "") => `---\n${meta}\n---\n${b}`;
const qs = (q) => new URLSearchParams(q).toString();
const applyConfig = async (files, title) => {
  const d = await api("POST", "/v1/config/drafts", { files, title });
  return api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });
};
const F = `docs/${P}`;
const PLAN = `${F}/plan`;
async function seedLibrary() {
  const cur = await api("GET", `/v1/config/file?${qs({ path: "taxonomy/tags.yaml" })}`).then((f) => f.text, (e) => (e.status === 404 ? null : Promise.reject(e)));
  const tags = cur ? YAML.parse(cur) ?? {} : {};
  // Maturity in its declared order (not A–Z); Project undeclared, so A–Z.
  tags.docs = { tags: [{ group: "maturity", values: ["draft", "review", "approved"] }] };
  await applyConfig({ "taxonomy/tags.yaml": YAML.stringify(tags) }, `docs-workspace ${P}`);
  const plan = await api("PUT", "/v1/docs/file", { path: `${PLAN}.md`, text: fm(`title: Plan ${P}\ntags:\n  - planner\n  - maturity:review\n  - project:${P}-spring`, "# Overview\n\nWe plant the orchard first.\n"), base_rev: null });
  const c = await api("POST", "/v1/docs/pages", { id: plan.id, op: { kind: "add", title: "Architecture" }, bases: { "plan.md": plan.rev } });
  await api("PUT", "/v1/docs/file", { path: `${PLAN}/architecture.md`, text: fm("title: Architecture", `Sensors report soil moisture ${P}quartz.\n`), base_rev: "HEAD" });
  await api("POST", "/v1/docs/pages", { id: plan.id, op: { kind: "add", title: "Data model", parent: "architecture.md" } });
  void c;
  for (const [slug, t] of [["draft-a", ["people", "maturity:draft", `project:${P}-spring`]], ["draft-b", ["maturity:draft", `project:${P}-compost`]], ["approved-a", ["garden", "maturity:approved", `project:${P}-seed`]], ["review-b", ["garden", "maturity:review", `project:${P}-compost`]]]) {
    await api("PUT", "/v1/docs/file", { path: `${F}/${slug}.md`, text: fm(`title: ${slug} ${P}\ntags:\n${t.map((x) => `  - ${x}`).join("\n")}`, `# ${slug}\n\nBody of ${slug}.\n`), base_rev: null });
  }
  // One with no maturity tag: Maturity's "Not set".
  await api("PUT", "/v1/docs/file", { path: `${F}/untagged.md`, text: fm(`title: untagged ${P}`, "No tags.\n"), base_rev: null });
  return plan.id;
}
const titles = (page) => page.locator(".doc-rows .doc-row-title").evaluateAll((els) => els.map((e) => e.firstChild.textContent.trim()));
const facetValues = (page, label) => page.locator(".facet", { has: page.locator(".facet-title", { hasText: new RegExp(`^${label}$`) }) }).locator(".facet-pick").evaluateAll((els) => els.map((e) => `${e.querySelector(".tag-pick-name").textContent} ${e.querySelector(".tag-count").textContent}`));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function library(browser) {
  const ctx = await signIn(browser, 1440);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  row = "L1"; // AND across groups, OR within one; counts follow the other groups
  await page.goto(`${BASE}/docs?${qs([["tag", "maturity:draft"], ["tag", "maturity:review"], ["tag", `project:${P}-spring`]])}`);
  const both = [`Plan ${P}`, `draft-a ${P}`].sort();
  check("drafts and reviews of the spring project", await until(async () => same((await titles(page)).sort(), both)), await titles(page));
  check("chips: Maturity draft or review and Project", (await page.locator(".facet-chips").innerText()).replace(/\s+/g, " ").includes(`Maturity draft or review and Project ${P}-spring`));
  check("status line", (await page.locator(".library-status").innerText()) === "2 documents.");
  const maturity = await facetValues(page, "Maturity");
  check("Maturity in its declared order, Not set last", maturity.map((v) => v.split(" ")[0]).join(",") === "draft,review,approved,Not", maturity);
  const projects = (await facetValues(page, "Project")).map((v) => v.split(" ")[0]).filter((v) => v.startsWith(P));
  check("Project values A–Z", projects.join(",") === [`${P}-compost`, `${P}-seed`, `${P}-spring`].join(","), projects);

  row = "L2"; // a press toggles a value; Back and Forward step through the filters
  await page.locator(".facet-pick", { hasText: "review" }).first().click();
  check("review off: drafts only", await until(async () => same(await titles(page), [`draft-a ${P}`])), await titles(page));
  await page.goBack();
  check("Back brings review back", await until(async () => (await titles(page)).length === 2 && new URL(page.url()).searchParams.getAll("tag").includes("maturity:review")));
  await page.goForward();
  check("Forward drops it again", await until(async () => (await titles(page)).length === 1));

  row = "L3"; // nothing matches: the sentence, the chips and Clear filters; no ways-out buttons
  await page.goto(`${BASE}/docs?${qs([["tag", "maturity:approved"], ["tag", `project:${P}-compost`]])}`);
  check("the sentence", await until(async () => (await page.locator(".facet-empty").innerText()).includes(`No documents match Maturity: approved and Project: ${P}-compost.`)));
  check("no Without … buttons", (await page.getByRole("button", { name: /^Without/ }).count()) === 0);
  check("chips and Clear filters stay", (await page.locator(".facet-chips .filter-chip").count()) === 2 && (await page.getByRole("button", { name: "Clear filters" }).count()) === 1);

  row = "L4"; // search over every page: the snippet names the page
  await page.goto(`${BASE}/docs?${qs({ q: `${P}quartz` })}`);
  check("one hit, the plan", await until(async () => same(await titles(page), [`Plan ${P}`])), await titles(page));
  check("its snippet names the page and marks the word", await until(async () => (await page.locator(".doc-row-page").first().innerText()) === "Architecture" && (await page.locator(".doc-row-snippet mark").first().innerText()).toLowerCase() === `${P}quartz`));
  check("no page errors", !errors.length, errors);
  await ctx.close();
}

async function sizes(browser, planId) {
  for (const width of WIDTHS) {
    row = `S@${width}`;
    const ctx = await signIn(browser, width);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${BASE}/docs?id=${encodeURIComponent(planId)}&file=architecture.md`);
    await loaded(page);
    const rail = await page.locator(".doc-rail").boundingBox();
    if (width >= 1024) check(`the rail is ${width > 1100 ? 240 : 200} px`, rail && Math.round(rail.width) === (width > 1100 ? 240 : 200), rail);
    else {
      check("the rail is folded", !rail);
      await page.locator(".pages-toggle").click();
      const opened = await page.locator(".doc-rail").boundingBox();
      check(width === 768 ? "Pages opens an overlay" : "Pages opens a bottom sheet", opened && (width === 768 ? opened.y < 300 : Math.round(opened.y + opened.height) >= 840), opened);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/S-pages-${width}.png` });
      await page.keyboard.press("Escape");
    }
    if (width === 1024 || width === 768) {
      await page.locator(".doc-canvas").click();
      check("the less used buttons fold into More formatting", await page.locator(".fb-more").isVisible() && !(await page.getByRole("button", { name: "Code block" }).first().isVisible()));
      await page.locator(".fb-more").click();
      check("More formatting lists them", (await page.locator(".fb-overflow .link").count()) === 6);
      await page.keyboard.press("Escape");
    }
    if (width === 390) {
      const bar = await page.locator(".format-bar").boundingBox();
      check("the formatting bar docks at the bottom", bar && Math.round(bar.y + bar.height) === 844, bar);
    }
    check("no horizontal page scroll", await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/S-doc-${width}.png` });
    await page.goto(`${BASE}/docs?${qs([["tag", `project:${P}-spring`]])}`);
    await page.locator(".doc-rows").first().waitFor({ timeout: 15000 });
    if (width === 390) {
      await page.locator(".filters-toggle").click();
      check("Filters opens a sheet with Show N documents", await page.getByRole("button", { name: "Show 2 documents" }).isVisible());
      await page.keyboard.press("Escape");
      check("Escape closes it", !(await page.locator(".facet-rail").isVisible()));
    } else check("the facet rail shows", await page.locator(".facet-rail").isVisible());
    check("no horizontal page scroll in the library", await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/S-library-${width}.png` });
    check("no page errors", !errors.length, errors);
    await ctx.close();
  }
}

// ---- M rows (rewritten for I5): every locking operation, its request held, with input made while it is in flight.
// The input is refused visibly (the canvas, the title and the tags are read-only, data-lock is set), and everything typed
// before the lock is in the flush: on the server before the operation's request leaves.
/** Hold the next `method` request to `pathname` until `release()`. */
async function hold(page, method, pathname) {
  let release, seen, used = false;
  const gate = new Promise((r) => (release = r)), arrived = new Promise((r) => (seen = r));
  await page.route((url) => url.pathname === pathname, async (route) => {
    if (used || route.request().method() !== method) return route.fallback();
    used = true;
    seen();
    await gate;
    return route.fallback();
  });
  return { arrived, release };
}
/** Hold every `method` request to `pathname` (not only the first) until `release()`, which lets them all go. */
async function holdAll(page, method, pathname) {
  let release;
  const gate = new Promise((r) => (release = r));
  const handler = async (route) => {
    if (route.request().method() !== method) return route.fallback();
    await gate;
    return route.fallback();
  };
  const match = (url) => url.pathname === pathname;
  await page.route(match, handler);
  return { release: async () => { release(); await page.unroute(match, handler); } };
}
/** The next DELETE of a document from the page, and its answer (null when none leaves in time). */
const nextDelete = (page) => page.waitForResponse((r) => r.request().method() === "DELETE" && new URL(r.url()).pathname === "/v1/docs/file", { timeout: 15000 }).catch(() => null);
const deleteDocument = async (page) => {
  await page.locator("[aria-label='Document actions']").click();
  await page.locator(".menu-body button:visible", { hasText: "Delete document" }).click();
  await page.locator(".confirm-row button.danger").click();
};
const gone = (path) => until(async () => read(path).then(() => false, (e) => e.status === 404));
async function matrix(browser) {
  const width = 1440;
  const ctx = await signIn(browser, width);
  const cases = [
    { key: "add", folder: false, req: ["POST", "/v1/docs/pages"], run: async (page) => { await page.locator("button.add-page").click(); await page.locator(".page-new-form input").fill("Added under lock"); await page.locator(".page-new-form input").press("Enter"); } },
    { key: "move", folder: true, req: ["POST", "/v1/docs/pages"], run: async (page) => { await page.locator("[aria-label^='Page actions for']").first().click(); await page.locator(".menu-body button:visible", { hasText: "Move down" }).click(); } },
    { key: "delete-page", folder: true, req: ["POST", "/v1/docs/pages"], run: async (page) => { await page.locator("[aria-label='Page actions for Two']").click(); await page.locator(".menu-body button:visible", { hasText: "Delete page" }).click(); await page.locator(".confirm-row button.danger").click(); } },
    { key: "restore", folder: false, req: ["POST", "/v1/docs/restore"], run: async (page) => { await page.locator("[aria-label='Document actions']").click(); await page.locator(".menu-body button:visible", { hasText: /^History$/ }).click(); await page.locator(".document-history-row button", { hasText: "Restore" }).last().click(); } },
    { key: "delete-document", folder: false, req: ["DELETE", "/v1/docs/file"], run: async (page) => { await page.locator("[aria-label='Document actions']").click(); await page.locator(".menu-body button:visible", { hasText: "Delete document" }).click(); await page.locator(".confirm-row button.danger").click(); } },
  ];
  for (const c of cases) {
    row = `M-${c.key}`;
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error" && !/status of 40[49]/.test(m.text())) errors.push(`console: ${m.text()}`); });
    try {
      const name = `${P}-m-${c.key}`;
      const d = await api("PUT", "/v1/docs/file", { path: `docs/${name}.md`, text: fm(`title: M ${c.key}`, "Alpha line.\n"), base_rev: null });
      // A second revision, so Restore has one to go back to.
      const d2 = await api("PUT", "/v1/docs/file", { path: `docs/${name}.md`, text: d.stored.replace("Alpha line.", "Alpha line, edited."), base_rev: `r${d.rev}` });
      if (c.folder) await api("POST", "/v1/docs/pages", { id: d.id, op: { kind: "add", title: "Two" }, bases: { [`${name}.md`]: d2.rev } });
      await openDoc(page, d.id, c.folder ? `${name}.md` : undefined);
      await page.locator(".doc-canvas p").first().click();
      await page.keyboard.press("End");
      await page.keyboard.type(" Typed before the lock.");
      const h = await hold(page, ...c.req);
      await c.run(page);
      await h.arrived;
      check("the lock shows", (await page.locator(".docs-workspace-root").getAttribute("data-lock")) === "sent");
      check("the text typed before it is on the server", await until(async () => { const x = await document({ id: d.id }); return (x.text + (x.pages ?? []).map((p) => p.text ?? "").join("")).includes("Typed before the lock."); }));
      const canvasText = await page.locator(".doc-canvas").innerText();
      check("the canvas is read-only", (await page.locator(".doc-canvas").getAttribute("contenteditable")) === "false");
      await page.locator(".doc-canvas").click({ force: true }).catch(() => {});
      await page.keyboard.type(" Under the lock.");
      check("input under the lock is refused", (await page.locator(".doc-canvas").innerText()) === canvasText);
      check("the title is read-only", (await page.locator("input.doc-title").getAttribute("readonly")) !== null);
      check("no tag can be added", !(await page.locator("button.add-tag").isVisible()));
      h.release();
      // A deleted document takes the root with it: no wait for it to come back.
      check("the operation answers and the lock goes", await until(async () => (await page.locator(".docs-workspace-root").getAttribute("data-lock", { timeout: 500 }).catch(() => "")) !== "sent"));
      check("no page errors", !errors.length, errors);
    } catch (e) {
      check("ran", false, String(e).slice(0, 300));
    }
    await page.close();
  }
  await ctx.close();
}

// ---- D rows (ported from the retired docs-delete-diff.mjs): Delete asks first and Cancel keeps it; a delete over a newer edit is
// refused; Compare shows what a revision did; a deleted document's URL keeps its History and Restore; a path that
// never existed is "Not found.".
async function deleteDiff(browser) {
  const ctx = await signIn(browser, 1440);
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept().catch(() => {}));
  const path = `docs/${P}-dd.md`;
  const d = await api("PUT", "/v1/docs/file", { path, text: fm("title: Delete diff", "One.\n"), base_rev: null });
  await api("PUT", "/v1/docs/file", { path, text: d.stored.replace("One.", "One, then two."), base_rev: `r${d.rev}` });

  row = "D1"; // Delete asks first; Cancel keeps it
  await openDoc(page, d.id);
  await page.locator("[aria-label='Document actions']").click();
  await page.locator(".menu-body button:visible", { hasText: "Delete document" }).click();
  check("it asks first", await page.locator(".confirm-row").isVisible());
  await page.locator(".confirm-row button", { hasText: "Cancel" }).click();
  check("Cancel keeps it", !(await page.locator(".confirm-row").isVisible()) && !!(await read(path)).text);

  row = "D2"; // a delete over a newer edit is refused, the document kept
  {
    // Every read of the document is held from before the other writer's edit until the delete settles: the delete
    // carries the base this page read, never one a live read refreshed meanwhile (PR #261 round 4, #2).
    const held = await holdAll(page, "GET", "/v1/docs/document");
    try {
      const newer = await theirs(path, (t) => `${t}A newer edit.\n`);
      const answered = nextDelete(page);
      await deleteDocument(page);
      const r = await answered;
      const base = r && JSON.parse(r.request().postData() ?? "{}").bases?.[path.split("/").pop()];
      check("the delete carries the older base", typeof base === "number" && base < newer.rev, { base, newer: newer.rev });
      check("it is refused (409)", r?.status() === 409, r?.status());
      check("the refusal shows", await page.locator(".error[role=alert]").first().waitFor({ timeout: 15000 }).then(() => true, () => false));
      const now = await read(path);
      check("the document is kept unchanged", now.text.includes("A newer edit.") && now.rev === newer.rev);
    } finally {
      await held.release();
    }
  }

  row = "D2-caught-up"; // control: once the newer edit is read, the delete carries it and deletes the file
  {
    const cpath = `docs/${P}-dd-caught.md`;
    const c = await api("PUT", "/v1/docs/file", { path: cpath, text: fm("title: Caught up", "One.\n"), base_rev: null });
    await openDoc(page, c.id);
    const newer = await theirs(cpath, (t) => `${t}A newer edit.\n`);
    check("the newer edit is read", await until(async () => (await page.locator(".doc-canvas").innerText()).includes("A newer edit.")));
    const answered = nextDelete(page);
    await deleteDocument(page);
    const r = await answered;
    const base = r && JSON.parse(r.request().postData() ?? "{}").bases?.[cpath.split("/").pop()];
    check("the delete carries the newer base", typeof base === "number" && base >= newer.rev, { base, newer: newer.rev });
    check("it is deleted (200)", r?.status() === 200, r?.status());
    check("the file is gone", await gone(cpath));
  }

  row = "D3"; // Compare shows what a revision did
  await openDoc(page, d.id);
  await page.locator("[aria-label='Document actions']").click();
  await page.locator(".menu-body button:visible", { hasText: /^History$/ }).click();
  await page.locator(".document-history-row button", { hasText: "Changes" }).first().click();
  check("a diff shows", await page.locator(".document-compare, .hunk-table, table").first().waitFor({ timeout: 15000 }).then(() => true, () => false));

  row = "D4"; // a deleted document's URL keeps its History, and Restore brings it back
  const cur = await read(path);
  await api("DELETE", `/v1/docs/file?path=${encodeURIComponent(path)}&base_rev=r${cur.rev}`);
  await page.goto(`${BASE}/docs?path=${encodeURIComponent(path)}`);
  check("shown deleted", await page.locator(".card h2", { hasText: "Deleted document" }).waitFor({ timeout: 15000 }).then(() => true, () => false));
  check("its History is listed", await page.locator(".document-history-row").first().waitFor({ timeout: 15000 }).then(() => true, () => false));
  await page.locator(".document-history-row button", { hasText: "Restore" }).first().click();
  check("Restore brings it back", await until(async () => !!(await read(path).catch(() => null))?.text));
  check("and it opens", await loaded(page).then(() => true, () => false));

  row = "D5"; // a path that never existed
  await page.goto(`${BASE}/docs?path=${encodeURIComponent(`docs/${P}-never.md`)}`);
  check("Not found.", await page.locator(".card h2", { hasText: "Not found." }).waitFor({ timeout: 15000 }).then(() => true, () => false));

  row = "R4-1"; // PR #261 fix round 4, #1: an identified note outside docs/ (edit, never restructured) is deleted
  {
    const lpath = `learnings/${P}-note.md`;
    const n = await api("PUT", "/v1/docs/file", { path: lpath, text: fm("title: A learning", "Learned.\n"), base_rev: null });
    const can = (await document({ id: n.id })).can;
    check("the note has an ID; edit, not restructure", !!n.id && can?.edit === true && can?.restructure === false, can);
    await openDoc(page, n.id);
    let deletes = 0;
    const count = (q) => { if (q.method() === "DELETE" && new URL(q.url()).pathname === "/v1/docs/file") deletes++; };
    page.on("request", count);
    const answered = nextDelete(page);
    await deleteDocument(page);
    const r = await answered;
    check("one delete is sent and answered 200", r?.status() === 200 && deletes === 1, { status: r?.status() ?? null, deletes });
    check("back in the library, which says so", await page.locator(".ok[role=status]", { hasText: "Deleted A learning." }).waitFor({ timeout: 15000 }).then(() => true, () => false));
    check("the note is gone", await gone(lpath));
    page.off("request", count);
  }
  await ctx.close();
}

// ---- W rows (ported from slice 1): a merge, a conflict, a reader, tag suggestions, the slash menu and the outline ----
async function wRows(browser) {
  const ctx = await signIn(browser, 1440);
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept().catch(() => {}));
  const two = async (name) => api("PUT", "/v1/docs/file", { path: `docs/${P}-${name}.md`, text: fm(`title: ${name}`, "Alpha line.\n\nBeta line.\n"), base_rev: null });
  const typeAfter = async (words, text) => { await page.locator(".doc-canvas p", { hasText: words }).click(); await page.keyboard.press("End"); await page.keyboard.type(text); };

  row = "W4"; // another writer's edit to another line merges; the status says with whom
  {
    const d = await two("merge");
    await openDoc(page, d.id);
    await typeAfter("Alpha line.", " Mine.");
    await theirs(`docs/${P}-merge.md`, (t) => t.replace("Beta line.", "Beta line, theirs."));
    await page.keyboard.press("Control+s");
    check("both edits are stored", await until(async () => { const t = (await read(`docs/${P}-merge.md`)).text; return t.includes("Alpha line. Mine.") && t.includes("Beta line, theirs."); }));
    check("the status says it merged", await until(async () => /Merged with @/.test(await page.locator(".save-status").innerText())));
    check("the canvas shows both", await until(async () => (await page.locator(".doc-canvas").innerText()).includes("Beta line, theirs.")));
  }

  row = "W5"; // the same line: Not saved, the draft kept, Compare, then Keep mine saves it
  {
    const d = await two("conflict");
    await openDoc(page, d.id);
    await typeAfter("Alpha line.", " Mine.");
    await theirs(`docs/${P}-conflict.md`, (t) => t.replace("Alpha line.", "Alpha line, theirs."));
    await page.keyboard.press("Control+s");
    check("the conflict row shows", await page.locator(".conflict-row").first().waitFor({ timeout: 15000 }).then(() => true, () => false));
    check("Not saved", (await page.locator(".save-status").innerText()).includes("Not saved"));
    check("the draft is kept", (await page.locator(".doc-canvas").innerText()).includes("Alpha line. Mine."));
    await page.locator(".conflict-row button", { hasText: "Compare" }).click();
    check("Compare shows the diff", await page.locator(".history-panel").waitFor({ timeout: 15000 }).then(() => true, () => false));
    await page.locator(".back-to-page").click();
    await page.locator(".conflict-row button", { hasText: "Keep mine" }).click();
    check("Keep mine saves it over theirs", await until(async () => (await read(`docs/${P}-conflict.md`)).text.includes("Alpha line. Mine.")));
  }

  row = "W10"; // + tag suggests a group's value from its value
  {
    const d = await two("suggest");
    await openDoc(page, d.id);
    await page.locator("button.add-tag").click();
    await page.locator(".tag-editor input").fill("revi");
    const pick = page.locator(".tag-suggestions button", { hasText: "review" }).first();
    check("maturity:review is suggested", await pick.waitFor({ timeout: 15000 }).then(() => true, () => false));
    await pick.click();
    check("picking it tags the document", await until(async () => (await read(`docs/${P}-suggest.md`)).text.includes("- maturity:review")));
  }

  row = "W11"; // the slash menu, filtered, inserts a table; the outline lists the headings
  {
    const d = await api("PUT", "/v1/docs/file", { path: `docs/${P}-slash.md`, text: fm("title: Slash", "# One\n\nText.\n\n## Two\n\nMore.\n"), base_rev: null });
    await openDoc(page, d.id);
    check("the outline lists the headings", await until(async () => (await page.locator(".outline-list li").count()) === 2));
    await typeAfter("More.", "");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/table");
    const item = page.locator(".slash-menu button, .slash-menu [role=option]").first();
    check("the slash menu filters to Table", await item.waitFor({ timeout: 15000 }).then(async () => (await item.innerText()).includes("Table"), () => false));
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+s");
    check("a table is stored", await until(async () => /\|.*\|\n\| *-+/.test((await read(`docs/${P}-slash.md`)).text)));
  }
  await ctx.close();

  row = "W9"; // a reader: no formatting bar, read only, History works
  {
    const RO = `${P}-ro`, READER = `${P}-reader`;
    await api("POST", "/v1/people/invite", { handle: READER, name: READER, kind: "human" });
    const cur = await api("GET", `/v1/config/file?${qs({ path: "taxonomy/tags.yaml" })}`).then((f) => f.text, () => null);
    const tags = cur ? YAML.parse(cur) ?? {} : {};
    tags.paths = { ...(tags.paths ?? {}), [`workspace:docs/${RO}/`]: { grants: { edit: [`member:${me}`] } } };
    await applyConfig({ "taxonomy/tags.yaml": YAML.stringify(tags) }, `docs-workspace ${P} reader`);
    const d = await api("PUT", "/v1/docs/file", { path: `docs/${RO}/doc.md`, text: fm("title: Read only", "Look, do not touch.\n"), base_rev: null });
    const rctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle: READER });
    const rp = await rctx.newPage();
    await rp.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
    await rp.waitForLoadState("networkidle").catch(() => {});
    await rp.goto(`${BASE}/docs?id=${encodeURIComponent(d.id)}`);
    await rp.locator(".docs-workspace-root[data-loaded='1']").waitFor({ timeout: 15000 });
    check("no formatting bar", !(await rp.locator(".format-bar").isVisible()));
    check("Read only", (await rp.locator(".save-status").innerText()).includes("Read only"));
    check("the canvas is not editable", (await rp.locator(".doc-canvas").getAttribute("contenteditable")) === "false");
    await rp.locator("[aria-label='Document actions']").click();
    await rp.locator(".menu-body button:visible", { hasText: /^History$/ }).click();
    check("History works", await rp.locator(".document-history-row").first().waitFor({ timeout: 15000 }).then(() => true, () => false));
    await rctx.close();
  }
}

// ---- R rows (PR #261 fix round 1): the findings QA and the reviews raised, each a named regression ----
/** Let the next `method` request to `pathname` reach the server now, and hold its answer until `release()`. */
async function holdAnswer(page, method, pathname) {
  let release, seen, used = false;
  const gate = new Promise((r) => (release = r)), arrived = new Promise((r) => (seen = r));
  await page.route((url) => url.pathname === pathname, async (route) => {
    if (used || route.request().method() !== method) return route.fallback();
    used = true;
    const response = await route.fetch();
    seen();
    await gate;
    return route.fulfill({ response });
  });
  return { arrived, release };
}
async function fixRows(browser) {
  const ctx = await signIn(browser, 1440);
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  const fresh = async () => {
    const page = await ctx.newPage();
    page.on("dialog", (d) => d.accept().catch(() => {}));
    return page;
  };
  const one = (name, body = "Alpha line.\n") => api("PUT", "/v1/docs/file", { path: `docs/${P}-${name}.md`, text: fm(`title: ${name}`, body), base_rev: null });
  const typeAfter = async (page, words, text) => { await page.locator(".doc-canvas p", { hasText: words }).click(); await page.keyboard.press("End"); await page.keyboard.type(text); };
  const attempt = async (name, fn) => { row = name; try { await fn(); } catch (e) { check("ran", false, String(e).slice(0, 300)); } };

  for (const away of [true, false]) await attempt(`R2-1-live-read-${away ? "inactive" : "active"}-page`, async () => {
    // PR #261 fix round 2, #1 (Sol): page One visited, Two opened, another writer changes One (title and a line), One
    // opened again: the canvas shows their line, and a keystroke there saves both. `active` is the control: One stays open.
    const name = `r21${away ? "i" : "a"}`, file = `${P}-${name}.md`, onePath = `docs/${P}-${name}/${file}`;
    const d = await one(name, "First line.\n");
    await api("POST", "/v1/docs/pages", { id: d.id, op: { kind: "add", title: "Two" }, bases: { [file]: d.rev } });
    const page = await fresh();
    // When the last content event came: the page acts on one 250 ms after it (api.ts), so 700 ms quiet means all read.
    let last = Date.now();
    page.on("websocket", (sock) => sock.on("framereceived", (f) => { try { if (JSON.parse(String(f.payload)).content) last = Date.now(); } catch { /* not JSON */ } }));
    const quiet = () => until(async () => Date.now() - last > 700 && (await ws(page).getAttribute("data-status")) !== "saving");
    await openDoc(page, d.id, file);
    const canvas = () => page.locator(".doc-canvas").innerText();
    await until(async () => (await canvas()).includes("First line."));
    const link = (text) => page.locator(".page-tree .page-link", { hasText: text });
    if (away) {
      await link("Two").click();
      check("Two is open", await until(async () => (await link("Two").getAttribute("aria-current")) === "page" && !(await canvas()).includes("First line.")));
    }
    await theirs(onePath, (t) => t.replace(/title: .*/, `title: ${name} remote`).replace("First line.\n", "First line.\n\nREMOTE-MUST-SURVIVE\n"));
    check("the read names One's new title in the tree", await link(`${name} remote`).waitFor({ timeout: 15000 }).then(() => true, () => false));
    // Nothing more comes after the read, so nothing but opening One may bring its text to the canvas (Sol's steps).
    check("the reads are done", await quiet());
    if (away) {
      await link(`${name} remote`).click();
      await until(async () => (await canvas()).includes("First line."));
    } else await until(async () => (await canvas()).includes("REMOTE-MUST-SURVIVE"));
    check("the canvas shows their line", (await canvas()).includes("REMOTE-MUST-SURVIVE"), await canvas().catch(String));
    await typeAfter(page, "First line.", " LOCAL-ADDITION");
    await page.keyboard.press("Control+s");
    const stored = async () => (await read(onePath)).text;
    check("the save keeps their line and mine", await until(async () => { const t = await stored(); return t.includes("First line. LOCAL-ADDITION") && t.includes("REMOTE-MUST-SURVIVE"); }), await stored().catch(String));
    await page.close();
  });

  for (const broken of [true, false]) await attempt(`R3-2-no-id-${broken ? "invalid-front" : "valid-control"}`, async () => {
    // PR #261 fix round 3, #2 (Sol): front matter that does not parse gives the file no ID. It opens read-only with its
    // text (ADR 0015): the canvas shows the body, Raw opens one textarea with the file, and the page sends no write.
    // The valid file is the control: the same checks hold for it.
    const marker = `R32-MARKER-${broken ? "invalid" : "valid"}-${P}`;
    const path = `docs/${P}-r32${broken ? "bad" : "ok"}.md`;
    const text = `---\ntitle: ${broken ? "[broken" : "Fine"}\n---\n${marker}\n`;
    await put(path, text, null);
    // The valid file is given its ID as it is stored; the broken one is stored as written.
    const stored = (await read(path)).text;
    if (broken) check("the stored file has no ID", (await read(path)).id === null && stored === text);
    const page = await fresh();
    const writes = [];
    page.on("request", (r) => { if (r.method() !== "GET" && new URL(r.url()).pathname.startsWith("/v1/docs/")) writes.push(`${r.method()} ${r.url()}`); });
    await page.goto(`${BASE}/docs?path=${encodeURIComponent(path)}`);
    await loaded(page);
    const canvas = () => page.locator(".doc-canvas").innerText();
    check("the canvas shows the body", await until(async () => (await canvas()).includes(marker)), await canvas().catch(String));
    await page.locator("button", { hasText: /^Raw$/ }).click({ timeout: 5000 });
    const raw = page.locator("#raw-text");
    check("Raw opens one textarea", await until(async () => (await raw.count()) === 1), await raw.count());
    check("Raw holds the file", await until(async () => (await raw.inputValue()) === stored), await raw.inputValue({ timeout: 2000 }).catch(String));
    if (broken) {
      // Typing there and leaving it (a blur saves an editable file) changes nothing.
      await raw.click();
      await page.keyboard.type("TYPED");
      check("typing in Raw changes nothing", (await raw.inputValue()) === stored, await raw.inputValue());
      await page.locator("button", { hasText: /^Raw$/ }).click();
    }
    // An autosave would leave within 1.5 s: none does.
    check("no write is sent", !(await until(() => writes.length > 0, 2500)), writes);
    check("the server holds the file as it was", (await read(path)).text === stored);
    await page.close();
  });

  await attempt("R-F5-opening-read-held", async () => {
    // QA-261-01: another writer's change while the opening read is held is read once that read lands.
    const d = await one("f5");
    const page = await fresh();
    // The server answers the opening read; its answer is held while another writer changes the document.
    const h = await holdAnswer(page, "GET", "/v1/docs/document");
    // Content events since the edit, and when the last one came (the seed's own may still arrive late).
    let edited = false, after = 0, last = 0;
    page.on("websocket", (sock) => sock.on("framereceived", (f) => { try { if (JSON.parse(String(f.payload)).content) { last = Date.now(); if (edited) after++; } } catch { /* not JSON */ } }));
    await page.goto(`${BASE}/docs?id=${encodeURIComponent(d.id)}`);
    await h.arrived;
    edited = true;
    await theirs(`docs/${P}-f5.md`, (t) => t.replace("Alpha line.", "Alpha line, theirs."));
    // The page acts on events 250 ms after they come (api.ts): quiet for 700 ms after the edit's, it has.
    check("the content event reaches the page", await until(() => after > 0 && Date.now() - last > 700));
    h.release();
    await loaded(page);
    check("the canvas shows the change made while it opened", await until(async () => (await page.locator(".doc-canvas").innerText()).includes("Alpha line, theirs.")));
    await page.close();
  });

  await attempt("R-F6-new-raw-first-save", async () => {
    // QA-261-02: a New document's Raw, front matter typed there, and its first save: kept, Raw still open.
    const page = await fresh();
    await page.goto(`${BASE}/docs?new=doc`);
    await loaded(page);
    await page.locator("button", { hasText: /^Raw$/ }).click({ timeout: 5000 });
    const raw = page.locator("#raw-text");
    await raw.fill(`---\nsummary: typed in Raw ${P}\n---\nBody from Raw.\n`);
    // The title, committed with Enter, makes the first save: it carries what Raw holds.
    await page.locator("input.doc-title").fill(`Raw new ${P}`);
    await page.locator("input.doc-title").press("Enter");
    check("the first save names its ID", await until(async () => /[?&]id=doc_/.test(page.url())));
    const id = new URL(page.url()).searchParams.get("id");
    const stored = async () => (await document({ id })).text;
    check("the front matter typed in Raw is kept", await until(async () => { const t = await stored(); return t.includes(`summary: typed in Raw ${P}`) && t.includes("Body from Raw."); }), await stored().catch(String));
    check("Raw is still open after the first save", await until(async () => page.locator("#raw-text").isVisible()));
    await page.close();
  });

  await attempt("R-F7-plain-index-leave", async () => {
    // QA-261-03: a plain docs/x/index.md (no pages:) in conflict; a link to /docs?path=docs/x leaves it, so it asks.
    const path = `docs/${P}-f7/index.md`;
    const d = await api("PUT", "/v1/docs/file", { path, text: fm("title: Plain index", "Alpha line.\n"), base_rev: null });
    const page = await ctx.newPage();
    await openDoc(page, d.id);
    await typeAfter(page, "Alpha line.", " Mine.");
    await theirs(path, (t) => t.replace("Alpha line.", "Alpha line, theirs."));
    await page.keyboard.press("Control+s");
    await page.locator(".conflict-row").first().waitFor({ timeout: 15000 });
    let asked = null;
    page.once("dialog", (dl) => { asked = dl.type(); dl.dismiss().catch(() => {}); });
    await page.evaluate((href) => { const a = document.createElement("a"); a.href = href; a.textContent = "folder link"; a.id = "f7-link"; document.querySelector(".doc-main").append(a); }, `/docs?path=${encodeURIComponent(`docs/${P}-f7`)}`);
    await page.locator("#f7-link").click();
    check("it asks before leaving", await until(() => asked === "confirm", 5000), asked);
    check("dismissed, it stays with the conflict", await page.locator(".conflict-row").first().isVisible());
    page.on("dialog", (dl) => dl.accept().catch(() => {}));
    await page.close();
  });

  await attempt("R-F8-receipt-503", async () => {
    // QA-261-04: the save and every receipt read answer 503: one write, one receipt read, until the next edit.
    const d = await one("f8");
    const page = await fresh();
    await openDoc(page, d.id);
    const seen = { put: 0, receipt: 0 };
    await page.route((url) => url.pathname === "/v1/docs/file" || url.pathname === "/v1/docs/receipt", async (route) => {
      const req = route.request();
      if (new URL(req.url()).pathname === "/v1/docs/file" && req.method() !== "PUT") return route.fallback();
      if (req.method() === "PUT") seen.put++; else seen.receipt++;
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ title: "unavailable" }) });
    });
    await typeAfter(page, "Alpha line.", " Unknown outcome.");
    check("the status says it could not tell", await until(async () => (await ws(page).getAttribute("data-status")) === "error"));
    // Three autosave intervals (1.5 s each) and more: nothing more is sent by itself.
    const at = Date.now();
    await until(() => seen.put > 1 || seen.receipt > 1 || Date.now() - at > 5000, 6000);
    check("one write and one receipt read", seen.put === 1 && seen.receipt === 1, seen);
    await page.unroute(() => true).catch(() => {});
    await page.close({ runBeforeUnload: false });
  });

  await attempt("R-F9-details-owner", async () => {
    // QA-261-05: Details names where the document is, its ID, its pages, the conversion and the CLI's history.
    const d = await one("f9");
    await api("POST", "/v1/docs/pages", { id: d.id, op: { kind: "add", title: "Second" }, bases: { [`${P}-f9.md`]: d.rev } });
    const page = await fresh();
    await openDoc(page, d.id);
    await page.locator("[aria-label='Document actions']").click();
    await page.locator(".menu-body button:visible", { hasText: /^Details$/ }).click({ timeout: 5000 });
    const text = await page.locator(".details-panel").innerText({ timeout: 5000 });
    check("location, ID and pages", text.includes(`docs/${P}-f9/`) && text.includes(d.id) && text.includes("second.md"), text);
    check("the conversion and where its earlier history is", /Became a multi-page document in r\d+; earlier history is under/.test(text) && text.includes(`docs/${P}-f9.md`), text);
    check("mue doc-log", text.includes(`mue doc-log docs/${P}-f9 --document`) && text.includes(`mue doc-log docs/${P}-f9.md`), text);
    await page.close();
  });

  await attempt("R-F9-details-reader", async () => {
    const RO = `${P}-ro9`, READER = `${P}-reader9`;
    await api("POST", "/v1/people/invite", { handle: READER, name: READER, kind: "human" });
    const cur = await api("GET", `/v1/config/file?${qs({ path: "taxonomy/tags.yaml" })}`).then((f) => f.text, () => null);
    const tags = cur ? YAML.parse(cur) ?? {} : {};
    tags.paths = { ...(tags.paths ?? {}), [`workspace:docs/${RO}/`]: { grants: { edit: [`member:${me}`] } } };
    await applyConfig({ "taxonomy/tags.yaml": YAML.stringify(tags) }, `docs-workspace ${P} reader 9`);
    const d = await api("PUT", "/v1/docs/file", { path: `docs/${RO}/doc.md`, text: fm("title: Read only details", "Look.\n"), base_rev: null });
    const rctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle: READER });
    const rp = await rctx.newPage();
    await rp.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
    await rp.waitForLoadState("networkidle").catch(() => {});
    await rp.goto(`${BASE}/docs?id=${encodeURIComponent(d.id)}`);
    await rp.locator(".docs-workspace-root[data-loaded='1']").waitFor({ timeout: 15000 });
    check("read only", (await rp.locator(".save-status").innerText()).includes("Read only"));
    await rp.locator("[aria-label='Document actions']").click();
    await rp.locator(".menu-body button:visible", { hasText: /^Details$/ }).click({ timeout: 5000 });
    const text = await rp.locator(".details-panel").innerText({ timeout: 5000 });
    check("a reader sees the location, ID and mue doc-log", text.includes(`docs/${RO}/doc.md`) && text.includes(d.id) && text.includes(`mue doc-log docs/${RO}/doc.md`), text);
    await rctx.close();
  });

  for (const action of ["copy", "new", "discard"]) {
    await attempt(`R-F11-deleted-orphan-${action}`, async () => {
      // The whole document deleted by another writer while a draft is dirty: the Deleted-document view keeps the draft
      // with Copy text, Save as a new document and Discard.
      const name = `f11${action}`;
      const d = await one(name);
      const page = await fresh();
      await openDoc(page, d.id);
      await typeAfter(page, "Alpha line.", ` Kept ${action}.`);
      // Before the autosave (1.5 s): the delete is at the revision the page read.
      await api("DELETE", `/v1/docs/file?id=${encodeURIComponent(d.id)}`, { id: d.id, bases: { [`${P}-${name}.md`]: d.rev } });
      check("shown deleted", await page.locator(".card h2", { hasText: "Deleted document" }).waitFor({ timeout: 15000 }).then(() => true, () => false));
      const orphan = page.locator(".orphan-row");
      check("the unsaved draft is offered there", await orphan.first().waitFor({ timeout: 5000 }).then(() => true, () => false));
      if (action === "copy") {
        await orphan.locator("button", { hasText: "Copy text" }).click({ timeout: 5000 });
        check("Copy text copies the draft", await until(async () => (await page.evaluate(() => navigator.clipboard.readText())).includes(`Alpha line. Kept ${action}.`)));
      } else if (action === "new") {
        await orphan.locator("button", { hasText: "Save as a new document" }).click({ timeout: 5000 });
        await loaded(page);
        await page.keyboard.press("Control+s");
        await page.locator(".doc-canvas").click();
        await page.keyboard.press("Control+s");
        check("it is a new document with the draft", await until(async () => { if (!/[?&]id=doc_/.test(page.url())) return false; const x = await document({ id: new URL(page.url()).searchParams.get("id") }); return x.id !== d.id && x.text.includes(`Alpha line. Kept ${action}.`); }));
      } else {
        await orphan.locator("button", { hasText: "Discard" }).click({ timeout: 5000 });
        check("Discard drops it", await until(async () => (await page.locator(".orphan-row").count()) === 0));
      }
      await page.close({ runBeforeUnload: false });
    });
  }
  await ctx.close();
}

const browser = await chromium.launch({ executablePath: CHROMIUM });
try {
  const planId = await seedLibrary();
  try { await library(browser); } catch (e) { row = "crash-L"; check("ran", false, String(e).slice(0, 300)); }
  try { await sizes(browser, planId); } catch (e) { row = "crash-S"; check("ran", false, String(e).slice(0, 300)); }
  try { await matrix(browser); } catch (e) { row = "crash-M"; check("ran", false, String(e).slice(0, 300)); }
  try { await deleteDiff(browser); } catch (e) { row = "crash-D"; check("ran", false, String(e).slice(0, 300)); }
  try { await wRows(browser); } catch (e) { row = "crash-W"; check("ran", false, String(e).slice(0, 300)); }
  try { await fixRows(browser); } catch (e) { row = "crash-R"; check("ran", false, String(e).slice(0, 300)); }
  for (const w of WIDTHS) {
    try { await run(browser, w); } catch (e) {
      row = `crash@${w}`;
      const pg = globalThis.__page;
      const state = pg ? await pg.evaluate(() => { const r = document.querySelector(".docs-workspace-root"); return { url: location.href, attrs: r ? [...r.attributes].map((a) => `${a.name}=${a.value}`) : null, text: document.body.innerText.slice(0, 300) }; }).catch(() => null) : null;
      if (SHOTS && pg) await pg.screenshot({ path: `${SHOTS}/crash-${w}.png` }).catch(() => {});
      check("ran", false, `${String(e).slice(0, 200)} ${JSON.stringify(state)}`);
    }
  }
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
