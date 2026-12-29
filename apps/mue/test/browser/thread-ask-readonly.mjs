// An open ask on the thread page, for who may answer it and who may not. Zed is the ask's
// addressee and reads the channel but holds no `reply` there, so answerAsk refuses him: his thread page shows what was
// asked, of whom and its options as text, with no Answer, option or Dismiss controls. Bob, a plain addressee who
// replies there, keeps the Answer form: a multi-line box that grows to 15 lines, where Enter is a new line and Ctrl+Enter
// sends. A reader who is not the addressee (Zed on Bob's thread) sees the ask read-only.
// A Playwright script, not run by `bun test`. It seeds its own channel and members under a run-unique prefix and
// removes them in `finally`. Point it at a throwaway server only.
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/thread-ask-readonly.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,768), MUE_SHOTS (screenshots of each row).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`thread-ask-readonly.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,768").split(",").map(Number);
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

// ---- Fixtures: one channel Zed and Bob read, where only Bob replies; its ask exits ask Zed or Bob.
const P = `ar${Date.now().toString(36)}`;
const CH = `${P}-ask`;
const ZED = `${P}-zed`, BOB = `${P}-bob`;
const created = { members: [], threads: [], channel: false };
const askExit = (to) => `    ask_${to}:\n      kind: wait\n      ask: { pattern: question, to: member:${to === "zed" ? ZED : BOB}, options: optional }\n`;

async function seed() {
  for (const h of [ZED, BOB]) {
    await api("POST", "/v1/people/invite", { handle: h, name: h, kind: "human" });
    created.members.push(h);
  }
  await applyConfig({
    [`channels/${CH}/channel.yaml`]: `schema: 1\nid: ch_${P}ask\ntitle: Ask read-only (${P})\nprocess:\n  exits:\n    done: { kind: settle, description: done }\n${askExit("zed")}${askExit("bob")}`
      + `access:\n  grants:\n    read: [member:${ZED}, member:${BOB}]\n    reply: [member:${BOB}]\n`,
  }, `thread-ask-readonly ${P}`);
  created.channel = true;
}

/** A thread in CH, claimed by the admin and left waiting on an ask to `to`. */
async function asked(to, tag) {
  const th = await api("POST", `/v1/channels/${encodeURIComponent(CH)}/threads`, { title: `${tag} for ${to}`, body: "" });
  created.threads.push(th.id);
  await api("POST", `/v1/threads/${th.id}/claim`, {});
  const body = `Ship ${tag} to ${to}?`;
  await api("POST", `/v1/threads/${th.id}/exit`, { exit: `ask_${to}`, ask: { body, options: ["ship", "hold"] } });
  return { id: th.id, body };
}

async function cleanup() {
  for (const t of created.threads.reverse()) await api("POST", `/v1/threads/${t}/cancel`, {}).catch(() => {});
  if (created.channel) await applyConfig({ [`channels/${CH}/channel.yaml`]: null }, `thread-ask-readonly ${P}: clean up`).catch((e) => console.log(`cleanup: channel kept (${e.message.slice(0, 160)})`));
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
  const s = { page, errors: [] };
  page.on("pageerror", (e) => s.errors.push(String(e)));
  await page.goto(BASE + path);
  await page.locator("h1").first().waitFor({ timeout: 15000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  return s;
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${P}-${name}.png`, fullPage: true }).catch(() => {});
}

/** The ask card holding `body`, and what it offers. */
async function card(page, body) {
  const c = page.locator(".ask-card", { hasText: body });
  await c.first().waitFor({ timeout: 8000 }).catch(() => {});
  return {
    shown: await c.first().isVisible().catch(() => false),
    controls: await c.locator("button, input, textarea, summary").count(),
    note: (await c.locator(".ask-readonly").first().innerText().catch(() => "")).replace(/\s+/g, " "),
  };
}

