// The project (lead) conversation on a phone and on par with a thread's. A Playwright script, not run by `bun test`.
// It seeds one project under a run-unique prefix: an agent lead, a lead thread of 30+ messages (markdown, a long code
// block, a long URL, an image), then at each size: opens on the latest message, no horizontal scrolling, 44 px tap
// targets and the composer above the keyboard (a shorter viewport) on a phone, send text, paste an image, dictate (a fake
// SpeechRecognition) and read the lead's reply aloud (a fake speechSynthesis), each checked on the server too. Before
// any click, attach, the mic and Send must lie inside every clipping ancestor and take a tap at their centre: idle, with
// an attachment pending and while listening, in the project composer and on the lead thread's page. Once, at the first
// size: the "New" divider and a pending attachment stay put through a lead reply and a project edit. At each size the
// header's "…" menu (on the title's row, keyboard, each item); at the first and last, no Plan, Edit or Thread item
// when the project has none. Point
// it at a throwaway server only: when they are missing it adds a leads channel and a default lead template, and
// keeps them (lead threads live there).
//
//   MUE_BASE=http://127.0.0.1:7581 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/lead-conversation.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_SIZES (default 360x780,390x844,412x915,768x1024,1024x768,
// 1440x900; 320x640 passes all but "composer above the keyboard": its 352 px keyboard view cannot hold the two-line header,
// the lead's problem banner and the composer), MUE_SHOTS (a
// directory for a screenshot of each size: opened, listening, keyboard, menu, threads, about, thread-listening), MUE_ONLY_SHOTS=1 (screenshots, no checks).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`lead-conversation.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const SIZES = (process.env.MUE_SIZES ?? "360x780,390x844,412x915,768x1024,1024x768,1440x900").split(",").map((s) => s.split("x").map(Number));
const SHOTS = process.env.MUE_SHOTS;
const ONLY_SHOTS = process.env.MUE_ONLY_SHOTS === "1";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const call = async (token, method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};
const api = (method, path, body) => call(TOKEN, method, path, body);
const q = (o) => `?${new URLSearchParams(o)}`;
const configFile = async (path) => api("GET", `/v1/config/file${q({ path })}`).then((f) => f.text ?? f.content ?? null, () => null);
const applyConfig = async (files, title) => {
  const d = await api("POST", "/v1/config/drafts", { files, title });
  return api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });
};

