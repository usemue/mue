// Web parity 5/5: the last four routes the web did not reach, each from where a person looks for it, shown only to who
// may use it (the server's `can.*` flag), and working end to end.
//   R  threads.byref    Search: a `key=value` query lists the threads carrying that ref (spaces in the value too); the
//                       thread page links there.
//   L  learn            Thread page, Thread options: Record a learning (can.learn: may write under learnings/).
//   W  projects.wake    Project page, Project options: Wake timer, set and cancel (can.wake: may post to the lead).
//   X  experiments.pin  Experiment page: Pin a thread to an arm (can.pin: a channel admin of the router or an operator).
// A Playwright script, not run by `bun test`. It seeds its own channels, members, path rule and project under a
// run-unique prefix and removes them in `finally`. Point it at a throwaway server only (test/browser/run.sh does).
//
//   MUE_BASE=http://127.0.0.1:7573 MUE_TOKEN=<admin bearer token> MUE_PLAYWRIGHT=<path to a playwright module> \
//     node test/browser/web-parity-5.mjs
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,390), MUE_SHOTS (screenshots: one per
// page per width, and of failures).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`web-parity-5.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const CHROMIUM = process.env.MUE_CHROMIUM ?? "/usr/bin/chromium";
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,390").split(",").map(Number);
const SHOTS = process.env.MUE_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const q = (o) => `?${new URLSearchParams(o)}`;
const api = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};
const configFile = async (path) => api("GET", `/v1/config/file${q({ path })}`).then((f) => f.text ?? f.content ?? null, () => null);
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

// ---- Fixtures. READER may do each action; PEER reads everything READER reads and may do none of them; OUTSIDER cannot
// read the ref channel; XADMIN is a channel admin of the experiment tree.
const P = `wp${Date.now().toString(36)}`;
const READER = `${P}-reader`, PEER = `${P}-peer`, OUTSIDER = `${P}-out`, XADMIN = `${P}-xadmin`;
const REF = `${P}-ref`, LEADS = `${P}-leads`, XP = `${P}-xp`, SLUG = `${P}-proj`;
const PR = `https://github.com/example/repo/pull/${Date.now() % 100000}`;
const created = { members: [], threads: [], channels: [], config: null, project: false, docs: [] };

async function seed() {
  for (const h of [READER, PEER, OUTSIDER, XADMIN]) {
    await api("POST", "/v1/people/invite", { handle: h, name: h, kind: "human" });
    created.members.push(h);
  }
  const tags = await configFile("taxonomy/tags.yaml");
  const chan = (id, title, grants = "") => `schema: 1\nid: ch_${id}\ntitle: ${title}\n${grants}`;
  // Each arm's last exit reaches the router's out, as an experiment requires.
  const toOut = "process:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../ab/out }]\n";
  const files = {
    [`channels/${REF}/channel.yaml`]: chan(`${P}ref`, `Refs ${P}`, `access:\n  grants:\n    read: [member:${READER}, member:${PEER}]\n`),
    [`channels/${LEADS}/channel.yaml`]: chan(`${P}leads`, `Leads ${P}`, `access:\n  grants:\n    read: [member:${READER}, member:${PEER}, member:claude]\n    post: [member:${READER}, member:claude]\n`),
    [`channels/${XP}/channel.yaml`]: chan(`${P}xp`, `Lab ${P}`, `access:\n  grants:\n    admin: [member:${XADMIN}]\n    claim: [role:member]\n`),
    [`channels/${XP}/src/channel.yaml`]: chan(`${P}xpsrc`, "Source"),
    [`channels/${XP}/ab/channel.yaml`]: chan(`${P}xpab`, `AB ${P}`, "process:\n  experiment:\n    salt: v1\n    arms:\n      - { id: a, channel: ../a1, weight: 50 }\n      - { id: b, channel: ../b1, weight: 50 }\n    out: { to: ../after }\n"),
    [`channels/${XP}/a1/channel.yaml`]: chan(`${P}xpa1`, "A1", toOut),
    [`channels/${XP}/b1/channel.yaml`]: chan(`${P}xpb1`, "B1", toOut),
    [`channels/${XP}/after/channel.yaml`]: chan(`${P}xpafter`, "After"),
    // Only READER (and admins) may write learnings: PEER may read the thread but not record one.
    "taxonomy/tags.yaml": `${(tags ?? "paths:\n").trimEnd()}\n  "workspace:learnings/": { grants: { edit: [member:${READER}] } }\n`,
  };
  created.config = { "taxonomy/tags.yaml": tags };
  // The leads channel stays: it now holds the project's lead thread, which a removed channel may not (as project-page).
  created.channels = Object.keys(files).filter((f) => f.startsWith("channels/") && !f.startsWith(`channels/${LEADS}/`));
  await applyConfig(files, `web-parity-5 ${P}`);
  await api("POST", "/v1/projects", { slug: SLUG, title: `Wake ${P}`, goal: `Prove the wake timer for ${P}.`, lead: "claude", lead_channel: LEADS });
  created.project = true;
}