async function main() {
  await seed();
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  try {
    for (const width of WIDTHS) {
      const forZed = await asked("zed", `w${width}`);
      const forBob = await asked("bob", `w${width}`);

      row = `A1@${width}`; // the denied addressee sees the ask, read-only
      {
        const server = (await api("GET", `/v1/threads/${forZed.id}`)).questions.find((q) => q.body === forZed.body);
        check("server: the ask is open and addressed to Zed", server && !server.answered_at && server.to_handle === ZED, server && { answered_at: server.answered_at, to_handle: server.to_handle });
        const ctx = await signIn(browser, ZED, width);
        const s = await open(ctx, `/t/${forZed.id}`);
        const c = await card(s.page, forZed.body);
        check("Zed sees the ask body", c.shown);
        check("Zed gets no response controls", c.shown && c.controls === 0, c.controls);
        check("the card says it is his and why he can't respond", /Asked of you\./.test(c.note) && /not reply/.test(c.note), c.note);
        check("options show as text", /Options: ship · hold\./.test(c.note), c.note);
        check("no page errors", !s.errors.length, s.errors);
        await shot(s.page, `a1-${width}`);
        await ctx.close();
      }

      row = `A2@${width}`; // a reader who is not the addressee sees whose ask it is, read-only
      {
        const ctx = await signIn(browser, ZED, width);
        const s = await open(ctx, `/t/${forBob.id}`);
        const c = await card(s.page, forBob.body);
        check("Zed sees Bob's ask body", c.shown);
        check("no response controls", c.shown && c.controls === 0, c.controls);
        check("names Bob as the addressee", c.note.includes(`Asked of @${BOB}.`) && !/not reply/.test(c.note), c.note);
        await shot(s.page, `a2-${width}`);
        await ctx.close();
      }

      row = `A3@${width}`; // a plain addressee keeps the Answer controls
      {
        const ctx = await signIn(browser, BOB, width);
        const s = await open(ctx, `/t/${forBob.id}`);
        const c = await card(s.page, forBob.body);
        check("Bob sees his ask", c.shown);
        check("Bob is offered the options", await s.page.locator(".ask-card .options button", { hasText: "ship" }).isVisible().catch(() => false));
        check("no read-only note", c.note === "", c.note);
        check("no page errors", !s.errors.length, s.errors);
        await shot(s.page, `a3-${width}`);

        row = `A4@${width}`; // his own answer is a box that grows to 15 lines; Enter is a new line, Ctrl+Enter sends
        const askCard = s.page.locator(".ask-card", { hasText: forBob.body });
        await askCard.locator(".ask-custom-answer > summary").click();
        const box = askCard.locator(".ask-answer-form textarea");
        check("the answer is a textarea", await box.isVisible().catch(() => false));
        const height = () => box.evaluate((el) => el.getBoundingClientRect().height);
        const empty = await height();
        const answerText = "First paragraph.\n\nSecond paragraph,\nthird line.";
        await box.click();
        for (const [i, line] of answerText.split("\n").entries()) {
          if (i) await s.page.keyboard.press("Enter");
          await s.page.keyboard.type(line);
        }
        const grown = await height();
        check("Enter adds lines and does not send", (await box.inputValue()) === answerText, await box.inputValue());
        check("the box grows with the text", grown > empty, { empty, grown });
        await shot(s.page, `a4-typed-${width}`);
        await box.evaluate((el) => { el.value += "\nmore".repeat(40); });
        const capped = await box.evaluate((el) => ({ h: el.getBoundingClientRect().height, lh: parseFloat(getComputedStyle(el).lineHeight), scrolls: el.scrollHeight > el.clientHeight }));
        check("it stops at 15 lines and scrolls", capped.scrolls && capped.h <= 15 * capped.lh + 24, capped);
        const sendBox = await askCard.locator(".ask-answer-form .btn").boundingBox();
        const boxBox = await box.boundingBox();
        check("Send sits at the bottom of the box", sendBox && boxBox && Math.abs(sendBox.y + sendBox.height - (boxBox.y + boxBox.height)) <= 2, { sendBox, boxBox });
        await box.fill(answerText);
        await box.press("Control+Enter");
        await s.page.waitForFunction(() => !document.querySelector(".ask-answer-form"), null, { timeout: 8000 }).catch(() => {});
        const answered = (await api("GET", `/v1/threads/${forBob.id}`)).questions.find((q) => q.body === forBob.body);
        check("Ctrl+Enter sends the whole multi-line answer", answered?.answer === answerText, answered && { answer: answered.answer, answered_at: answered.answered_at });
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