const results = [];
let row = "";
const check = (name, ok, extra) => {
  if (ONLY_SHOTS) return !!ok;
  results.push({ row, name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${extra === undefined ? "" : ` ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  return !!ok;
};

// ---- Fixtures.
const P = `lc${Date.now().toString(36)}`;
const LEAD = `${P}-lead`;
const SLUG = `${P}-phone`;
const created = { members: [], projects: [] };
// A 1×1 PNG, and a larger one for the image in the conversation.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const CODE = "```ts\n" + Array.from({ length: 14 }, (_, i) => `const line${i} = await fetchTheVeryLongNamedResourceFromTheServer({ id: "th_fixture_long_code", attempt: ${i}, reason: "a deliberately long line that must scroll inside its block" });`).join("\n") + "\n```";
const URL_LONG = "https://github.com/example/project/pull/1/files#diff-6f0c5b8bd0f6e2f1a1e3c7d1b2a4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6R1200-R1300";

async function seed() {
  const installation = await configFile("ops/installation.yaml");
  const files = {};
  let leads = /^leads:\s*(\S+)/m.exec(installation ?? "")?.[1];
  if (!leads) {
    leads = `${P}-leads`;
    files[`channels/${leads}/channel.yaml`] = `schema: 1\nid: ch_${P}leads\ntitle: Leads (lead conversation)\n`;
    files["ops/installation.yaml"] = `${installation.trimEnd()}\nleads: ${leads}\n`;
  }
  const templates = (await api("GET", "/v1/lead-templates")).templates;
  if (!templates.some((t) => t.name === "default")) files["policies/leads/default.md"] = "---\ntitle: Default lead\ndescription: Leads the project towards its goal.\n---\nYou lead this project.\n";
  if (Object.keys(files).length) await applyConfig(files, `lead conversation ${P}`);
  await api("POST", "/v1/people/invite", { handle: LEAD, name: "Lead", kind: "agent" });
  created.members.push(LEAD);
  const me = (await api("GET", "/v1/me")).member.handle;
  await api("POST", "/v1/projects", { slug: SLUG, title: "Mue development", goal: "Run Mue development from a phone.\nDone when the project conversation is on par with a thread and usable on a phone.", lead: LEAD, owner: me });
  created.projects.push(SLUG);
  await api("PUT", "/v1/docs/file", { path: `projects/${SLUG}/tasks.yaml`, text: "tasks:\n  - key: phone\n    title: The phone layout\n  - key: header\n    title: The header menu\n", base_rev: null, message: "lead conversation plan" });
  const leadThread = (await api("GET", `/v1/projects/${SLUG}`)).lead_thread;
  // The lead posts with its own CLI session.
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "cli-login", handle: LEAD });
  const leadToken = (await call("", "POST", "/v1/auth/exchange", { ticket, device: "lead-conversation" })).token;
  const asLead = (body, extra = {}) => call(leadToken, "POST", `/v1/threads/${leadThread}/messages`, { body, ...extra });
  const asMe = (body, extra = {}) => api("POST", `/v1/projects/${SLUG}/lead`, { body, ...extra });
  for (let i = 1; i <= 14; i++) {
    await asMe(`Status check ${i}: what is moving, and what is stuck? ${i % 4 === 0 ? URL_LONG : ""}`);
    await asLead(i === 7 ? `Here is the failing loop:\n\n${CODE}\n\nI'll open a fix.` : `**Update ${i}.** Two threads moved:\n\n- th_fixture_update_${String(i).padStart(2, "0")} is in review\n- the QA run on issue 1 is green\n\nNext I'll pick the phone layout.`);
  }
  const up = await fetch(`${BASE}/v1/files${q({ thread: leadThread })}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/octet-stream", "x-file-name": "screenshot.png", "x-file-type": "image/png" }, body: PNG });
  const file = await up.json();
  await asMe("This is what I see on my phone:", { files: [file.id] });
  await asLead("Thanks, I can see it: the composer sits under the keyboard. Fixing that first.");
  return { leadThread, leadToken };
}

async function cleanup() {
  for (const slug of created.projects) {
    for (const f of ["tasks.yaml", "project.yaml"]) await api("DELETE", `/v1/docs/file${q({ path: `projects/${slug}/${f}` })}`).catch(() => {});
  }
  for (const h of created.members) await api("POST", `/v1/people/${h}/remove`, {}).catch(() => {});
}

/** A browser context signed in as the token's member, with fake dictation and speech synthesis. */
async function signIn(browser, [width, height]) {
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: width < 768, isMobile: width < 768, deviceScaleFactor: width < 768 ? 2 : 1 });
  await ctx.addInitScript(() => {
    // Dictation: start() hears one phrase, then ends, as a browser's SpeechRecognition does. With `__holdDictation` it
    // keeps listening until stop(), which then hears the phrase.
    class FakeRecognition {
      hear() { this.onresult?.({ results: [[{ transcript: "voice note from the phone" }]] }); this.onend?.(); }
      start() { if (!window.__holdDictation) setTimeout(() => this.hear(), 50); }
      stop() { if (window.__holdDictation) this.hear(); else this.onend?.(); }
      abort() {}
    }
    window.SpeechRecognition = FakeRecognition;
    window.__spoken = [];
    const synth = { speaking: false, speak: (u) => { window.__spoken.push(u.text); }, cancel: () => {} };
    Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
  });
  const me = (await api("GET", "/v1/me")).member.handle;
  const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle: me });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  return { ctx, page };
}

const composer = (page) => page.getByRole("textbox", { name: "Message the lead" });
const lastMsg = (page) => page.locator(".project-messages .msg").last();
const latest = async (threadId) => (await api("GET", `/v1/threads/${threadId}`)).messages.at(-1);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
const overflow = (page) => page.evaluate(() => {
  const doc = document.scrollingElement ?? document.documentElement;
  const conv = document.querySelector(".project-messages");
  return { page: doc.scrollWidth - doc.clientWidth, conversation: conv ? conv.scrollWidth - conv.clientWidth : 0 };
});
const inView = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const vh = window.visualViewport?.height ?? window.innerHeight;
  return r.height > 0 && r.top >= 0 && r.bottom <= vh + 1;
});

/** Each control in `scope` (by accessible name) lies inside the viewport and every clipping ancestor, and a tap at its
 *  centre lands on it: checked before any scroll or click. */
