// A live preview in a real browser (ADR 0022): the real gateway, tunnel and wrapper (T3 stubbed), and a real Vite app.
//   V1 Operations: Open leads through the ticket to the app on its own origin; the ticket is gone from the address, the
//      page cannot read its cookie, and a used ticket is worth nothing.
//   V2 Hot reload works, and goes on in the same page across a `question` exit, its answer and the next run.
//   V3 Another preview's page can do nothing to this one: fetch, script, frame, form and WebSocket are refused.
//   V4 Signed out, the open link shows the sign-in page; signed in without access, it says no.
//   V5 Share lets a reader of the thread in; Revoke ends their open page's hot reload and their next visit.
//   V6 The thread's card has what an answer needs: state, notes as they change, and the same actions, at each size, however long its title.
//   V7 Stop ends it, on the thread too; the Operations row fits its width at each size.
//   V8 scripts/preview.sh: Mue itself in a preview, signed in as a plain member, with its demo data and live feed.
// A Playwright script, not run by `bun test`. Point it at a throwaway server only:
//
//   MUE_PREVIEW_DOMAIN=preview.localhost MUE_PREVIEW_PORT=17621 MUE_PLAYWRIGHT=<path> test/browser/run.sh preview
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_SHOTS (screenshots). Needs bun, 1.4.4 or later.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const { MUE_TOKEN: TOKEN, MUE_PLAYWRIGHT: PLAYWRIGHT, MUE_PREVIEW_DOMAIN: DOMAIN, MUE_SHOTS: SHOTS } = process.env;
if (!BASE || !TOKEN || !PLAYWRIGHT || !DOMAIN?.endsWith(".localhost")) {
  console.error("preview.mjs needs MUE_BASE, MUE_TOKEN (an admin's), MUE_PLAYWRIGHT and a server started with MUE_PREVIEW_DOMAIN=<name>.localhost.");
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,390").split(",").map(Number);
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const ROOT = new URL("../..", import.meta.url).pathname;

const api = async (method, path, body, token = TOKEN) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};
const results = [];
const check = (row, name, ok, extra) => {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${ok || extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`);
};
const until = async (f, what, ms = 20_000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    const x = await f();
    if (x) return x;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
};
/** Run a command to its end: its output, or an error with what it said. */
const run = (cmd, args, env) => new Promise((done, fail) => {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, cwd: ROOT });
  let out = "", err = "";
  p.stdout.on("data", (b) => (out += b));
  p.stderr.on("data", (b) => (err += b));
  p.on("close", (code) => (code === 0 ? done(out) : fail(new Error(`${args.join(" ")}: ${err}`))));
});

const dir = mkdtempSync(`${tmpdir()}/mue-preview-`);
const [home, work] = [`${dir}/home`, `${dir}/work`];
mkdirSync(home);
mkdirSync(`${work}/site`, { recursive: true });
writeFileSync(`${work}/site/index.html`, `<!doctype html><meta charset="utf-8"><title>Site</title><h1 id="out"></h1><form method="post" action="/form"><button>Send</button></form><script type="module" src="/main.js"></script>`);
const say = (word) => writeFileSync(`${work}/site/main.js`, `document.querySelector("#out").textContent = ${JSON.stringify(word)};\nimport.meta.hot.accept();\n`);
say("one");

/** One long word: it must wrap in the card and in the Operations row. */
const FIRST = `First_site_${"with_an_unbroken_name_".repeat(4)}`;

let wrapper, browser;
try {
  const P = `pv${Date.now().toString(36)}`;
  const [bot, rdr, out] = [`${P}-bot`, `${P}-rdr`, `${P}-out`];
  const agent = await api("POST", "/v1/people/invite", { handle: bot, kind: "agent" });
  const logins = {};
  for (const h of [rdr, out]) logins[h] = (await api("POST", "/v1/people/invite", { handle: h, kind: "human" })).url;
  const me = await api("GET", "/v1/me");
  logins.me = (await api("POST", "/v1/auth/tickets", { purpose: "login", handle: me.member?.handle ?? me.handle })).url;
  const d = await api("POST", "/v1/config/drafts", { title: "Preview suite", files: { [`channels/${P}/channel.yaml`]: `schema: 1\nid: ch_${P}\ntitle: Previews (${P})\nprocess:\n  run: { adapter: t3code, workspace: site, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n  exits:\n    done: { kind: settle, summary: { required: false } }\n    question: { kind: wait, ask: { pattern: question, to: owner, options: optional } }\naccess:\n  grants:\n    read: [member:${rdr}]\n    work: [member:${bot}]\n` } });
  await api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });

  wrapper = spawn("bun", [`${ROOT}/test/browser/preview-wrapper.ts`, BASE, agent.host.ticket, home, work], { stdio: ["ignore", "ignore", "inherit"] });
  const post = (title) => api("POST", `/v1/channels/${P}/threads`, { title, body: "" });
  /** The claim's token file, once the wrapper launched a run of it other than `not`. */
  const claimed = (id, not) => until(async () => {
    const t = await api("GET", `/v1/threads/${id}`);
    const claim = (t.thread ?? t).claim_id ?? t.claims?.find((c) => c.status === "active")?.id;
    const file = `${home}/claims/${claim}/token`;
    return claim && file !== not && existsSync(file) ? file : null;
  }, "a claim");
  const mue = (file, ...args) => run("bun", ["src/cli/main.ts", ...args], { MUE_SERVER: BASE, MUE_CLAIM_TOKEN_FILE: file, MUE_CONFIG_DIR: `${dir}/cfg` });
  const vite = `cd site && exec node ${ROOT}/node_modules/vite/bin/vite.js --port $PORT --strictPort --host 127.0.0.1 --clearScreen false`;
  const preview = async (title, cmd = vite) => {
    const th = await post(title);
    const file = await claimed(th.id);
    const p = JSON.parse(await mue(file, "preview", "start", "--json", "--title", title, "--notes", "Press **Save**", "--cmd", cmd));
    return { ...p, thread: th.id, file };
  };
  const a = await preview(FIRST);
  const b = await preview("Second site");

  browser = await chromium.launch({ executablePath: process.env.MUE_CHROMIUM ?? "/usr/bin/chromium" });
  const person = async (login) => {
    const ctx = await browser.newContext({ viewport: { width: WIDTHS[0], height: 900 } });
    if (login) await (await ctx.newPage()).goto(login);
    return ctx;
  };
  const mine = await person(logins.me);
  const row = (page, title) => page.locator(".row", { hasText: title }).filter({ has: page.locator(".btn") }).first();
  const word = (page, w) => page.waitForFunction((x) => document.querySelector("#out")?.textContent === x, w, { timeout: 15_000 }).then(() => true, () => false);

  // V1
  const ops = await mine.newPage();
  const asked = [];
  mine.on("request", (r) => r.url().includes("/__mue/auth?t=") && asked.push(r.url()));
  await ops.goto(`${BASE}/ops`);
  const open = async (title) => {
    const [page] = await Promise.all([mine.waitForEvent("page"), row(ops, title).getByRole("link", { name: /^Open preview/ }).click()]);
    await page.waitForLoadState();
    return page;
  };
  const page = await open(FIRST);
  const at = new URL(page.url());
  check("V1", "Open leads to the app on its own origin", (await word(page, "one")) && at.hostname === `${a.id.replace("_", "-")}.${DOMAIN}`, page.url());
  check("V1", "the ticket is gone from the address and the history", at.pathname === "/" && !at.search && !(await page.evaluate(() => document.referrer)).includes("t="), page.url());
  check("V1", "the page cannot read its cookie", !(await page.evaluate(() => document.cookie)).includes("mue"));
  const cookie = (await mine.cookies(at.origin)).find((c) => c.name === "__Host-mue_preview");
  check("V1", "the cookie is HttpOnly, Secure, Lax and this host's alone", cookie?.httpOnly && cookie.secure && cookie.sameSite === "Lax" && cookie.domain === at.hostname, cookie && { ...cookie, value: "" });
  const stranger = await person();
  const again = await (await stranger.newPage()).goto(asked[0]);
  check("V1", "a used ticket is refused", again.status() === 401 && (await stranger.cookies(at.origin)).length === 0, again.status());

  // V2
  await page.evaluate(() => (window.kept = true));
  const reloads = async (w) => {
    say(w);
    return (await word(page, w)) && page.evaluate(() => window.kept === true);
  };
  check("V2", "a change shows without a reload", await reloads("two"));
  writeFileSync(`${dir}/ask.yaml`, "body: Is it right?\n");
  await mue(a.file, "exit", "question", "--thread", a.thread, "--summary", "s", "--ask-file", `${dir}/ask.yaml`);
  wrapper.kill("SIGUSR1");
  await until(() => !existsSync(a.file), "the claim to be retired");
  check("V2", "and while its thread waits for an answer", await reloads("three"));
  const t = await api("GET", `/v1/threads/${a.thread}`);
  const ask = (t.asks ?? t.questions ?? []).find((q) => !q.answered_at);
  await api("POST", `/v1/asks/${ask.id}/answer`, { answer: "yes" });
  const continued = await claimed(a.thread, a.file);
  check("V2", "and in the run its answer started, in the same page", await reloads("four"));

  // V3: b's page, signed in to b, tries a, to which this browser is signed in too.
  const other = await open("Second site");
  const hits = [];
  const seen = (r) => r.url().startsWith(at.origin) && r.frame()?.page() === other && hits.push([r.request().resourceType(), r.status()]);
  mine.on("response", seen);
  const tries = await other.evaluate(async ([origin]) => {
    const load = (tag, attrs) => new Promise((done) => {
      const el = Object.assign(document.createElement(tag), attrs);
      el.onload = () => done("loaded");
      el.onerror = () => done("refused");
      document.body.append(el);
    });
    const ws = new Promise((done) => {
      const s = new WebSocket(origin.replace("http", "ws"), "vite-hmr");
      s.onopen = () => done("opened");
      s.onerror = () => done("refused");
    });
    return {
      read: await fetch(origin, { credentials: "include" }).then((r) => r.status, () => "refused"),
      write: await fetch(`${origin}/x`, { method: "POST", mode: "no-cors", credentials: "include", body: "x" }).then((r) => r.type, () => "refused"),
      script: await load("script", { src: `${origin}/main.js` }), image: await load("img", { src: `${origin}/index.html` }), socket: await ws,
      frame: await load("iframe", { src: `${origin}/` }),
    };
  }, [at.origin]);
  await other.waitForTimeout(300);
  mine.off("response", seen); // a page opened later has no frame yet when its first answer comes
  check("V3", "another preview's fetch, script, image and WebSocket are refused", tries.read === "refused" && tries.script === "refused" && tries.image === "refused" && tries.socket === "refused", tries);
  check("V3", "and each request of it got a 403", hits.length >= 4 && hits.every(([, s]) => s === 403), hits);
  await other.evaluate((origin) => Object.assign(document.querySelector("form"), { action: `${origin}/form` }).submit(), at.origin);
  await other.waitForURL(`${at.origin}/form`);
  check("V3", "and its form", (await other.textContent("body")).includes("another site"), await other.textContent("body"));
  const form = await mine.newPage();
  await form.goto(at.origin);
  const [sent] = await Promise.all([form.waitForResponse((r) => r.url().endsWith("/form")), form.click("button")]);
  check("V3", "while its own form reaches the app", sent.status() !== 403, sent.status());
  await Promise.all([form.close(), other.close()]);

  // V4
  const link = `${BASE}/v1/previews/${a.id}/open`;
  const out1 = await stranger.newPage();
  await out1.goto(link);
  await out1.waitForSelector("text=/sign in/i");
  check("V4", "signed out, the link shows the sign-in page", new URL(out1.url()).pathname === `/previews/${a.id}`, out1.url());
  await out1.goto((await api("POST", "/v1/auth/tickets", { purpose: "login", handle: me.member?.handle ?? me.handle })).url);
  check("V4", "and signing in with a login link goes on to it", await word(out1, "four"), out1.url());
  const no = await (await (await person(logins[out])).newPage()).goto(link);
  check("V4", "without access it says no", no.status() === 404 && (await no.text()).includes("you may not open it"), no.status());

  // V5
  const reader = await person(logins[rdr]);
  const theirs = await reader.newPage();
  check("V5", "a reader of the thread cannot open it", (await theirs.goto(link)).status() === 404);
  await row(ops, FIRST).getByRole("button", { name: /^Share preview/ }).click();
  await row(ops, FIRST).getByRole("button", { name: /^Stop sharing/ }).waitFor();
  // A signed-in web page goes on to it by itself (where signing in returns to).
  await theirs.goto(`${BASE}/previews/${a.id}`);
  await theirs.waitForURL(`${at.origin}/`);
  check("V5", "until it is shared", await word(theirs, "four"));
  ops.on("dialog", (x) => void x.accept());
  const ended = theirs.evaluate(() => new Promise((done) => {
    const s = new WebSocket(`${location.origin.replace("http", "ws")}/`, "vite-ping");
    s.onclose = () => done(true);
  }));
  await theirs.waitForTimeout(500);
  await row(ops, FIRST).getByRole("button", { name: /^Revoke access/ }).click();
  await row(ops, FIRST).getByRole("button", { name: /^Share preview/ }).waitFor();
  check("V5", "Revoke closes their open connections", await Promise.race([ended, theirs.waitForTimeout(8_000).then(() => false)]).catch(() => true)); // Vite reloads a page that lost its socket
  check("V5", "and their next visit", (await theirs.goto(at.origin)).status() === 404 && new URL(theirs.url()).origin === new URL(BASE).origin, theirs.url());
  await page.goto(at.origin);
  check("V5", "while a default viewer is let straight in again", await word(page, "four"));

  // V6
  const thread = await mine.newPage();
  await thread.goto(`${BASE}/t/${a.thread}`);
  const card = thread.locator(".preview-card");
  await card.waitFor();
  check("V6", "the thread shows its preview, and only its own", (await card.count()) === 1 && /live.*@.*ends in.*if unused/s.test(await card.innerText()) && (await card.innerText()).includes(FIRST) && (await card.locator(".md strong").innerText()) === "Save", await card.allInnerTexts());
  await mue(continued, "preview", "notes", a.id, "Now press **Undo**");
  check("V6", "changed notes show without a reload", await thread.waitForFunction(() => document.querySelector(".preview-card .md strong")?.textContent === "Undo", null, { timeout: 5_000 }).then(() => true, () => false));
  for (const width of WIDTHS) {
    await thread.setViewportSize({ width, height: 900 });
    const wide = await thread.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    const boxes = await card.locator(".btn").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((x) => [x.left, x.right, x.height]));
    check("V6", `the card's four actions fit at ${width} px${width < 768 ? ", each 44 px high" : ""}`, wide <= 0 && boxes.length === 4 && boxes.every(([l, right, h]) => l >= 0 && right <= width && (width >= 768 || h >= 44)), { wide, boxes });
    if (SHOTS) await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
    if (SHOTS) await thread.screenshot({ path: `${SHOTS}/thread-${width}.png` });
  }
  const [shown] = await Promise.all([mine.waitForEvent("page"), card.getByRole("link", { name: /^Open preview/ }).click()]);
  check("V6", "Open leads to the app", await word(shown, "four"), shown.url());
  await card.getByRole("button", { name: /^Share preview/ }).click();
  await card.getByRole("button", { name: /^Stop sharing/ }).waitFor();
  await theirs.goto(`${BASE}/t/${a.thread}`);
  check("V6", "a reader of the thread sees the card once it is shared, with Open alone", await theirs.locator(".preview-card").waitFor({ timeout: 5_000 }).then(async () => (await theirs.locator(".preview-card .btn").allInnerTexts()).join() === "Open", () => false));

  // V7
  for (const width of WIDTHS) {
    await ops.setViewportSize({ width, height: 900 });
    const r = row(ops, FIRST);
    await ops.waitForTimeout(500); // the list follows the events of the change before
    const wide = await ops.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    const boxes = await r.locator(".btn").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((x) => [x.left, x.right, x.height]));
    check("V7", `the row's four actions fit at ${width} px`, wide <= 0 && boxes.length === 4 && boxes.every(([l, right]) => l >= 0 && right <= width), { wide, boxes });
    if (SHOTS) await r.evaluate((el) => el.scrollIntoView({ block: "center" }));
    if (SHOTS) await ops.screenshot({ path: `${SHOTS}/ops-${width}.png` });
  }
  await row(ops, FIRST).getByRole("button", { name: /^Stop preview/ }).click();
  await until(async () => !(await api("GET", "/v1/previews")).previews.some((p) => p.id === a.id), "the preview to end");
  await page.goto(at.origin);
  check("V7", "a stopped preview is gone", (await page.textContent("body")).includes("has ended"), await page.textContent("body"));
  check("V7", "and so is the thread's card", await card.waitFor({ state: "detached", timeout: 5_000 }).then(() => true, () => false));

  // V8
  const self = await preview("Mue itself", `exec ${ROOT}/scripts/preview.sh`);
  const inner = await mine.newPage();
  const feed = inner.waitForEvent("websocket", { predicate: (x) => x.url().includes("/v1/"), timeout: 15_000 }).then((x) => x.url(), () => null);
  await inner.goto(`${BASE}/v1/previews/${self.id}/open`);
  check("V8", "Mue opens in a preview, signed in, with an ask waiting", await inner.getByText("Should it follow the system setting").waitFor({ timeout: 30_000 }).then(() => true, () => false), inner.url());
  check("V8", "at the preview's own address, with its live feed", new URL(inner.url()).hostname === `${self.id.replace("_", "-")}.${DOMAIN}` && !!(await feed), await feed);
  const role = await inner.evaluate(() => fetch("/v1/me").then((r) => r.json()).then((x) => x.role));
  check("V8", "as a plain member, never the owner of a server that runs outside a sandbox", role === "member", role);
  await inner.getByRole("button", { name: "Follow the system" }).click();
  check("V8", "and takes an answer", await inner.getByText("Should it follow the system setting").waitFor({ state: "detached", timeout: 10_000 }).then(() => true, () => false));
  if (SHOTS) await inner.screenshot({ path: `${SHOTS}/mue-itself.png` });
} finally {
  await browser?.close();
  if (wrapper && wrapper.exitCode === null) {
    wrapper.kill("SIGTERM");
    await new Promise((r) => wrapper.on("exit", r));
  }
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