async function cleanup() {
  for (const t of created.threads.reverse()) await api("POST", `/v1/threads/${t}/cancel`, {}).catch(() => {});
  if (created.project) {
    await api("POST", `/v1/projects/${SLUG}/wake`, { cancel: true }).catch(() => {});
    for (const f of ["tasks.yaml", "project.yaml"]) await api("DELETE", `/v1/docs/file${q({ path: `projects/${SLUG}/${f}` })}`).catch(() => {});
  }
  for (const p of created.docs) await api("DELETE", `/v1/docs/file${q({ path: p })}`).catch(() => {});
  if (created.config) {
    const files = { ...created.config, ...Object.fromEntries(created.channels.map((f) => [f, null])) };
    await applyConfig(files, `web-parity-5 ${P}: clean up`).catch((e) => console.log(`cleanup: config not fully restored (${e.message.slice(0, 200)})`));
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

async function open(ctx, path, ready = "h1") {
  const page = await ctx.newPage();
  const s = { page, dialogs: [], errors: [] };
  page.on("dialog", async (d) => { s.dialogs.push(d.message()); await d.accept().catch(() => {}); });
  page.on("pageerror", (e) => s.errors.push(String(e)));
  await page.goto(BASE + path);
  await page.locator(ready).first().waitFor({ timeout: 15000 });
  return s;
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${P}-${name}.png`, fullPage: true }).catch(() => {});
}

/** Opens an ActionMenu by its label and says whether an item with this text is in it. */
async function menuHas(page, label, text) {
  await page.locator(`summary[aria-label="${label}"]`).click();
  const item = page.locator(`details[open] button`, { hasText: text });
  return (await item.count()) > 0 && (await item.first().isVisible().catch(() => false));
}

async function main() {
  await seed();
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
  try {
    for (const width of WIDTHS) {
      // A thread in the ref channel carrying the PR as its ref, and a thread in the experiment's source to pin.
      const th = await api("POST", `/v1/channels/${encodeURIComponent(REF)}/threads`, { title: `Ref thread ${P} w${width}`, body: "" });
      created.threads.push(th.id);
      await api("PUT", `/v1/threads/${th.id}/refs`, { key: "github.pr", value: `${PR}-${width}` });
      const refQuery = `github.pr=${PR}-${width}`;

      row = `R1@${width}`; // a reader finds the thread by its ref, from the thread page's link and from search
      {
        const ctx = await signIn(browser, READER, width);
        const s = await open(ctx, `/t/${th.id}`);
        const link = s.page.locator(`a[aria-label="Threads with the ref ${refQuery}"]`);
        if (check("thread page links its ref to search", await link.isVisible().catch(() => false))) {
          await link.click();
          await s.page.locator(".ref-results").waitFor({ timeout: 10000 }).catch(() => {});
        } else await s.page.goto(`${BASE}/search${q({ q: refQuery })}`);
        const hit = s.page.locator(".ref-results a", { hasText: th.title ?? `Ref thread ${P} w${width}` });
        await hit.first().waitFor({ timeout: 10000 }).catch(() => {});
        check("search lists the thread under Threads with this ref", (await hit.count()) === 1);
        check("status counts the ref hit", /1 thread with this ref/.test(await s.page.locator(".search-status").innerText()));
        await shot(s.page, `search-${width}`);
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `R2@${width}`; // a member who cannot read the channel finds nothing by the same ref
      {
        const ctx = await signIn(browser, OUTSIDER, width);
        const s = await open(ctx, `/search${q({ q: refQuery })}`);
        await s.page.waitForFunction(() => !/Searching/.test(document.querySelector(".search-status")?.textContent ?? "Searching"), null, { timeout: 10000 }).catch(() => {});
        check("no ref results for an outsider", (await s.page.locator(".ref-results").count()) === 0);
        check("status says 0 threads with this ref", /0 threads with this ref/.test(await s.page.locator(".search-status").innerText()));
        await ctx.close();
      }

      row = `R3@${width}`; // refs whose values have spaces, or `=`, `&` and `#` in a URL: each one's link lists the thread
      {
        const refs = [["ticket.title", `release candidate ${P} w${width}`], ["ci.run", `https://ci.example/run?id=${P}&w=${width}#log`]];
        for (const [key, value] of refs) await api("PUT", `/v1/threads/${th.id}/refs`, { key, value });
        const ctx = await signIn(browser, READER, width);
        for (const [key, value] of refs) {
          const s = await open(ctx, `/t/${th.id}`);
          const link = s.page.locator(`a[aria-label="Threads with the ref ${key}=${value}"]`);
          if (check(`thread page links ${key} to search`, await link.isVisible().catch(() => false))) {
            await link.click();
            const hit = s.page.locator(".ref-results a", { hasText: `Ref thread ${P} w${width}` });
            await hit.first().waitFor({ timeout: 10000 }).catch(() => {});
            check(`${key}: search lists the thread under Threads with this ref`, (await hit.count()) === 1, value);
            check(`${key}: status counts the ref hit`, /1 thread with this ref/.test(await s.page.locator(".search-status").innerText()));
          }
          check("no page errors", !s.errors.length, s.errors);
          await s.page.close();
        }
        await ctx.close();
      }

      row = `L1@${width}`; // PEER reads the thread but may not write learnings: no Record a learning
      {
        const ctx = await signIn(browser, PEER, width);
        const s = await open(ctx, `/t/${th.id}`);
        check("peer is not offered Record a learning", !(await menuHas(s.page, "Thread options", "Record a learning")));
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `L2@${width}`; // READER records a learning from the thread; it lands under learnings/ naming the thread
      {
        const ctx = await signIn(browser, READER, width);
        const s = await open(ctx, `/t/${th.id}`);
        if (!check("reader is offered Record a learning", await menuHas(s.page, "Thread options", "Record a learning"))) { await shot(s.page, `l2-fail-${width}`); await ctx.close(); continue; }
        await s.page.locator("details[open] button", { hasText: "Record a learning" }).click();
        const form = s.page.locator('form[aria-label="Record a learning"]');
        await form.waitFor({ timeout: 5000 });
        const title = `Lesson ${P} w${width}`;
        await form.getByLabel("Title").fill(title);
        await form.getByLabel("What was learned").fill("Refs make threads findable.");
        await form.getByLabel(/Tags/).fill("parity, refs");
        await shot(s.page, `learn-form-${width}`);
        await form.getByRole("button", { name: "Record learning" }).click();
        const done = form.locator(".ok a");
        await done.waitFor({ timeout: 10000 }).catch(() => {});
        const path = (await done.innerText().catch(() => "")).trim();
        if (check("recorded, with a link to the document", /^learnings\/.+\.md$/.test(path), path)) {
          created.docs.push(path);
          const doc = await api("GET", `/v1/docs/file${q({ path })}`);
          const text = doc.text ?? doc.content ?? "";
          check("server: the learning names the thread, its title and tags", text.includes(`thread: ${th.id}`) && text.includes(title) && text.includes("refs"), text.slice(0, 200));
        }
        await shot(s.page, `learn-done-${width}`);
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `W1@${width}`; // PEER reads the lead conversation but may not post there: no Wake timer
      {
        const ctx = await signIn(browser, PEER, width);
        const s = await open(ctx, `/projects${q({ p: SLUG })}`, ".project-heading");
        check("peer is not offered Wake timer", !(await menuHas(s.page, "Project options", "Wake timer")));
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `W2@${width}`; // READER sets a timer with a note, sees it, then cancels it
      {
        const ctx = await signIn(browser, READER, width);
        const s = await open(ctx, `/projects${q({ p: SLUG })}`, ".project-heading");
        if (!check("reader is offered Wake timer", await menuHas(s.page, "Project options", "Wake timer"))) { await shot(s.page, `w2-fail-${width}`); await ctx.close(); continue; }
        await s.page.locator("details[open] button", { hasText: "Wake timer" }).click();
        const form = s.page.locator("#project-wake");
        await form.waitFor({ timeout: 5000 });
        const note = `Check the deploy ${P} w${width}`;
        await form.getByLabel(/Duration/).fill("2h");
        await form.getByLabel(/Note/).fill(note);
        await shot(s.page, `wake-form-${width}`);
        await form.getByRole("button", { name: "Set timer" }).click();
        await s.page.locator(".chat > .ok", { hasText: "The lead wakes" }).waitFor({ timeout: 10000 }).catch(() => {});
        check("notice says when the lead wakes", await s.page.locator(".chat > .ok", { hasText: "The lead wakes" }).isVisible().catch(() => false));
        const set = (await api("GET", `/v1/projects/${SLUG}`)).lead_wake;
        check("server: timer set about 2h out, with the note", set && set.note === note && Math.abs(Date.parse(set.at) - Date.now() - 7200_000) < 300_000, set);
        // Reopen: the panel shows the timer and its note, and cancels it.
        await s.page.waitForFunction(() => [...document.querySelectorAll(".project-facts span")].some((e) => /wakes/.test(e.textContent ?? "")), null, { timeout: 10000 }).catch(() => {});
        await menuHas(s.page, "Project options", "Wake timer");
        await s.page.locator("details[open] button", { hasText: "Wake timer" }).click();
        await form.waitFor({ timeout: 5000 });
        check("panel shows the timer's note", (await form.locator(".wake-current").innerText().catch(() => "")).includes(note));
        await shot(s.page, `wake-set-${width}`);
        await form.getByRole("button", { name: "Cancel timer" }).click();
        await s.page.locator(".chat > .ok", { hasText: "Timer cancelled" }).waitFor({ timeout: 10000 }).catch(() => {});
        check("server: timer cancelled", (await api("GET", `/v1/projects/${SLUG}`)).lead_wake === null);
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      const src = await api("POST", `/v1/channels/${encodeURIComponent(`${XP}/src`)}/threads`, { title: `Pin me ${P} w${width}`, body: "" });
      created.threads.push(src.id);

      row = `X1@${width}`; // PEER reads the experiment but is not its channel admin: no Pin a thread
      {
        const ctx = await signIn(browser, PEER, width);
        const s = await open(ctx, `/experiment/${XP}/ab`);
        await s.page.locator(".xp-table").first().waitFor({ timeout: 10000 }).catch(() => {});
        check("peer sees the report", (await s.page.locator(".xp-table").count()) > 0);
        check("peer is not offered Pin a thread", (await s.page.locator('form[aria-label="Pin a thread to an arm"]').count()) === 0);
        check("no page errors", !s.errors.length, s.errors);
        await ctx.close();
      }

      row = `X2@${width}`; // XADMIN pins the source thread to arm b before it enters
      {
        const ctx = await signIn(browser, XADMIN, width);
        const s = await open(ctx, `/experiment/${XP}/ab`);
        const form = s.page.locator('form[aria-label="Pin a thread to an arm"]');
        await form.waitFor({ timeout: 10000 }).catch(() => {});
        if (!check("channel admin is offered Pin a thread", await form.isVisible().catch(() => false))) { await shot(s.page, `x2-fail-${width}`); await ctx.close(); continue; }
        await form.getByLabel("Thread ID").fill(src.id);
        await form.getByLabel("Arm").selectOption("b");
        await form.getByRole("button", { name: "Pin" }).click();
        await form.locator(".ok").waitFor({ timeout: 10000 }).catch(() => {});
        check("pinned notice", /Pinned to arm b/.test(await form.locator(".ok").innerText().catch(() => "")));
        const report = await api("GET", `/v1/experiments/${encodeURIComponent(`${XP}/ab`)}`);
        check("server: the lineage is pinned to b", report.pending.some((p) => p.lineage === (src.lineage_id ?? src.id) && p.arm === "b" && p.via === "pin"), report.pending);
        // A second pin of the same lineage is refused with the server's words.
        await form.getByLabel("Thread ID").fill(src.id);
        await form.getByRole("button", { name: "Pin" }).click();
        await form.locator(".error").waitFor({ timeout: 10000 }).catch(() => {});
        check("a second pin shows the server's refusal", /already has an arm/.test(await form.locator(".error").innerText().catch(() => "")));
        await shot(s.page, `pin-${width}`);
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