async function reachable(page, scope, names, state) {
  for (const name of names) {
    const button = page.locator(scope).getByRole("button", { name, exact: true });
    if (!check(`${name} present (${state})`, (await button.count()) === 1)) continue;
    const r = await button.evaluate((el) => {
      const b = el.getBoundingClientRect();
      const clip = { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: window.innerHeight };
      for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.overflowX === "visible" && s.overflowY === "visible") continue;
        const c = a.getBoundingClientRect();
        clip.left = Math.max(clip.left, c.left); clip.top = Math.max(clip.top, c.top);
        clip.right = Math.min(clip.right, c.right); clip.bottom = Math.min(clip.bottom, c.bottom);
      }
      const inside = b.width > 0 && b.left >= clip.left - 0.5 && b.right <= clip.right + 0.5 && b.top >= clip.top - 0.5 && b.bottom <= clip.bottom + 0.5;
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v)]));
      return { inside, hit: !!hit && el.contains(hit), box: round({ left: b.left, right: b.right, top: b.top, bottom: b.bottom }), clip: round(clip) };
    });
    check(`${name} visible and tappable (${state})`, r.inside && r.hit, r);
  }
}

// ---- The header's "…" (Project options).
const trigger = (page) => page.locator('.project-head summary[aria-label="Project options"]');
const menuOpen = (page) => page.locator(".project-head details.menu").evaluate((d) => d.open);
const menuItem = (page, role, name) => page.locator(".project-head .menu-body").getByRole(role, { name, exact: typeof name === "string" });
const menuHas = async (page, role, name) => {
  if (!(await menuOpen(page))) await trigger(page).click();
  const visible = await menuItem(page, role, name).isVisible();
  await page.keyboard.press("Escape");
  return visible;
};
async function choose(page, role, name) {
  if (!(await menuOpen(page))) await trigger(page).click();
  await menuItem(page, role, name).click();
}

/** The "…" sits on the title's row, inside the screen; it holds the actions; the keyboard opens and closes it; a choice
 *  closes it and gives focus back to it; Edit opens the project editor. */
