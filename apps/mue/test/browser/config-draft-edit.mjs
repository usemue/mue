// Configuration page, web parity 2/5: "Edit draft" (config.drafts.update) is offered to a draft's author only, not to an
// admin who did not write it; editing a file's text, adding a file, deleting one and restoring one each save a new
// version and the diff shows it; a stale save shows the 409. Adding a path the configuration has starts from its text,
// "(existing)", with Delete file, so one save can delete an untouched channel.yaml and add the channel at a new path.
// "Download" (config.export) gives any member a .tar of exactly the files the route returns to them, under
// mue-config-r<N>/, and each History row downloads its revision, "Show more" reaching past the newest 15.
// A Playwright script, not run by `bun test`. It seeds its own members and drafts under a run-unique prefix and removes
// them in `finally` (its drafts are never merged). It merges fixture files and a leaf channel into the configuration,
// then 16 edits (so an earlier revision lacks them and sits past the newest 15), and merges their removal in `finally`.
// Point it at a throwaway server only.
//
//   MUE_BASE=http://127.0.0.1:7587 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/config-draft-edit.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_SHOTS (a screenshot per step).
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`config-draft-edit.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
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
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};

// ---- Fixtures: AUTHOR, a plain member who writes the drafts; OTHER, an admin who did not.
const P = `cde${Date.now().toString(36)}`;
const AUTHOR = `${P}-author`, OTHER = `${P}-admin`;
const A = `ops/${P}-a.md`, B = `ops/${P}-b.md`, C = `ops/${P}-c.md`, BASE_FILE = `ops/${P}-base.md`;
// Too long for a ustar header (a 100-byte name and no slash to split at): the archive needs a PAX header for it.
const LONG_FILE = `ops/${P}-${"x".repeat(120)}.md`;
const HIST_FILE = `ops/${P}-hist.md`;
// A leaf channel the plain member can read; E8 moves it inside a draft that is never merged.
const CH_OLD = `channels/${P}ch/channel.yaml`, CH_NEW = `channels/${P}mv/channel.yaml`;
const CH_TEXT = `schema: 1\nid: ch_${P}\ntitle: Leaf ${P}\n`;
const created = { members: [], drafts: [], merged: false };
let authorToken = "";
let earlier = null; // the revision before BASE_FILE was merged: { id, number }

async function merge(files, title) {
  const d = await api("POST", "/v1/config/drafts", { files, title });
  return api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: d.version, diff_hash: d.diff_hash });
}

async function seed() {
  for (const h of [AUTHOR, OTHER]) {
    await api("POST", "/v1/people/invite", { handle: h, name: h, kind: "human" });
    created.members.push(h);
  }
  await api("POST", `/v1/people/${OTHER}/role`, { role: "admin" });
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "cli-login", handle: AUTHOR });
  authorToken = (await api("POST", "/v1/auth/exchange", { ticket }, "")).token;
  const cur = await api("GET", "/v1/config");
  earlier = { id: cur.rev, number: cur.number };
  await merge({ [BASE_FILE]: "base text\n", [LONG_FILE]: "a long name ✓\n", [CH_OLD]: CH_TEXT }, `Fixture ${P}`);
  created.merged = true;
  for (let i = 0; i < 16; i++) await merge({ [HIST_FILE]: `edit ${i}\n` }, `History ${P} ${i}`);
}

async function newDraft(tag) {
  const d = await api("POST", "/v1/config/drafts", { files: { [A]: "alpha\n", [B]: "beta\n" }, title: `Notes ${P} ${tag}` }, authorToken);
  created.drafts.push(d.id);
  return d;
}

async function cleanup() {
  for (const id of created.drafts) await api("POST", `/v1/config/drafts/${id}/close`, {}, authorToken).catch(() => {});
  for (const h of created.members) await api("POST", `/v1/people/${h}/remove`, {}).catch(() => {});
  if (created.merged) await merge({ [BASE_FILE]: null, [LONG_FILE]: null, [CH_OLD]: null, [HIST_FILE]: null }, `Remove fixture ${P}`).catch((e) => console.error(`cleanup: ${e}`));
}

async function signIn(browser, handle, width) {
  const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, acceptDownloads: true });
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
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }).catch(() => {});
}
const textIn = (locator) => locator.innerText().catch(() => "");
async function saveAndWait(s, version) {
  await s.page.getByRole("button", { name: "Save draft" }).click();
  return saveAndWaitShown(s, version);
}
async function saveAndWaitShown(s, version) {
  await s.page.waitForFunction((v) => document.body.innerText.includes(`Draft saved as v${v}.`), version, { timeout: 10000 }).catch(() => {});
  return check(`saved as v${version}`, (await textIn(s.page.locator(".ok[role=status]"))).includes(`Draft saved as v${version}.`), await textIn(s.page.locator(".editor [role=status], .editor [role=alert]")));
}
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

async function main() {
  await seed();
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  try {
    for (const width of WIDTHS) {
      const d = await newDraft(`w${width}`);
      const title = `Notes ${P} w${width}`;
      const editButton = `[aria-label="Edit the draft ${title}"]`;

      row = `E1@${width}`; // an admin who did not write the draft reads it, with Merge, without Edit draft
      {
        check("server: can.edit false for the admin", (await api("GET", `/v1/config/drafts/${d.id}`)).can?.edit === false);
        const ctx = await signIn(browser, OTHER, width);
        const s = await open(ctx, `/config?draft=${d.id}`);
        await s.page.locator(".section-heading", { hasText: title }).waitFor({ timeout: 10000 });
        check("admin sees Merge", await s.page.getByRole("button", { name: "Merge", exact: true }).isVisible());
        check("admin is not offered Edit draft", (await s.page.locator(editButton).count()) === 0);
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `E2@${width}`; // the author edits one file's text and saves: v2, the diff shows it, the other file is kept
      {
        check("server: can.edit true for the author", (await api("GET", `/v1/config/drafts/${d.id}`, undefined, authorToken)).can?.edit === true);
        const ctx = await signIn(browser, AUTHOR, width);
        const s = await open(ctx, `/config?draft=${d.id}`);
        const button = s.page.locator(editButton);
        await button.waitFor({ timeout: 10000 }).catch(() => {});
        if (!check("author is offered Edit draft", await button.isVisible().catch(() => false))) { await shot(s.page, `${P}-e2-${width}-fail`); await ctx.close(); continue; }
        await button.click();
        const boxA = s.page.getByLabel(A, { exact: true });
        const boxB = s.page.getByLabel(B, { exact: true });
        check("each file is a text box with the draft's text", (await boxA.inputValue()) === "alpha\n" && (await boxB.inputValue()) === "beta\n");
        const save = s.page.getByRole("button", { name: "Save draft" });
        check("Save is disabled until something changes", await save.isDisabled());
        await boxA.fill("alpha, edited in the browser\n");
        check("Save is enabled after an edit", await save.isEnabled());
        check("no horizontal scroll while editing", await noSideScroll(s.page));
        await shot(s.page, `edit-${width}`);
        await save.click();
        const status = s.page.locator(".ok[role=status]");
        await status.waitFor({ timeout: 10000 }).catch(() => {});
        check("status says the new version", /Draft saved as v2\./.test(await status.innerText().catch(() => "")), await status.innerText().catch(() => ""));
        await s.page.waitForFunction(() => document.body.innerText.includes("· v2 ·"), undefined, { timeout: 10000 }).catch(() => {});
        check("draft header shows v2", (await s.page.locator(".editor .muted.small", { hasText: "· v2 ·" }).count()) > 0);
        check("diff shows the edited line", await s.page.locator(".editor", { hasText: "alpha, edited in the browser" }).isVisible());
        check("Edit draft is offered again", await button.isVisible());
        const after = await api("GET", `/v1/config/drafts/${d.id}`, undefined, authorToken);
        const files = Object.fromEntries(after.diff.map((x) => [x.path, x.after]));
        check("server: v2, only the edited file changed", after.version === 2 && files[A] === "alpha, edited in the browser\n" && files[B] === "beta\n", { version: after.version, files });
        await shot(s.page, `saved-${width}`);

        row = `E3@${width}`; // Cancel with unsaved edits asks first, then puts the diff back unchanged
        await button.click();
        await boxB.fill("beta, never saved\n");
        await s.page.getByRole("button", { name: "Cancel" }).click();
        check("asked to confirm", s.dialogs.some((m) => m.includes("Discard your edits to this draft?")), s.dialogs);
        check("back to the diff", await button.isVisible() && (await s.page.getByLabel(B, { exact: true }).count()) === 0);
        check("server: still v2", (await api("GET", `/v1/config/drafts/${d.id}`, undefined, authorToken)).version === 2);

        row = `E4@${width}`; // add a file (a bad path refused inline), delete and restore one within an edit, save: v3
        await button.click();
        const add = s.page.getByLabel("Add a file");
        await add.fill("Bad Path/x.md");
        await s.page.getByRole("button", { name: "Add file" }).click();
        check("an invalid path is refused inline", /is not a configuration path/.test(await textIn(s.page.locator("#draft-add-error"))), await textIn(s.page.locator("#draft-add-error")));
        check("an invalid path adds no file", (await s.page.locator('textarea[data-path="Bad Path/x.md"]').count()) === 0);
        await add.fill(C);
        await add.press("Enter");
        const boxC = s.page.locator(`textarea[data-path="${C}"]`);
        await s.page.waitForFunction((p) => document.activeElement?.getAttribute("data-path") === p, C, { timeout: 5000 }).catch(() => {});
        check("Enter adds the file as an empty, focused text box", (await boxC.count()) === 1 && (await boxC.inputValue()) === "" && await boxC.evaluate((el) => el === document.activeElement));
        await boxC.fill("gamma\n");
        await s.page.getByRole("button", { name: `Delete ${A}`, exact: true }).click();
        check("a deleted file shows as deleted, with Restore", await s.page.getByText(`This draft deletes ${A}.`).isVisible() && await s.page.getByRole("button", { name: `Restore ${A}`, exact: true }).isVisible());
        await s.page.getByRole("button", { name: `Restore ${A}`, exact: true }).click();
        check("Restore brings the draft's text back", (await s.page.locator(`textarea[data-path="${A}"]`).inputValue()) === "alpha, edited in the browser\n");
        check("no horizontal scroll with an added file", await noSideScroll(s.page));
        await shot(s.page, `edit-paths-${width}`);
        await saveAndWait(s, 3);
        check("diff shows the added file", await s.page.locator(`section[aria-label="added ${C}"]`).isVisible());
        let now = Object.fromEntries((await api("GET", `/v1/config/drafts/${d.id}`, undefined, authorToken)).diff.map((x) => [x.path, x.after]));
        check("server: the new file, the others kept", now[C] === "gamma\n" && now[A] === "alpha, edited in the browser\n" && now[B] === "beta\n", now);

        row = `E5@${width}`; // delete the added file and save: v4, the diff shows the deletion
        await button.click();
        await s.page.getByRole("button", { name: `Delete ${C}`, exact: true }).click();
        await saveAndWait(s, 4);
        check("diff shows the deletion", await s.page.locator(`section[aria-label="deleted ${C}"]`).isVisible());
        now = Object.fromEntries((await api("GET", `/v1/config/drafts/${d.id}`, undefined, authorToken)).diff.map((x) => [x.path, x.after]));
        check("server: the file is a deletion", now[C] === null && now[A] === "alpha, edited in the browser\n", now);

        row = `E6@${width}`; // a save at a version someone else moved past answers 409, shown, edits kept
        await button.click();
        await s.page.getByLabel(B, { exact: true }).fill("beta, stale\n");
        await api("PATCH", `/v1/config/drafts/${d.id}`, { version: 4, files: { [B]: "beta, changed elsewhere\n" } }, authorToken);
        await s.page.getByRole("button", { name: "Save draft" }).click();
        const alert = s.page.locator(".editor .error[role=alert]");
        await alert.waitFor({ timeout: 10000 }).catch(() => {});
        check("the 409 is shown", /changed or closed/i.test(await textIn(alert)), await textIn(alert));
        check("the edits stay open", (await s.page.getByLabel(B, { exact: true }).inputValue().catch(() => "")) === "beta, stale\n");
        now = Object.fromEntries((await api("GET", `/v1/config/drafts/${d.id}`, undefined, authorToken)).diff.map((x) => [x.path, x.after]));
        check("server: the other change stands", now[B] === "beta, changed elsewhere\n");
        await s.page.getByRole("button", { name: "Cancel" }).click();
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `E7@${width}`; // a delete-only draft: the non-author has no Edit; the author's form restores the file's text
      {
        const del = await api("POST", "/v1/config/drafts", { files: { [BASE_FILE]: null }, title: `Removal ${P} w${width}` }, authorToken);
        created.drafts.push(del.id);
        const delEdit = `[aria-label="Edit the draft Removal ${P} w${width}"]`;
        const other = await signIn(browser, OTHER, width);
        const o = await open(other, `/config?draft=${del.id}`);
        await o.page.locator(`section[aria-label="deleted ${BASE_FILE}"]`).waitFor({ timeout: 10000 }).catch(() => {});
        check("the admin sees the deletion without Edit draft", await o.page.locator(`section[aria-label="deleted ${BASE_FILE}"]`).isVisible() && (await o.page.locator(delEdit).count()) === 0);
        await other.close();
        const ctx = await signIn(browser, AUTHOR, width);
        const s = await open(ctx, `/config?draft=${del.id}`);
        await s.page.locator(delEdit).waitFor({ timeout: 10000 }).catch(() => {});
        await s.page.locator(delEdit).click();
        check("the form lists the deletion with Restore and Add a file", await s.page.getByText(`This draft deletes ${BASE_FILE}.`).isVisible() && await s.page.getByLabel("Add a file").isVisible());
        check("Save waits for a change", await s.page.getByRole("button", { name: "Save draft" }).isDisabled());
        await shot(s.page, `delete-only-${width}`);
        await s.page.getByRole("button", { name: `Restore ${BASE_FILE}`, exact: true }).click();
        check("Restore brings the file's text back", (await s.page.locator(`textarea[data-path="${BASE_FILE}"]`).inputValue()) === "base text\n");
        await saveAndWait(s, 2);
        const after = await api("GET", `/v1/config/drafts/${del.id}`, undefined, authorToken);
        check("server: the draft keeps the file", after.diff.find((x) => x.path === BASE_FILE)?.after === "base text\n");
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `E8@${width}`; // one save deletes an untouched channel.yaml (added by path: existing) and adds it at a new path
      {
        const mv = await api("POST", "/v1/config/drafts", { files: { [A]: "alpha\n" }, title: `Move ${P} w${width}` }, authorToken);
        created.drafts.push(mv.id);
        const ctx = await signIn(browser, AUTHOR, width);
        const s = await open(ctx, `/config?draft=${mv.id}`);
        const edit = s.page.locator(`[aria-label="Edit the draft Move ${P} w${width}"]`);
        await edit.waitFor({ timeout: 10000 }).catch(() => {});
        await edit.click();
        const add = s.page.getByLabel("Add a file");
        const save = s.page.getByRole("button", { name: "Save draft" });
        const box = (p) => s.page.locator(`textarea[data-path="${p}"]`);
        const labelOf = (p) => textIn(s.page.locator("label", { has: box(p) }));
        // The page moves the focus to a file it opened a frame later: a key pressed before that would go there.
        const opened = (p) => s.page.locator(`textarea[data-path="${p}"]:focus`).waitFor({ timeout: 10000 }).catch(() => {});
        const addPath = async (p) => { await add.fill(p); await add.press("Enter"); await opened(p); };

        await addPath(BASE_FILE);
        check("an existing ops file starts from its current text", (await box(BASE_FILE).inputValue().catch(() => null)) === "base text\n");
        check("it is labelled (existing)", (await labelOf(BASE_FILE)).includes("(existing)"), await labelOf(BASE_FILE));
        check("it offers Delete file", (await textIn(s.page.getByRole("button", { name: `Delete ${BASE_FILE}`, exact: true }))) === "Delete file");
        check("an untouched existing file is no change: Save waits", await save.isDisabled());
        await s.page.getByRole("button", { name: `Delete ${BASE_FILE}`, exact: true }).click();
        await s.page.getByRole("button", { name: `Restore ${BASE_FILE}`, exact: true }).click();
        await opened(BASE_FILE);
        check("Delete then Restore brings its text back", (await box(BASE_FILE).inputValue().catch(() => null)) === "base text\n");

        await addPath(CH_OLD);
        check("the channel.yaml starts from its text, (existing)", (await box(CH_OLD).inputValue().catch(() => null)) === CH_TEXT && (await labelOf(CH_OLD)).includes("(existing)"));
        await s.page.getByRole("button", { name: `Delete ${CH_OLD}`, exact: true }).click();
        check("it shows as deleted", await s.page.getByText(`This draft deletes ${CH_OLD}.`).isVisible());
        await addPath(CH_NEW);
        check("a path the configuration lacks is (new), empty, with Remove", (await box(CH_NEW).inputValue().catch(() => null)) === "" && (await labelOf(CH_NEW)).includes("(new)") && (await textIn(s.page.getByRole("button", { name: `Delete ${CH_NEW}`, exact: true }))) === "Remove");
        await box(CH_NEW).fill(CH_TEXT);
        check("no horizontal scroll", await noSideScroll(s.page));
        await shot(s.page, `edit-existing-${width}`);
        const [res] = await Promise.all([
          s.page.waitForResponse((r) => r.url().includes(`/v1/config/drafts/${mv.id}`) && r.request().method() === "PATCH", { timeout: 10000 }),
          save.click(),
        ]);
        check("the one save answers 200", res.status() === 200, res.status());
        await saveAndWaitShown(s, 2);
        const after = await api("GET", `/v1/config/drafts/${mv.id}`, undefined, authorToken);
        const files = Object.fromEntries(after.diff.map((x) => [x.path, x.after]));
        check("server: v2, the old channel.yaml null, the new one exact, the untouched existing file left out", after.version === 2 && files[CH_OLD] === null && files[CH_NEW] === CH_TEXT && files[A] === "alpha\n" && !(BASE_FILE in files), { version: after.version, files });
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `D1@${width}`; // a plain member downloads the configuration: a .tar of exactly config.export's files for them
      {
        const ctx = await signIn(browser, AUTHOR, width);
        const s = await open(ctx, "/config");
        const download = s.page.getByRole("button", { name: "Download", exact: true });
        check("Download is offered to a plain member", await download.isVisible());
        const [file] = await Promise.all([s.page.waitForEvent("download", { timeout: 15000 }), download.click()]);
        const expected = await api("GET", "/v1/config/export", undefined, authorToken);
        const number = (await api("GET", "/v1/config", undefined, authorToken)).number;
        check("file is named after the revision", file.suggestedFilename() === `mue-config-r${number}.tar`, file.suggestedFilename());
        const dir = mkdtempSync(join(tmpdir(), "mue-cde-"));
        try {
          await file.saveAs(join(dir, "out.tar"));
          execFileSync("tar", ["-xf", "out.tar"], { cwd: dir });
          const listed = execFileSync("tar", ["-tf", "out.tar"], { cwd: dir }).toString().trim().split("\n").map((p) => p.replace(`mue-config-r${number}/`, "")).sort();
          check("archive lists exactly the exported files", JSON.stringify(listed) === JSON.stringify(Object.keys(expected.files).sort()), { archive: listed.length, export: Object.keys(expected.files).length });
          check("every file extracts byte for byte", Object.entries(expected.files).every(([p, text]) => readFileSync(join(dir, `mue-config-r${number}`, p), "utf8") === text));
          check("a plain member's archive leaves out admin-only files", !listed.some((p) => p.startsWith("people/members/")));
          check("the active revision has the merged fixture", listed.includes(BASE_FILE));
          check("a file name too long for ustar extracts whole, byte for byte", listed.includes(LONG_FILE) && readFileSync(join(dir, `mue-config-r${number}`, LONG_FILE), "utf8") === "a long name ✓\n");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        const status = s.page.locator(".ok[role=status]");
        check("status names the file and the count", new RegExp(`Downloaded mue-config-r${number}\\.tar: ${Object.keys(expected.files).length} files`).test(await status.innerText().catch(() => "")), await status.innerText().catch(() => ""));
        check("no horizontal scroll", await noSideScroll(s.page));
        await shot(s.page, `download-${width}`);

        row = `D2@${width}`; // the History row of the revision before the fixture downloads that revision, without it
        await s.page.getByRole("button", { name: "History" }).click();
        const rowDownload = s.page.getByRole("button", { name: `Download r${earlier.number}`, exact: true });
        check("that revision is past the newest 15", (await rowDownload.count()) === 0);
        for (let i = 0; i < 10 && !(await rowDownload.count()); i++) {
          await s.page.getByRole("button", { name: "Show more", exact: true }).click();
          await s.page.waitForTimeout(300);
        }
        await rowDownload.scrollIntoViewIfNeeded().catch(() => {});
        check("Show more reaches it", await rowDownload.isVisible());
        check("History rows offer Download", await rowDownload.isVisible());
        await shot(s.page, `history-download-${width}`);
        const [old] = await Promise.all([s.page.waitForEvent("download", { timeout: 15000 }), rowDownload.click()]);
        check("file is named after that revision", old.suggestedFilename() === `mue-config-r${earlier.number}.tar`, old.suggestedFilename());
        const expectedOld = await api("GET", `/v1/config/export?rev=${earlier.id}`, undefined, authorToken);
        const dirOld = mkdtempSync(join(tmpdir(), "mue-cde-"));
        try {
          await old.saveAs(join(dirOld, "out.tar"));
          execFileSync("tar", ["-xf", "out.tar"], { cwd: dirOld });
          const listed = execFileSync("tar", ["-tf", "out.tar"], { cwd: dirOld }).toString().trim().split("\n").map((p) => p.replace(`mue-config-r${earlier.number}/`, "")).sort();
          check("archive lists exactly that revision's exported files", JSON.stringify(listed) === JSON.stringify(Object.keys(expectedOld.files).sort()), { archive: listed.length, export: Object.keys(expectedOld.files).length });
          check("every file extracts byte for byte", Object.entries(expectedOld.files).every(([p, text]) => readFileSync(join(dirOld, `mue-config-r${earlier.number}`, p), "utf8") === text));
          check("the earlier revision lacks the file merged later", !listed.includes(BASE_FILE));
        } finally {
          rmSync(dirOld, { recursive: true, force: true });
        }
        check("no horizontal scroll", await noSideScroll(s.page));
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
