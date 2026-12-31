// Editing a person in Rolodex (ADR 0024) while things change behind the form and while a save is slow. A refetch keeps
// the inputs, the focus and what is typed, in "Edit company and role", "Edit name" and a note; and nothing typed is cleared or
// closed unless it was saved. A half-written note comes back with the thread it was to be linked to, never without it. And
// the card a sender's name opens in an email thread. And what an agent wrote from a real run of its own: its mark, Undo and
// What's new. A Playwright script, not run by `bun test`. It adds two people under a run-unique prefix, two threads, an agent, a
// channel with an email address, and the agent's name in taxonomy/tags.yaml. Point it at a throwaway server only.
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/rolodex.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`rolodex.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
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

const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`);
};

const P = `rx${Date.now().toString(36)}`;
const people = [];
let thread;
const add = async (name) => { const c = await api("POST", "/v1/email/contacts", { address: `${name.toLowerCase()}@${P}.example`, name }); people.push(c.id); return c.id; };
const person = async (id) => (await api("GET", `/v1/email/contacts/${id}`)).contact;
/** An agent the configuration names, on a thread it claimed through a real wrapper with T3 stubbed: `mue` runs the CLI as that run. */
let wrapper, dir;
async function agentRun() {
  dir = mkdtempSync(`${tmpdir()}/mue-rolodex-`);
  const home = `${dir}/home`, work = `${dir}/work`, bot = `${P}-bot`;
  for (const d of [home, work]) mkdirSync(d);
  const agent = await api("POST", "/v1/people/invite", { handle: bot, kind: "agent" });
  const tags = await api("GET", "/v1/config/file?path=taxonomy/tags.yaml").then((f) => f.text ?? f.content, () => "");
  if (/^contacts:/m.test(tags)) throw new Error("this server's taxonomy/tags.yaml has contacts: already");
  const d = await api("POST", "/v1/config/drafts", { title: "Rolodex suite", files: {
    "taxonomy/tags.yaml": `${tags}${tags && !tags.endsWith("\n") ? "\n" : ""}contacts:\n  agents: [${bot}]\n`,
    // An email address on the agent's channel, which opens Rolodex to it. No mail is sent or received here.
    "ops/email.yaml": "domain: mue.example\nbucket: none\nprefix: in/\nregion: us-east-1\ninbound_topic: arn:aws:sns:us-east-1:111111111111:in\nevents_topic: arn:aws:sns:us-east-1:111111111111:ev\nconfiguration_set: none\n",
    "ops/email/mue.example.yaml": `routes:\n  - address: ${P}\n    channel: ${P}\n`,
    [`channels/${P}/channel.yaml`]: `schema: 1\nid: ch_${P}\ntitle: Rolodex (${P})\nprocess:\n  run: { adapter: t3code, workspace: site, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n  exits:\n    done: { kind: settle, summary: { required: false } }\naccess:\n  grants:\n    work: [member:${bot}]\n`,
  } });
  await api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });
  wrapper = spawn("bun", [`${ROOT}/test/browser/preview-wrapper.ts`, BASE, agent.host.ticket, home, work], { stdio: ["ignore", "ignore", "inherit"] });
  const title = `Reads ${P}`, th = (await api("POST", `/v1/channels/${P}/threads`, { title, body: "" })).id;
  let token;
  for (const end = Date.now() + 20_000; !token; await new Promise((r) => setTimeout(r, 100))) {
    const t = await api("GET", `/v1/threads/${th}`), claim = (t.thread ?? t).claim_id ?? t.claims?.find((c) => c.status === "active")?.id;
    if (claim && existsSync(`${home}/claims/${claim}/token`)) token = `${home}/claims/${claim}/token`;
    else if (Date.now() > end) throw new Error("no run claimed the thread");
  }
  const mue = (...args) => new Promise((done) => {
    const p = spawn("bun", ["src/cli/main.ts", ...args], { cwd: ROOT, env: { ...process.env, MUE_SERVER: BASE, MUE_CLAIM_TOKEN_FILE: token, MUE_CONFIG_DIR: `${dir}/cfg` } });
    let out = "";
    for (const s of [p.stdout, p.stderr]) s.on("data", (b) => (out += b));
    p.on("close", (code) => done({ code, out }));
  });
  return { bot, title, mue };
}
const labels = (c, group) => c.tags.filter((t) => t.tag.startsWith(`${group}:`)).map((t) => t.label);