async function headerMenu(page, w, phone) {
  const box = async (sel) => page.locator(sel).first().boundingBox();
  const t = await trigger(page).boundingBox(), title = await box(".project-head .project-heading");
  check("the … is on the title's row, on screen", !!t && !!title && t.y < title.y + title.height && t.y + t.height > title.y && t.x + t.width <= w && t.x > title.x, { t, title });
  check("the title is one line", await page.locator(".project-head .project-heading").evaluate((h) => h.getClientRects().length === 1 && h.getBoundingClientRect().height < 2 * parseFloat(getComputedStyle(h).lineHeight || "24")));
  check("the menu starts closed", !(await menuOpen(page)) && !(await menuItem(page, "button", /^Show threads/).isVisible()));
  // Keyboard: Tab reaches the …, Enter opens it, Escape closes it and leaves focus on it; Space opens it too.
  await page.locator(".project-head .project-heading").focus();
  await page.keyboard.press("Tab");
  check("Tab reaches the …", await trigger(page).evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Enter");
  check("Enter opens it", await menuOpen(page));
  await shot(page, `${row}-menu`);
  const items = {
    threads: await menuItem(page, "button", /^Show threads/).isVisible(),
    plan: await menuItem(page, "button", /^Plan · 0\/2$/).isVisible(),
    about: await menuItem(page, "button", "About").isVisible(),
    edit: await menuItem(page, "button", "Edit").isVisible(),
    thread: await menuItem(page, "link", "Thread").isVisible(),
  };
  check("it holds Show threads, Plan, Edit and Thread; About on a phone only", items.threads && items.plan && items.edit && items.thread && items.about === phone, items);
  await page.keyboard.press("Escape");
  check("Escape closes it, focus on the …", !(await menuOpen(page)) && (await trigger(page).evaluate((el) => document.activeElement === el)));
  await page.keyboard.press(" ");
  check("Space opens it", await menuOpen(page));
  await page.keyboard.press("Escape");
  // Edit: the project editor opens; the menu closes and focus is back on the ….
  await choose(page, "button", "Edit");
  await page.locator("#project-edit").waitFor({ timeout: 10000 }).catch(() => {});
  check("Edit opens the project editor", await page.locator("#project-edit").isVisible());
  check("a choice closes the menu, focus on the …", !(await menuOpen(page)) && (await trigger(page).evaluate((el) => document.activeElement === el)));
  await trigger(page).click();
  check("Edit is disabled while editing", await menuItem(page, "button", "Edit").isDisabled());
  await page.keyboard.press("Escape");
  await page.locator("#project-edit").getByRole("button", { name: "Cancel" }).click();
  await page.locator("#project-edit").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
  // Plan, then Conversation, flips the tab back.
  await choose(page, "button", /^Plan ·/);
  await page.waitForTimeout(300);
  check("Plan opens the plan", new URL(page.url()).searchParams.get("tab") === "plan" && (await menuHas(page, "button", "Conversation")));
  await choose(page, "button", "Conversation");
  await page.locator(".project-messages .msg").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(300);
}

/** Without a plan, edit rights or a lead thread, the menu holds no Plan, Edit or Thread (the project as such a member
 *  would get it from the server). */
async function menuAbsent(browser, size) {
  row = `${size.join("x")} absent`;
  const { ctx, page } = await signIn(browser, size);
  try {
    await page.route(`**/v1/projects/${SLUG}`, async (route) => {
      const r = await route.fetch();
      const p = await r.json();
      await route.fulfill({ response: r, json: { ...p, tasks: [], channel_path: null, lead_thread: null, can: { ...p.can, edit: false } } });
    });
    await page.goto(`${BASE}/projects?p=${SLUG}`);
    await trigger(page).waitFor({ timeout: 15000 });
    await trigger(page).click();
    const items = {
      threads: await menuItem(page, "button", /^Show threads/).count(),
      plan: await menuItem(page, "button", /^Plan ·/).count(),
      edit: await menuItem(page, "button", "Edit").count(),
      thread: await menuItem(page, "link", "Thread").count(),
    };
    check("no Plan, Edit or Thread; Show threads stays", items.threads === 1 && items.plan === 0 && items.edit === 0 && items.thread === 0, items);
  } finally {
    await ctx.close();
  }
}

async function runSize(browser, size, fx) {
  const [w, h] = size;
  row = `${w}x${h}`;
  const phone = w < 768;
  const { ctx, page } = await signIn(browser, size);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(`${BASE}/projects?p=${SLUG}`);
    await page.locator(".project-messages .msg").first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(800);
    await shot(page, `${row}-opened`);
    const gap = await page.locator(".project-messages").evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
    check("opens on the latest message", gap <= 4, { gap });
    const o = await overflow(page);
    check("no horizontal scrolling", o.page <= 0 && o.conversation <= 0, o);
    check("composer in view", await inView(composer(page)));
    await reachable(page, ".project-composer", ["Attach files", "Dictate message", "Send"], "idle");
    if (phone) {
      const sizes = await page.evaluate(() => [...document.querySelectorAll(".project-composer button")].filter((b) => b.offsetParent).map((b) => { const r = b.getBoundingClientRect(); return { label: b.getAttribute("aria-label") ?? b.textContent, w: Math.round(r.width), h: Math.round(r.height) }; }));
      check("send, mic and attach are 44 px", sizes.length >= 3 && sizes.every((s) => s.w >= 44 && s.h >= 44), sizes);
      const beside = await page.evaluate(() => {
        const c = document.querySelector(".project-messages")?.getBoundingClientRect();
        return c ? Math.round(c.width) : 0;
      });
      check("the conversation is full width", beside >= w - 40, { width: beside });
    }

    // Send text.
    const text = `Typed on ${row} ${Date.now()}`;
    await composer(page).fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction((t) => document.querySelector(".project-messages .msg:last-child")?.textContent.includes(t), text, { timeout: 15000 }).catch(() => {});
    check("send text", (await latest(fx.leadThread))?.body === text);

    // Paste an image.
    await composer(page).focus();
    await page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], "image.png", { type: "image/png" }));
      document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, PNG.toString("base64"));
    await page.locator(".attach-chips .chip").first().waitFor({ timeout: 10000 }).catch(() => {});
    await page.waitForFunction(() => !document.querySelector(".attach-chips [role=status]"), null, { timeout: 10000 }).catch(() => {});
    await composer(page).fill(`Pasted on ${row}`);
    await reachable(page, ".project-composer", ["Attach files", "Dictate message", "Send"], "attachment pending");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForTimeout(1200);
    const pasted = await latest(fx.leadThread);
    check("paste an image", pasted?.body === `Pasted on ${row}` && pasted.files?.length === 1, { body: pasted?.body, files: pasted?.files?.length });
    check("the image shows inline", (await lastMsg(page).locator("img").count()) === 1);

    // Dictate: one tap on the mic starts listening (the wider "Listening" button), a second stops; the transcript lands
    // in the composer, then Send.
    const mic = page.getByRole("button", { name: "Dictate message" });
    if (check("a dictation button", (await mic.count()) === 1)) {
      await page.evaluate(() => { window.__holdDictation = true; });
      await mic.click();
      await shot(page, `${row}-listening`);
      await reachable(page, ".project-composer", ["Attach files", "Stop dictation", "Send"], "listening");
      await page.getByRole("button", { name: "Stop dictation" }).click();
      await page.evaluate(() => { window.__holdDictation = false; });
      await page.waitForFunction(() => document.querySelector(".project-composer textarea")?.value.includes("voice note"), null, { timeout: 5000 }).catch(() => {});
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForTimeout(1200);
      check("dictated text posted on the lead thread", (await latest(fx.leadThread))?.body === "voice note from the phone");
    }

    // The lead answers; read its reply aloud.
    const answer = `Heard you on ${row}. **Done.**`;
    await call(fx.leadToken, "POST", `/v1/threads/${fx.leadThread}/messages`, { body: answer });
    await page.waitForFunction((t) => document.querySelector(".project-messages .msg:last-child")?.textContent.includes(t), `Heard you on ${row}`, { timeout: 15000 }).catch(() => {});
    const read = lastMsg(page).getByRole("button", { name: /^Read aloud/ });
    if (check("a read-aloud button on the lead's reply", (await read.count()) === 1)) {
      await read.click();
      const spoken = await page.evaluate(() => window.__spoken.at(-1) ?? "");
      check("reads the reply", spoken.includes(`Heard you on ${row}`) && !spoken.includes("**"), { spoken });
    }

    // The keyboard (a phone's): the visual viewport shrinks; the composer stays above it.
    if (phone) {
      await composer(page).focus();
      await page.setViewportSize({ width: w, height: Math.round(h * 0.55) });
      await page.waitForTimeout(500);
      await shot(page, `${row}-keyboard`);
      check("composer above the keyboard", await inView(composer(page)));
      const ko = await overflow(page);
      check("no horizontal scrolling with the keyboard", ko.page <= 0, ko);
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(300);
    }

    // The header's actions wait behind one "…" on the title's row; each item does what its button did.
    await headerMenu(page, w, phone);
    // The threads, goal and timer: behind a control, not beside the conversation.
    if (check("Show threads in the menu", await menuHas(page, "button", /^Show threads/))) {
      await choose(page, "button", /^Show threads/);
      await page.waitForTimeout(300);
      await shot(page, `${row}-threads`);
      check("Show threads opens the threads", await page.locator("#project-board").isVisible());
      if (phone) {
        const board = await page.locator("#project-board").boundingBox();
        check("threads take the page on a phone", !!board && board.width >= w - 40, board);
      }
      await choose(page, "button", /^Hide threads/);
      await page.waitForTimeout(300);
      check("Hide threads closes them", (await page.locator("#project-board").count()) === 0);
    }
    if (phone) {
      check("the goal and facts wait behind About", !(await page.locator(".chat-goal").isVisible()) && !(await page.locator(".project-facts").isVisible()));
      await choose(page, "button", "About");
      await page.waitForTimeout(300);
      await shot(page, `${row}-about`);
      check("About shows the goal and facts", (await page.locator(".chat-goal").isVisible()) && (await page.locator(".project-facts").isVisible()));
      const goal = page.locator(".chat-goal");
      if (await goal.count()) {
        const overlap = await page.evaluate(() => {
          const g = document.querySelector(".chat-goal")?.getBoundingClientRect();
          const m = document.querySelector(".project-messages")?.getBoundingClientRect();
          return g && m ? Math.round(g.bottom - m.top) : 0;
        });
        check("the goal does not overlap the conversation", overlap <= 0, { overlap });
      }
    }
    // The lead thread's own page: the same mic, beside its attach and Send.
    await page.goto(`${BASE}/t/${fx.leadThread}`);
    await page.locator(".dock-row textarea").waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    await reachable(page, ".dock-row", ["Attach files", "Dictate reply", "Send"], "thread, idle");
    await page.evaluate(() => { window.__holdDictation = true; });
    await page.locator(".dock-row").getByRole("button", { name: "Dictate reply" }).click();
    await shot(page, `${row}-thread-listening`);
    await reachable(page, ".dock-row", ["Attach files", "Stop dictation", "Send"], "thread, listening");
    await page.locator(".dock-row").getByRole("button", { name: "Stop dictation" }).click();
    check("no page errors", errors.length === 0, errors);
  } finally {
    await ctx.close();
  }
}