async function main() {
  const id = await add("Wren"), other = await add("Rosa");
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle: (await api("GET", "/v1/me")).member.handle });
    const page = await ctx.newPage(), errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.goto(`${BASE}/rolodex/${id}`);
    await page.getByRole("heading", { name: "Wren" }).waitFor({ timeout: 15000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    /** Something changes elsewhere, and this page has read the person again and drawn it. */
    const refetch = async () => {
      const read = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === `/v1/email/contacts/${id}`, { timeout: 10000 });
      await api("PATCH", `/v1/email/contacts/${other}`, { summary: `Changed ${Date.now()}` });
      await (await read).finished();
      await page.waitForTimeout(150);
    };
    const focused = () => page.evaluate(() => document.activeElement?.closest("label")?.firstChild?.textContent ?? document.activeElement?.tagName);

    row = "F1"; // a refetch while typing
    await page.getByRole("button", { name: "Add company or role" }).click();
    const form = page.getByRole("form", { name: "Company and role" });
    await form.getByLabel("Company").fill("Hazel Lane");
    await form.getByLabel("Role").click();
    await page.keyboard.type("Site ");
    await refetch();
    check("Role keeps the focus", (await focused()) === "Role", await focused());
    await page.keyboard.type("lead");
    await page.keyboard.press("Enter");
    await form.waitFor({ state: "detached", timeout: 5000 });
    let c = await person(id);
    check("both values are saved where they were typed", labels(c, "company").join() === "Hazel Lane" && labels(c, "role").join() === "Site lead", c.tags.map((t) => [t.tag, t.label]));

    await page.locator('[aria-label="Actions for Wren"]').click();
    await page.getByRole("button", { name: "Edit name" }).click();
    const name = page.getByRole("form", { name: "Name" }).getByLabel("Name");
    await name.fill("Wren ");
    const input = await name.elementHandle();
    await refetch();
    check("Edit name keeps its input and focus", (await input.evaluate((el) => el.isConnected && document.activeElement === el)));
    await page.keyboard.type("Hart");
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Wren Hart" }).waitFor({ timeout: 5000 });
    check("the name is saved whole", (await person(id)).name === "Wren Hart");

    /** The next write to this person is held until `go`, then answered by the server (sent on as `body`, if given) or refused. */
    const hold = async (refuse = false, path = `/v1/email/contacts/${id}`, body) => {
      let go, seen;
      const gate = new Promise((r) => (go = r)), asked = new Promise((r) => (seen = r));
      const url = (u) => u.pathname.startsWith(path);
      const handler = async (route) => {
        if (route.request().method() === "GET") return route.fallback();
        seen();
        await gate;
        await (refuse ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "busy", title: "Refused by the test", status: 503 }) }) : route.continue(body ? { postData: JSON.stringify(body) } : {}));
        await page.unroute(url, handler);
      };
      await page.route(url, handler);
      return { go, asked };
    };

    row = "F4"; // a slow save
    /** The tag is there and its save is answered: a live update can show it before that. */
    const saved = (tag) => page.locator(".rx-tag:has(.chip-x:enabled)", { hasText: tag }).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Add tag", exact: true }).click();
    const box = page.getByRole("combobox", { name: "Add a tag" });
    let held = await hold();
    await box.fill("concern:first");
    await box.press("Enter");
    await held.asked;
    await box.fill("concern:second");
    await box.press("Enter");
    await page.waitForTimeout(100);
    check("a second tag during the save stays in the box, and says why", (await box.inputValue()) === "concern:second" && (await page.locator(".rx-tag-box [role=alert]").textContent()).includes("still being saved"));
    held.go();
    await saved("first");
    await page.waitForTimeout(100);
    check("saving the first leaves it there", (await box.inputValue()) === "concern:second" && !(await page.locator(".rx-tag-box [role=alert]").count()), await box.inputValue());
    await box.press("Enter");
    await saved("second");
    c = await person(id);
    check("both tags are on the person", labels(c, "concern").length === 2, c.tags.map((t) => t.tag));
    check("a saved tag empties the box", (await box.inputValue()) === "");
    await box.press("Escape");

    await page.getByRole("button", { name: "Add a one-line summary" }).click();
    const summary = page.getByLabel("Summary, one line");
    held = await hold(true);
    await summary.fill("Runs the beds");
    await summary.press("Enter");
    await held.asked;
    await summary.press("Enter");
    await summary.press("Escape");
    held.go();
    await page.locator(".error", { hasText: "Refused by the test" }).waitFor({ timeout: 5000 });
    check("a refused summary keeps its text after a second Enter", (await summary.count()) === 1 && (await summary.inputValue()) === "Runs the beds");
    await summary.press("Enter");
    await summary.waitFor({ state: "detached", timeout: 5000 });
    check("and is saved on the next try", (await person(id)).summary?.text === "Runs the beds");

    row = "F5"; // a tag put back
    await page.getByRole("button", { name: "Remove concern:first", exact: true }).click();
    const back = page.getByRole("button", { name: "Put it back" });
    await back.waitFor({ timeout: 5000 });
    held = await hold(true);
    await back.click();
    await held.asked;
    held.go();
    const said = await page.locator(".error", { hasText: "Refused by the test" }).waitFor({ timeout: 5000 }).then(() => true, () => false);
    check("a refused “Put it back” says why, and stays to try again", said && (await back.count()) === 1);
    await back.click();
    await back.waitFor({ state: "detached", timeout: 5000 });
    check("and works on the next try, the refusal gone", labels(await person(id), "concern").length === 2 && !(await page.locator(".error", { hasText: "Refused by the test" }).count()));

    row = "N1"; // the page's order: notes with the box on top, then the timeline
    const headings = await page.locator(".rx-columns h2").allTextContents();
    check("Notes, then Timeline", headings.map((h) => h.trim()).join() === "Notes,Timeline", headings);
    const start = page.getByRole("button", { name: /^(Add a note about|Finish your note)/ });
    check("the box that adds one is first", await start.evaluate((el) => el.closest("section").querySelector("button") === el));

    row = "N2"; // a draft note: closed, left and reloaded, refused, saved
    await start.click();
    const note = page.getByLabel("Note about Wren Hart");
    await note.fill("Likes **early** calls");
    // A thread this page does not list, as one that is no longer readable here.
    await page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ ...JSON.parse(localStorage.getItem(k)), thread: "th_gone" })), `mue:draft:rolodex-note:${id}`);
    await note.press("Escape");
    check("closing the box keeps the draft and gives the button the focus", (await start.textContent()) === "Finish your note" && (await start.evaluate((el) => document.activeElement === el)));
    await page.goto(`${BASE}/rolodex/${other}`);
    await page.getByRole("button", { name: "Add a note about Rosa" }).waitFor({ timeout: 10000 });
    await page.goto(`${BASE}/rolodex/${id}`);
    await start.click();
    check("it comes back with its text and its thread", (await note.inputValue()) === "Likes **early** calls" && (await page.getByLabel("Linked thread").inputValue()) === "th_gone");
    await refetch();
    check("a refetch keeps both and the focus", (await note.inputValue()) === "Likes **early** calls" && (await note.evaluate((el) => document.activeElement === el)));
    await page.getByRole("button", { name: "Add note" }).click();
    await page.locator(".rx-note-form [role=alert]").waitFor({ timeout: 5000 });
    check("a thread that cannot be linked is refused, never dropped, and the text stays", (await note.inputValue()) === "Likes **early** calls" && !(await person(id)).notes.length);
    await page.getByLabel("Linked thread").selectOption("");
    await page.getByRole("button", { name: "Add note" }).click();
    await note.waitFor({ state: "detached", timeout: 5000 });
    check("saved, drawn as Markdown, and the draft is gone", (await page.locator(".rx-note-body strong").textContent()) === "early" && (await start.textContent()).startsWith("Add a note") && (await person(id)).notes[0]?.body === "Likes **early** calls");

    row = "N3"; // editing one
    await page.locator(".rx-note").getByRole("button", { name: "Edit this note" }).click();
    const edit = page.getByLabel("Edit note");
    await edit.fill("Likes late calls");
    const area = await edit.elementHandle();
    await refetch();
    check("a refetch keeps the input, the focus and the text", await area.evaluate((el) => el.isConnected && document.activeElement === el && el.value === "Likes late calls"));
    const asked = page.waitForEvent("dialog", { timeout: 5000 }).then(async (d) => { await d.dismiss(); return true; }, () => false);
    await page.getByRole("link", { name: "Rolodex" }).first().click({ noWaitAfter: true });
    check("leaving asks first, and staying keeps it", (await asked) && (await edit.inputValue()) === "Likes late calls");
    held = await hold(true, "/v1/email/contact-notes/");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await held.asked;
    held.go();
    await page.locator(".rx-note [role=alert]", { hasText: "Refused by the test" }).waitFor({ timeout: 5000 });
    check("a refused save keeps the text", (await edit.inputValue()) === "Likes late calls");
    // A live update reads the person just before the save, and its answer comes after the save's. What is read later waits
    // until the check is done: it would hide a wrong answer.
    const theirs = (u) => u.pathname === `/v1/email/contacts/${id}`;
    let isRead, answerOld, answerRest, first = true;
    const wasRead = new Promise((r) => (isRead = r)), oldGate = new Promise((r) => (answerOld = r)), restGate = new Promise((r) => (answerRest = r));
    await page.route(theirs, async (route) => {
      if (!first) { await restGate; return route.fallback(); }
      first = false;
      const response = await route.fetch();
      isRead();
      await oldGate;
      await route.fulfill({ response });
    });
    await api("PATCH", `/v1/email/contacts/${other}`, { summary: `Changed ${Date.now()}` });
    await wasRead;
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await edit.waitFor({ state: "detached", timeout: 5000 });
    const shown = async () => `${(await page.locator(".rx-note-body").textContent()).trim()}${(await page.locator(".rx-note-head").textContent()).includes("edited") ? ", edited" : ""}`;
    const atOnce = await shown();
    answerOld();
    await page.waitForTimeout(300);
    const later = await shown();
    check("the saved note shows at once, and an older read does not bring the old one back", atOnce === "Likes late calls, edited" && later === atOnce, [atOnce, later]);
    answerRest();
    check("and is saved on the next try, marked as edited", (await person(id)).notes[0]?.body === "Likes late calls" && (await page.locator(".rx-note-head").textContent()).includes("edited"));

    row = "N4"; // deleted, and put back
    await page.getByRole("button", { name: "Delete this note" }).click();
    await page.getByText("Removed the note “Likes late calls”.").waitFor({ timeout: 5000 });
    check("a deleted note is gone, and Put it back has the focus", !(await page.locator(".rx-note").count()) && (await back.evaluate((el) => document.activeElement === el)));
    await back.click();
    await page.locator(".rx-note").waitFor({ timeout: 5000 });
    check("put back as it was", (await person(id)).notes[0]?.body === "Likes late calls");

    row = "N6"; // to a colleague while a change is still being saved
    for (const x of [id, other]) await api("PATCH", `/v1/email/contacts/${x}`, { company: "Hazel Lane" });
    const mate = (who) => page.locator(".rx-mate", { hasText: who });
    const heading = (who) => page.getByRole("heading", { level: 1, name: who }).waitFor({ timeout: 5000 });
    const answered = (path) => page.waitForResponse((r) => r.request().method() !== "GET" && new URL(r.url()).pathname.startsWith(path), { timeout: 10000 });
    const toWren = async () => { await mate("Wren Hart").click(); await heading("Wren Hart"); await mate("Rosa").waitFor({ timeout: 5000 }); };
    for (const refuse of [false, true]) {
      const how = refuse ? "a refused save" : "a save";
      await mate("Rosa").waitFor({ timeout: 5000 });
      await start.click();
      await note.fill(`About Wren, ${how}`);
      held = await hold(refuse, `/v1/email/contacts/${id}/notes`);
      await page.getByRole("button", { name: "Add note", exact: true }).click();
      await held.asked;
      await mate("Rosa").click();
      await heading("Rosa");
      await page.getByRole("button", { name: "Add a note about Rosa" }).waitFor({ timeout: 5000 });
      // What the live feed reads again would hide a wrong answer: only the held one arrives here.
      const reads = (u) => u.pathname === `/v1/email/contacts/${other}`;
      await page.route(reads, (route) => (route.request().method() === "GET" ? undefined : route.fallback()));
      const landed = answered(`/v1/email/contacts/${id}/notes`);
      held.go();
      await (await landed).finished();
      await page.waitForTimeout(150);
      check(`${how} answered on a colleague's page changes nothing there`, (await page.locator("h1").textContent()) === "Rosa" && (await page.locator(".rx-person-address").textContent()).startsWith("rosa@")
        && !(await page.locator(".rx-note").count()) && !(await page.locator(".rx-person [role=alert]").count()) && !(await page.locator(".rx-said, .rx-undone").count()));
      await page.unroute(reads);
      await page.getByRole("button", { name: "Add a note about Rosa" }).click();
      await page.getByLabel("Note about Rosa").fill(`About Rosa, after ${how}`);
      const saved = answered(`/v1/email/contacts/${other}/notes`);
      await page.getByRole("button", { name: "Add note", exact: true }).click();
      await saved;
      await page.locator(".rx-note", { hasText: `About Rosa, after ${how}` }).waitFor({ timeout: 5000 });
      check(`a note typed there after ${how} is on them alone`, (await person(other)).notes.some((x) => x.body === `About Rosa, after ${how}`) && !(await person(id)).notes.some((x) => x.body.startsWith("About Rosa")));
      check(`${how} for the first person went to them`, (await person(id)).notes.some((x) => x.body === `About Wren, ${how}`) === !refuse && !(await person(other)).notes.some((x) => x.body.startsWith("About Wren")));
      await page.locator('[aria-label="Actions for Rosa"]').click();
      await page.getByRole("button", { name: "Ignore", exact: true }).click();
      await page.locator(".rx-banner").waitFor({ timeout: 5000 });
      check("Ignore there is theirs", !!(await person(other)).ignored && !(await person(id)).ignored);
      await page.locator(".rx-banner").getByRole("button", { name: "Un-ignore" }).click();
      await page.locator(".rx-banner").waitFor({ state: "detached", timeout: 5000 });
      for (const n of (await person(other)).notes) await api("DELETE", `/v1/email/contact-notes/${n.id}`);
      await toWren();
    }
    await start.click();
    check("the refused note is still in the box of the person it is about", (await note.inputValue()) === "About Wren, a refused save");
    await note.fill("");
    await note.press("Escape");

    // A draft linked to a thread, while its save is slow or happens in another tab. The page is told of a thread the server
    // does not have, so the held save is sent on without it: what counts here is what the box keeps.
    const linkable = { id: "th_deal", title: "Contract terms", channel_path: "deals" };
    await ctx.route((u) => u.pathname === `/v1/email/contacts/${id}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), mail: [linkable] } });
    });
    const noted = async (body) => (await person(id)).notes.filter((x) => x.body === body).length;
    /** Opens the person anew in a tab, and reads what the box holds. */
    const reopened = async (tab) => {
      await tab.goto(`${BASE}/rolodex/${id}`);
      await tab.getByRole("button", { name: /^(Add a note about|Finish your note)/ }).click();
      return { text: await tab.getByLabel("Note about Wren Hart").inputValue(), thread: await tab.getByLabel("Linked thread").inputValue() };
    };
    const linkedOrEmpty = (b) => !b.text || b.thread === linkable.id;
    const addNote = page.getByRole("button", { name: "Add note", exact: true });

    row = "N7"; // the same linked draft in two tabs, saved in the first
    await reopened(page);
    await note.fill("Secret A");
    await page.getByLabel("Linked thread").selectOption(linkable.id);
    const second = await ctx.newPage();
    let box2 = await reopened(second);
    check("a second tab has the text and its thread", box2.text === "Secret A" && box2.thread === linkable.id, box2);
    held = await hold(false, `/v1/email/contacts/${id}/notes`, { body: "Secret A" });
    held.go();
    await addNote.click();
    await note.waitFor({ state: "detached", timeout: 5000 });
    await second.getByLabel("Note about Wren Hart").press("End");
    await second.keyboard.type(" and more");
    box2 = await reopened(second);
    check("typing on in the second tab never keeps the text without its thread", linkedOrEmpty(box2), box2);
    await second.getByLabel("Note about Wren Hart").fill("");
    await second.getByLabel("Linked thread").selectOption("");
    await second.close();

    row = "N8"; // left while the note is being saved, and back before the answer
    for (const refuse of [true, false]) {
      const text = refuse ? "Secret B" : "Secret C";
      await reopened(page);
      await note.fill(text);
      await page.getByLabel("Linked thread").selectOption(linkable.id);
      held = await hold(refuse, `/v1/email/contacts/${id}/notes`, { body: text });
      await addNote.click();
      await held.asked;
      await mate("Rosa").click();
      await heading("Rosa");
      await page.goBack();
      await heading("Wren Hart");
      await start.click();
      check("back before the answer, the text is there and cannot be saved again or changed", (await note.inputValue()) === text && (await addNote.isDisabled()) && !(await note.isEditable()));
      const landed = answered(`/v1/email/contacts/${id}/notes`);
      held.go();
      await (await landed).finished();
      await page.waitForTimeout(150);
      if (refuse) {
        check("a refused save says why, and keeps the text and its thread to try again", (await note.inputValue()) === text && (await page.getByLabel("Linked thread").inputValue()) === linkable.id
          && (await addNote.isEnabled()) && (await page.locator(".rx-note-form [role=alert]", { hasText: "Refused by the test" }).count()) === 1 && !(await noted(text)));
      } else {
        check("a save empties the box, and there is one note", !(await note.inputValue()) && !(await page.getByLabel("Linked thread").inputValue()) && (await noted(text)) === 1, await note.inputValue());
      }
      await note.press("End");
      await page.keyboard.type(" and more");
      const b = await reopened(page);
      // After a save the box starts anew: only what was typed since is in it.
      check("typing on and reloading never keeps the old text without its thread", refuse ? b.text === `${text} and more` && b.thread === linkable.id : b.text === " and more" && !b.thread, b);
    }
    await note.fill("");
    await note.press("Escape");

    row = "N5"; // the timeline's filter
    await page.getByRole("button", { name: /^Email/ }).click();
    check("nothing under Email", await page.getByText("Nothing under Email yet.").isVisible());
    await page.getByRole("button", { name: /^Changes/ }).click();
    check("what was written is under Changes, notes are not", (await page.locator(".rx-ev").count()) > 0 && !(await page.locator(".rx-time").textContent()).includes("late calls"));

    // An email thread: a real one in #general, whose mail is added to what the page reads (this server receives none).
    const { address, notes } = await person(id);
    for (const n of notes) if (n.body !== "Likes late calls") await api("DELETE", `/v1/email/contact-notes/${n.id}`);
    thread = (await api("POST", "/v1/channels/general/threads", { title: `Beds ${P}`, body: "The beds are dry." })).id;
    await api("POST", `/v1/threads/${thread}/messages`, { body: "Second mail." });
    const inThread = `/v1/threads/${thread}`;
    let may = true, slow;
    const asEmail = (p) => p.route((u) => u.pathname === inThread, async (route) => {
      await slow;
      const response = await route.fetch(), t = await response.json();
      const mail = (m) => [m.id, { receipt: m.id, from: address, name: "Wren Hart", not_participant: false, subject: "Beds", eml: null, reopened: false, reopen_refused: null }];
      await route.fulfill({ response, json: { ...t, email: {
        address: "help@in.example", from: null, started_by: address, started_by_name: "Wren Hart", can_rolodex: may, can_draft: false, can_send: false, can_follow_up: false,
        senders: [], correspondents: [], names: {}, drafts: [], sent: {}, inbound: Object.fromEntries(t.messages.slice(0, 2).map(mail)),
      } } });
    });
    await asEmail(page);
    const card = page.locator(".person-card:not([hidden])"), who = page.locator(".thread-head .person-name"), glance = page.locator(".person-line");
    const where = () => page.evaluate(() => [scrollY, ...[...document.querySelectorAll(".mail-card")].map((el) => el.getBoundingClientRect().top)].join());

    row = "C1"; // the card opens and closes where the reader is
    await page.goto(`${BASE}/t/${thread}`);
    await glance.getByText("Site lead at Hazel Lane").waitFor({ timeout: 15000 });
    const initials = await page.locator(".mail-avatar").allTextContents();
    check("one set of initials, from the name", initials.length === 3 && initials.every((x) => x === "WH"), initials);
    check("the head says who they are in one line", (await glance.textContent()) === "Wren Hart · Site lead at Hazel Lane · Runs the beds · 1 note", await glance.textContent());
    const stood = await where();
    let readOn;
    slow = new Promise((r) => (readOn = r));
    const rereads = page.waitForRequest((r) => r.method() === "GET" && new URL(r.url()).pathname === inThread, { timeout: 10000 });
    await api("POST", `/v1/threads/${thread}/messages`, { body: "Said meanwhile." });
    await rereads;
    await page.waitForTimeout(100);
    const during = await where();
    check("a live update being read moves nothing", during === stood, [stood, during]);
    await who.click();
    await card.getByText("Likes late calls").waitFor({ timeout: 5000 });
    const opened = await where();
    check("nothing moved", opened === stood, [stood, opened]);
    slow = undefined;
    readOn();
    await page.locator(".msg", { hasText: "Said meanwhile." }).waitFor({ timeout: 10000 });
    const after = await where();
    check("nor once it is read", after === stood, [stood, after]);
    check("their line, and their other tags only", (await card.locator(".rx-role").textContent()).startsWith("Site lead at Hazel Lane") && (await card.locator(".rx-tag-name").allTextContents()).every((x) => x.startsWith("concern:")));
    await page.keyboard.press("Escape");
    check("Escape closes it and gives the name the focus", !(await card.count()) && (await who.evaluate((el) => document.activeElement === el)));
    await page.locator(".mail-card .person-name").nth(1).click();
    const under = await page.evaluate(() => document.querySelector(".person-card").getBoundingClientRect().left - document.querySelectorAll(".mail-card .person-name")[1].getBoundingClientRect().left);
    check("another name of theirs opens it there", (await card.count()) === 1 && Math.abs(under) < 1, under);

    row = "C2"; // half-typed, closed, opened again
    await card.getByRole("button", { name: "Add note" }).click();
    const cardNote = card.getByLabel("Note about Wren Hart"), cardSummary = card.getByLabel("Summary, one line");
    await cardNote.fill("Has a spare hose");
    await card.getByRole("button", { name: "Edit the summary" }).click();
    await cardSummary.fill("Half a summary");
    check("it says who will read the note, and offers no other thread", (await card.locator(".rx-readers").textContent()) === "Readable by everyone who can read #general" && !(await card.getByLabel("Linked thread").count()));
    await page.locator(".thread-head h1").click();
    check("a click elsewhere closes it", !(await card.count()));
    await glance.click();
    check("both are there again", (await cardNote.inputValue()) === "Has a spare hose" && (await cardSummary.inputValue()) === "Half a summary");
    const post = await api("POST", `/v1/threads/${thread}/messages`, { body: "Said while the card is open" });
    await page.locator(".msg", { hasText: "Said while the card is open" }).waitFor({ timeout: 10000 });
    check("a new post leaves the open card as it is", (await card.count()) === 1 && (await cardSummary.inputValue()) === "Half a summary");
    // An older window of the thread, as its Older messages link opens it.
    await page.evaluate((href) => { const a = Object.assign(document.createElement("a"), { href }); document.getElementById("root").append(a); a.click(); a.remove(); }, `/t/${thread}?before=${post.id}`);
    await page.locator(".msg", { hasText: "Said while the card is open" }).waitFor({ state: "detached", timeout: 10000 });
    if (!(await card.count())) await glance.click();
    check("and so does an older window of the thread", (await cardNote.inputValue()) === "Has a spare hose" && (await cardSummary.count()) === 1 && (await cardSummary.inputValue()) === "Half a summary");
    await cardSummary.press("Escape");
    check("Escape in a form closes the form only", (await card.count()) === 1 && !(await cardSummary.count()));

    row = "C3"; // a note from the thread
    held = await hold(true, `/v1/email/contacts/${id}/notes`);
    await card.getByRole("button", { name: "Add note", exact: true }).click();
    await held.asked;
    held.go();
    await card.locator(".rx-note-form [role=alert]", { hasText: "Refused by the test" }).waitFor({ timeout: 5000 });
    check("a refused note says why and stays", (await cardNote.inputValue()) === "Has a spare hose");
    await card.getByRole("button", { name: "Add note", exact: true }).click();
    await card.getByText("From this thread").waitFor({ timeout: 5000 });
    check("saved, linked to the thread, and counted in the head", (await person(id)).notes[0]?.thread?.id === thread && (await glance.textContent()).endsWith("2 notes"));
    for (const body of ["Third", "Fourth"]) await api("POST", `/v1/email/contacts/${id}/notes`, { body });
    await card.getByRole("link", { name: "All 4 notes" }).waitFor({ timeout: 10000 });
    check("the last three, and a link to them all", (await card.locator(".rx-note").count()) === 3);
    await card.getByRole("link", { name: "Open Wren Hart in Rolodex" }).click();
    await heading("Wren Hart");
    const listed = page.locator(".rx-note", { hasText: "Has a spare hose" });
    check("on their page, with its thread", (await listed.getByRole("link", { name: `Beds ${P}` }).count()) === 1 && !(await page.locator(".person-card").count()));

    row = "C4"; // not loaded, not allowed
    let down = true;
    const read = (u) => u.pathname === `/v1/email/contacts/${encodeURIComponent(address)}`;
    await page.route(read, (route) => (down ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "busy", title: "Refused by the test", status: 503 }) }) : route.continue()));
    await page.goto(`${BASE}/t/${thread}`);
    await who.click();
    await card.locator("[role=alert]", { hasText: "Refused by the test" }).waitFor({ timeout: 10000 });
    check("the page stands, and the card names them", (await card.getByRole("heading", { name: "Wren Hart" }).count()) === 1 && (await page.locator(".mail-card").count()) === 2);
    down = false;
    await card.getByRole("button", { name: "Try again" }).click();
    await card.getByText("Fourth").waitFor({ timeout: 5000 });
    check("Try again loads it", !(await card.locator("[role=alert]").count()));
    may = false;
    await page.reload();
    await page.locator(".mail-card").first().waitFor({ timeout: 10000 });
    check("without Rolodex the name is plain text", !(await page.locator("[data-person-card]").count()) && (await page.locator(".mail-who").first().textContent()).startsWith("Wren Hart"));
    may = true;

    row = "C5"; // a phone
    const phone = await ctx.newPage();
    phone.on("pageerror", (e) => errors.push(String(e)));
    await phone.setViewportSize({ width: 390, height: 844 });
    await asEmail(phone);
    await phone.goto(`${BASE}/t/${thread}`);
    await phone.locator(".thread-head .person-name").click();
    const sheet = phone.locator(".person-card.is-sheet:not([hidden])");
    await sheet.getByText("Fourth").waitFor({ timeout: 10000 });
    const box5 = await sheet.boundingBox(), shut = () => phone.evaluate(() => document.getElementById("root").inert);
    check("a sheet at the bottom, over a page that takes no focus", Math.round(box5.y + box5.height) === 844 && (await shut()));
    await phone.mouse.click(200, 30);
    check("a tap above closes it and frees the page", !(await sheet.count()) && !(await shut()));
    await phone.close();

    row = "G1"; // a group nobody declared
    const names = (c) => c.tags.map((t) => t.tag), options = page.locator(".rx-option");
    const option = (tag) => options.filter({ hasText: tag });
    const openBox = async (who, name) => { await page.goto(`${BASE}/rolodex/${who}`); await heading(name); const known = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/email/contact-tags"); await page.getByRole("button", { name: "Add tag", exact: true }).click(); await (await known).finished(); };
    await openBox(id, "Wren Hart");
    await box.fill("technical:yes");
    check("the box offers it as a new group, with nothing wrong", (await options.allTextContents()).join() === "technical:yesNew group" && !(await page.locator(".rx-tag-box [role=alert]").count()), await options.allTextContents());
    await box.press("Enter");
    await page.locator(".rx-tag", { hasText: "technical:yes" }).waitFor({ timeout: 5000 });
    await box.fill("Tech Stack: Rust");
    check("a group's name is made a slug, and says so", (await page.locator(".rx-saved").textContent()) === "Saved as tech-stack:rust");
    await option("tech-stack:rust").click();
    await page.locator(".rx-tag", { hasText: "tech-stack:rust" }).waitFor({ timeout: 5000 });
    await box.fill("Cares about: Aphids");
    check("a declared group's name on screen is that group", (await option("concern:aphids").count()) === 1 && (await page.locator(".rx-saved").textContent()) === "Saved as concern:aphids");
    await box.fill("東京:x");
    check("a name no group can have says why", (await page.locator(".rx-tag-box [role=alert]").textContent()).includes("cannot name a group") && !(await options.count()));
    const now = names(await person(id));
    check("both are saved", now.includes("technical:yes") && now.includes("tech-stack:rust"), now);
    await openBox(other, "Rosa");
    const offered = await options.allTextContents();
    check("someone else is offered the groups in use, after the declared ones, A–Z", offered.slice(-2).join() === "tech-stack:Tech stack,technical:Technical" && offered[0] === "company:Company", offered);
    await option("technical:").click();
    check("its values are suggested", (await box.inputValue()) === "technical:" && (await option("technical:yes").textContent()) === "technical:yes1 person");
    await box.pressSequentially("no");
    check("and another can be added", (await options.allTextContents()).join() === "technical:noNew tag", await options.allTextContents());
    await box.press("Enter");
    await page.locator(".rx-tag", { hasText: "technical:no" }).waitFor({ timeout: 5000 });

    row = "G2"; // found by it
    const facet = page.locator(".facet", { has: page.getByRole("heading", { name: "Technical", exact: true }) }), found = async () => (await page.locator(".rx-row-name").allTextContents()).join();
    await page.goto(`${BASE}/rolodex`);
    await facet.waitFor({ timeout: 10000 });
    const titles = await page.locator(".facet-title").allTextContents();
    check("the rail has it after the declared groups, A–Z", titles.slice(-2).join() === "Tech stack,Technical" && titles[0] === "Company", titles);
    const picks = await facet.locator(".facet-pick").allTextContents();
    check("with each value's count, and Not set last", picks.slice(0, 2).join() === "No1,Yes1" && (picks[2] ?? "Not set").startsWith("Not set"), picks);
    await facet.getByRole("button", { name: /^Yes/ }).click();
    check("a value filters", (await found()) === "Wren Hart" && page.url().includes("tag=technical%3Ayes"), await found());
    await facet.getByRole("button", { name: /^No\s*1/ }).click();
    check("two of one group are either", (await found()).split(",").sort().join() === "Rosa,Wren Hart", await found());
    await page.goto(`${BASE}/rolodex?tag=technical:`);
    await page.locator(".facet-chips").getByText("Not set").waitFor({ timeout: 10000 });
    check("Not set leaves both out", !/Rosa|Wren/.test(await found()), await found());
    await page.goto(`${BASE}/rolodex`);
    await page.getByRole("searchbox").fill("yes");
    await page.getByRole("group", { name: "Narrow to a tag that matches" }).getByRole("button", { name: /Technical: Yes/ }).click();
    check("Narrow to offers it", (await found()) === "Wren Hart" && !(await page.getByRole("searchbox").inputValue()), await found());
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: /^Filters/ }).click();
    check("the phone's sheet has it, with no sideways scroll", (await facet.isVisible()) && (await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)));
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const [who, tag] of [[id, "tech-stack:rust"], [other, "technical:no"]]) await api("DELETE", `/v1/email/contacts/${who}/tags/${encodeURIComponent(tag)}`);

    /** Does `act`, an undo or a redo, and replaces the page's read after it with a later one, as a live update does. The later one waits for `open`. */
    const replaced = async (is, summary, act) => {
      let pending = [];
      await page.route(is, (route) => (route.request().method() === "GET" && pending ? new Promise((done) => pending.push(() => done(route.fallback()))) : route.fallback()));
      const reads = async (n) => { for (const end = Date.now() + 10_000; pending.length < n; await page.waitForTimeout(20)) if (Date.now() > end) throw new Error(`read ${pending.length} times, not ${n}`); };
      const answer = page.waitForResponse((r) => r.request().method() !== "GET" && r.url().endsWith("/undone"), { timeout: 10000 });
      await act();
      await (await answer).finished();
      await page.waitForTimeout(100);
      await reads(1);
      const before = pending.length;
      await api("PATCH", `/v1/email/contacts/${other}`, { summary });
      await reads(before + 1);
      await page.waitForTimeout(500);
      for (const go of pending.splice(0, pending.length - 1)) go();
      await page.waitForTimeout(300);
      return { open: () => { const rest = pending; pending = null; for (const go of rest) go(); } };
    };

    row = "P1"; // an update suggested on a person's page
    /** Rosa's tags beside the company the rows above gave them. */
    const put = (x) => x.tags.map((t) => t.tag).filter((t) => !t.startsWith("company:"));
    await page.goto(`${BASE}/rolodex/${other}`);
    await heading("Rosa");
    await page.locator('[aria-label="Actions for Rosa"]').click();
    await page.getByRole("button", { name: "Suggest an update…" }).click();
    const suggest = page.getByRole("form", { name: "Suggest an update for Rosa" });
    for (const tag of ["stage:Trial", "concern:Slugs"]) { await suggest.getByLabel("Add a tag").fill(tag); await page.keyboard.press("Enter"); await suggest.getByLabel(`Remove ${tag.toLowerCase()}`).waitFor({ timeout: 5000 }); }
    await suggest.getByLabel("Note").fill("Wants copper tape");
    await suggest.getByRole("button", { name: "Suggest", exact: true }).click();
    await page.getByRole("link", { name: "Decide in Needs me" }).waitFor({ timeout: 10000 });
    c = await person(other);
    check("it waits, and nothing is on them", !put(c).length && !c.notes.length && (await page.locator(".rx-proposed").textContent()).includes("suggests 2 tags and a note"), await page.locator(".rx-proposed").textContent());

    row = "P2"; // deciding it, while things change and saving fails
    await page.getByRole("link", { name: "Decide in Needs me" }).click();
    const waits = page.getByRole("region", { name: "Contact update: Rosa" }), decided = page.getByRole("region", { name: "Contact update decided: Rosa" });
    await waits.waitFor({ timeout: 10000 });
    await waits.getByLabel("Add stage:trial").uncheck();
    await waits.getByRole("button", { name: "Change concern:slugs" }).click();
    await waits.getByLabel("concern: value").fill("Concern: Slugs and snails");
    check("the group typed again is not part of the value", (await waits.getByLabel("Add concern:slugs-and-snails").count()) === 1);
    await waits.getByLabel("concern: value").fill("Slugs and snails");
    const again = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/needs-me" && !r.url().includes("count"), { timeout: 10000 });
    await api("PATCH", `/v1/email/contacts/${other}`, { summary: "Grows hostas" });
    await (await again).finished();
    await waits.getByText("Grows hostas").waitFor({ timeout: 5000 });
    check("a live update keeps the ticks, the change and the focus", (await waits.getByLabel("concern: value").inputValue()) === "Slugs and snails" && !(await waits.getByLabel("Add stage:trial").isChecked())
      && (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "concern: value");
    const accepts = (u) => u.pathname === `/v1/email/contacts/${other}/proposals/accept`;
    await page.route(accepts, (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "busy", title: "Refused by the test", status: 503 }) }));
    await waits.getByRole("button", { name: "Accept 2 of 3" }).click();
    await waits.locator("[role=alert]", { hasText: "Refused by the test" }).waitFor({ timeout: 5000 });
    check("a refusal keeps the card as it was", (await waits.getByLabel("concern: value").inputValue()) === "Slugs and snails");
    await page.unroute(accepts);
    await waits.getByRole("button", { name: "Accept 2 of 3" }).click();
    await decided.waitFor({ timeout: 5000 });
    c = await person(other);
    check("only what is ticked is written, as changed", put(c).join() === "concern:slugs-and-snails" && c.notes.length === 1, put(c));
    check("it says so", /Added concern:slugs-and-snails and a note to Rosa\. Left out 1 update\./.test(await decided.textContent()), await decided.textContent());

    row = "P3"; // undone, redone, dismissed
    await decided.getByRole("button", { name: "Undo" }).click();
    await waits.waitFor({ timeout: 5000 });
    c = await person(other);
    check("Undo takes it off, and it waits again", !put(c).length && !c.notes.length && !(await decided.count()));
    const undid = async () => (await waits.locator(".rx-again").textContent()).replace(/\s+/g, " ");
    check("the line says accepting was undone, though the first row was left out", / undid accepting these /.test(await undid()), await undid());
    // Redo reads the list again, and that read is replaced: meanwhile the page has the list from before, where the decision
    // is still undone.
    const needsMe = await replaced((u) => u.pathname === "/v1/needs-me" && !u.searchParams.has("count"), "Grows hostas and moss", () => waits.getByRole("button", { name: "Redo" }).click());
    const stayed = await decided.count();
    needsMe.open();
    await decided.waitFor({ timeout: 5000 }).catch(() => {});
    check("Redo shows the decision while the list is still the one from before it, and after", stayed === 1 && (await decided.count()) === 1 && !(await waits.count()), [stayed, await decided.count()]);
    await decided.getByRole("button", { name: "Undo" }).click();
    await waits.waitFor({ timeout: 5000 });
    check("undone once more, it waits again", !(await decided.count()) && !put(await person(other)).length);
    await waits.getByRole("button", { name: "Redo" }).click();
    await decided.waitFor({ timeout: 5000 });
    c = await person(other);
    check("Redo puts it back", put(c).length === 1 && c.notes.length === 1 && !(await waits.count()));
    await api("POST", `/v1/email/contacts/${other}/proposals`, { tags: ["role:Gardener"] });
    await waits.waitFor({ timeout: 10000 });
    check("one that comes later has a card of its own", (await waits.locator(".rx-pick").count()) === 1 && (await decided.count()) === 1);
    await waits.getByRole("button", { name: "Dismiss" }).click();
    await decided.getByText("Dismissed the update").waitFor({ timeout: 5000 });
    c = await person(other);
    check("Dismiss writes nothing", put(c).length === 1);
    await decided.getByRole("button", { name: "Undo" }).click();
    await waits.waitFor({ timeout: 5000 });
    check("a dismissal undone says so", / undid leaving out this /.test(await undid()), await undid());
    await api("POST", `/v1/email/contacts/${other}/proposals`, { tags: ["concern:Aphids", "concern:Beetles"] });
    await waits.getByLabel("Add concern:beetles").waitFor({ timeout: 10000 });
    await waits.getByRole("button", { name: "Change concern:aphids" }).click();
    await waits.getByLabel("concern: value").fill("Beetles");
    const twins = waits.getByLabel("Add concern:beetles"), ticks = async () => [await twins.nth(0).isChecked(), await twins.nth(1).isChecked()].join();
    await twins.nth(1).uncheck();
    const without = await ticks();
    await twins.nth(0).check();
    check("one tag twice on a card has one tick", without === "false,false" && (await ticks()) === "true,true", [without, await ticks()]);
    await waits.getByLabel("concern: value").fill("");
    // A configured label typed in Change is its value, as the server writes it, and shares that tag's tick.
    const inbox = (u) => u.pathname === "/v1/needs-me";
    await page.route(inbox, async (route) => { const response = await route.fetch(), json = await response.json(); await route.fulfill({ response, json: { ...json, rolodex_groups: [{ group: "concern", labels: { beetles: "Shiny bugs" } }] } }); });
    const labelled = page.waitForResponse((r) => inbox(new URL(r.url())), { timeout: 10000 });
    await api("PATCH", `/v1/email/contacts/${other}`, { summary: "Grows hostas and ferns" });
    await (await labelled).finished();
    await waits.getByText("Grows hostas and ferns").waitFor({ timeout: 5000 });
    await waits.getByLabel("concern: value").fill("Shiny bugs");
    const count = await twins.count();
    await twins.nth(1).uncheck();
    check("a label typed in Change is its tag, with one tick", count === 2 && (await ticks()) === "false,false", [count, await ticks()]);
    await page.unroute(inbox);
    await waits.getByLabel("concern: value").fill("");
    await waits.getByRole("button", { name: "Dismiss" }).click();
    await decided.getByText("Dismissed all 3 updates").waitFor({ timeout: 5000 });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    await page.setViewportSize({ width: 390, height: 844 });
    check("no sideways scroll on a phone", await fits());
    await page.setViewportSize({ width: 1440, height: 900 });

    row = "A1"; // what an agent wrote itself is marked, and says why
    const { bot, title, mue } = await agentRun(), rosa = `rosa@${P}.example`, why = ["--evidence", "They asked for a trial"];
    for (const args of [["tag", rosa, "stage:trial", ...why], ["tag", rosa, "role:Head gardener", ...why], ["note", "add", rosa, "--body", "Wants a trial in May", ...why]]) {
      const r = await mue("contacts", ...args);
      if (r.code) throw new Error(`mue contacts ${args.join(" ")}: ${r.out}`);
    }
    await page.goto(`${BASE}/rolodex/${other}`);
    await heading("Rosa");
    const chip = page.locator(".rx-tag", { hasText: "trial" }), source = page.getByRole("group", { name: "Where stage:trial came from" });
    await chip.locator(".rx-tag-name").click();
    await source.getByRole("link", { name: title }).waitFor({ timeout: 10000 });
    const told = await source.textContent();
    check("the tag says who, why, from which thread, and by what right", ["Thread", `Added by @${bot}`, "They asked for a trial", `@${bot} is allowed by Configuration`].every((x) => told.includes(x)), told);
    await page.locator(".rx-role .rx-line-mark").click();
    await page.getByRole("group", { name: "Where role:head-gardener came from" }).getByRole("link", { name: title }).waitFor({ timeout: 5000 });
    check("so does the role on the line", (await page.locator(".rx-role").textContent()).startsWith("Head gardener"));
    const event = page.locator(".rx-ev.is-agent");
    check("one row in the timeline for all three", (await event.count()) === 1 && /added.*stage:trial.*and a note/.test(await event.textContent()), await event.allTextContents());

    row = "A2"; // Undo on the tag, and it sticks
    const undone = page.locator(".rx-undone", { hasText: "stage:trial" });
    const rosas = await replaced((u) => u.pathname === `/v1/email/contacts/${other}`, "Grows hostas and sedge", () => chip.getByRole("button", { name: `Undo stage:trial, added by @${bot}` }).click());
    await undone.waitFor({ timeout: 5000 });
    check("the tag goes when the page says so, though a later read is still under way", !(await chip.count()));
    rosas.open();
    check("the tag is off, the rest stays", !put(await person(other)).includes("stage:trial") && put(await person(other)).includes("role:head-gardener") && !(await chip.count()));
    const refused = await mue("contacts", "tag", rosa, "stage:trial", ...why);
    check("the agent cannot add it again from the same thread", refused.code !== 0 && /decided against stage:trial/.test(refused.out), refused.out);
    await undone.getByRole("button", { name: "Redo" }).click();
    await chip.waitFor({ timeout: 5000 });
    check("Redo puts it back, still the agent's", (await person(other)).tags.find((t) => t.tag === "stage:trial")?.agent === true);

    row = "A3"; // What's new
    await page.goto(`${BASE}/rolodex`);
    await page.locator('[aria-label="More in Rolodex"]').click();
    await page.getByRole("link", { name: /^What's new/ }).click();
    const change = page.locator(".rx-new", { hasText: `@${bot}` });
    await change.waitFor({ timeout: 10000 });
    check("one row for the change, under Today, with why", (await change.count()) === 1 && (await page.getByRole("region", { name: "Today" }).locator(change).count()) === 1 && /to Rosa.*They asked for a trial/s.test(await change.textContent()), await change.textContent());
    await change.getByRole("button", { name: `Undo @${bot}'s change to Rosa` }).click();
    await change.getByText("Undone by you").waitFor({ timeout: 5000 });
    c = await person(other);
    check("Undo takes back all of it, and the row says so", !put(c).some((t) => ["stage:trial", "role:head-gardener"].includes(t)) && !c.notes.some((n) => n.agent));
    for (const [width, height] of [[1440, 900], [1024, 768], [768, 1024], [390, 844]]) {
      await page.setViewportSize({ width, height });
      check(`no sideways scroll at ${width}`, await fits());
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await change.getByRole("button", { name: `Redo @${bot}'s change to Rosa` }).click();
    await change.getByRole("button", { name: `Undo @${bot}'s change to Rosa` }).waitFor({ timeout: 5000 });
    c = await person(other);
    const onButton = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName);
    check("the button pressed keeps the focus, as Undo again", (await onButton()) === `Undo @${bot}'s change to Rosa`, await onButton());
    check("Redo puts it all back", ["stage:trial", "role:head-gardener"].every((t) => put(c).includes(t)) && c.notes.some((n) => n.agent));
    // A part taken off, by its own ID: the row says by whom, in words.
    for (const { id } of [c.tags.find((t) => t.tag === "stage:trial"), c.notes.find((n) => n.agent)]) await api("PUT", `/v1/email/contact-changes/${id}/undone`, {});
    await change.getByText("a note (undone by you)").waitFor({ timeout: 10000 });
    check("a change undone in part says who undid each part", /stage:trial\s*\(undone by you\).*role:head-gardener(?!\s*\(undone).*a note \(undone by you\)/s.test(await change.locator(".rx-new-what").textContent()), await change.textContent());
    await page.goto(`${BASE}/rolodex/${other}`);
    await heading("Rosa");
    await event.getByText("a note (undone by you)").waitFor({ timeout: 10000 });
    await event.getByRole("button", { name: `Undo @${bot}'s change to Rosa` }).focus();
    await page.keyboard.press("Enter");
    await event.getByRole("button", { name: `Redo @${bot}'s change to Rosa` }).waitFor({ timeout: 5000 });
    check("in the timeline too, the button keeps the focus", (await onButton()) === `Redo @${bot}'s change to Rosa`, await onButton());
    check("no page errors", !errors.length, errors);
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (e) {
  check("run", false, e.stack ?? String(e));
} finally {
  if (wrapper) {
    const gone = new Promise((r) => wrapper.on("exit", r));
    wrapper.kill();
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (thread) await api("POST", `/v1/threads/${thread}/cancel`, {}).catch((e) => console.log(`cleanup: ${thread} kept (${e.message.slice(0, 160)})`));
  for (const id of people) await api("DELETE", `/v1/email/contacts/${id}`).catch((e) => console.log(`cleanup: ${id} kept (${e.message.slice(0, 160)})`));
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