/** The "New" divider and a pending attachment outlive live refetches of the lead thread and of the project:
 *  an earlier read cursor, then own, incoming, own; a lead reply while open and a project title edit, in both orders. */
async function staysPut(browser, size, fx) {
  row = `${size.join("x")} refetch`;
  const slug = `${P}-new`;
  const me = (await api("GET", "/v1/me")).member.handle;
  await api("POST", "/v1/projects", { slug, title: "Divider", goal: "Keep the New divider in place.", lead: LEAD, owner: me });
  created.projects.push(slug);
  const leadThread = (await api("GET", `/v1/projects/${slug}`)).lead_thread;
  const asLead = (body) => call(fx.leadToken, "POST", `/v1/threads/${leadThread}/messages`, { body });
  const asMe = (body) => api("POST", `/v1/projects/${slug}/lead`, { body });
  await asMe("Read before: own");
  await api("GET", `/v1/threads/${leadThread}`); // my read cursor: here
  await asLead("Unread: the lead's incoming message");
  await asMe("After it: own again");
  const { ctx, page } = await signIn(browser, size);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  // The message right after the divider, or null without one.
  const divided = () => page.evaluate(() => {
    const d = document.querySelector(".project-messages .new-divider");
    return d ? d.nextElementSibling?.querySelector(".msg-body")?.textContent?.trim() ?? "" : null;
  });
  const chips = () => page.locator(".project-composer .attach-chips .chip").count();
  let title = 0;
  const editTitle = async () => {
    await api("PATCH", `/v1/projects/${slug}`, { title: `Divider ${++title}` });
    await page.waitForFunction((t) => document.body.textContent.includes(t), `Divider ${title}`, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1200);
  };
  let n = 0;
  const leadReply = async () => {
    const body = `Live reply ${++n}`;
    await asLead(body);
    await page.waitForFunction((t) => document.querySelector(".project-messages .msg:last-child")?.textContent.includes(t), body, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1200);
  };
  try {
    await page.goto(`${BASE}/projects?p=${slug}`);
    await page.locator(".project-messages .msg").first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(1500); // the opening resync has landed
    const at = "Unread: the lead's incoming message";
    check("New before the first unread incoming message, on opening", (await divided()) === at, { divided: await divided() });
    await composer(page).focus();
    await page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], "pending.png", { type: "image/png" }));
      document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, PNG.toString("base64"));
    await page.locator(".project-composer .attach-chips .chip").first().waitFor({ timeout: 10000 }).catch(() => {});
    check("an attachment pending", (await chips()) === 1);
    await leadReply();
    check("New stays after a lead reply", (await divided()) === at, { divided: await divided() });
    check("the attachment stays after a lead reply", (await chips()) === 1);
    await editTitle();
    check("New stays after a project edit", (await divided()) === at, { divided: await divided() });
    check("the attachment stays after a project edit", (await chips()) === 1);
    await leadReply();
    check("New stays after a project edit, then a lead reply", (await divided()) === at, { divided: await divided() });
    check("the attachment stays after a project edit, then a lead reply", (await chips()) === 1);
    check("no page errors", errors.length === 0, errors);
  } finally {
    await ctx.close();
  }
}

const browser = await chromium.launch({ executablePath: CHROMIUM, args: ["--no-sandbox"] });
try {
  const fx = await seed();
  for (const size of SIZES) await runSize(browser, size, fx);
  if (!ONLY_SHOTS) await staysPut(browser, SIZES[0], fx);
  if (!ONLY_SHOTS) for (const size of [SIZES[0], SIZES.at(-1)]) await menuAbsent(browser, size);
} finally {
  await browser.close();
  await cleanup();
}
if (!ONLY_SHOTS) {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
