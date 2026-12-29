// A run's model options in the browser (ADR 0023): the reroute dialog, the thread's override panel and the Flow side panel
// show what the chosen model takes and nothing else, send only that, and the banner, Operations, the thread and the
// channel's file say what was set. A Playwright script, not run by `bun test`. It seeds its own channel, agent and wrapper advert
// under a run-unique prefix and removes them in `finally`. Point it at a throwaway server only.
//
//   MUE_PLAYWRIGHT=<path to a playwright module> test/browser/run.sh run-options
//
// Optional: MUE_CHROMIUM (default /usr/bin/chromium), MUE_WIDTHS (default 1440,820,390), MUE_SHOTS (a folder for screenshots).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = process.env.MUE_BASE?.replace(/\/$/, "");
const TOKEN = process.env.MUE_TOKEN;
const PLAYWRIGHT = process.env.MUE_PLAYWRIGHT;
const missing = [["MUE_BASE", BASE], ["MUE_TOKEN", TOKEN], ["MUE_PLAYWRIGHT", PLAYWRIGHT]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`run-options.mjs needs ${missing.join(", ")}: MUE_BASE is the server, MUE_TOKEN an admin bearer token, MUE_PLAYWRIGHT the path to a playwright module.`);
  process.exit(2);
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
const WIDTHS = (process.env.MUE_WIDTHS ?? "1440,820,390").split(",").map(Number);
const SHOTS = process.env.MUE_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const call = async (token, method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};
const api = (method, path, body) => call(TOKEN, method, path, body);
const applyConfig = async (files, title) => {
  const d = await api("POST", "/v1/config/drafts", { files, title });
  return api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });
};

/** The select inside the label that starts with `name` (its options are part of the label's text). */
const option = (scope, name) => scope.locator("label").filter({ hasText: new RegExp(`^${name}(?![a-z])`) }).locator("select");

const results = [];
let row = "";
const check = (name, ok, extra) => {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${row} ${name}${ok || extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`);
};

const P = `ro${Date.now().toString(36)}`, AGENT = `${P}-agent`, CH = `${P}-build`, FILE = `channels/${CH}/channel.yaml`;
const OPUS = "claudeAgent:claude-opus-5-5:high", NEXT = "claudeAgent:claude-opus-5-6:high", SOL = "codex:gpt-6.1-sol:high";
const YAML = `schema: 1\nid: ch_${P}\ntitle: Options (${P})\nprocess:\n  run: { adapter: t3code, workspace: site, provider: claudeAgent, model: claude-opus-5-5, effort: high, options: { ultracode: true } }\n  exits:\n    done: { kind: settle, description: done }\naccess:\n  grants:\n    work: [member:${AGENT}]\n`;
const fast = { id: "fastMode", type: "boolean" }, ultra = { id: "ultracode", type: "boolean" };
const RUNS = [
  { provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"], options: [fast, ultra] }, { provider: "claudeAgent", model: "claude-opus-5-6", efforts: ["high"], options: [ultra] },
  { provider: "codex", model: "gpt-6.1-sol", efforts: ["high"], options: [{ id: "serviceTier", type: "select", values: ["default", "priority"] }] },
];

async function main() {
  await api("POST", "/v1/people/invite", { handle: AGENT, name: AGENT, kind: "agent" });
  await applyConfig({ [FILE]: YAML }, `run-options ${P}`);
  const { ticket: host } = await api("POST", "/v1/auth/tickets", { purpose: "host", handle: AGENT });
  const { token: wrapper } = await call(null, "POST", "/v1/host/enrol", { ticket: host });
  await call(wrapper, "POST", "/v1/host/hello", { version: "test", workspaces: ["site"], capacity: 4, runtime_mode: "full-access", runs: RUNS });
  const me = (await api("GET", "/v1/me")).member.handle;
  const threads = [];
  const browser = await chromium.launch({ executablePath: process.env.MUE_CHROMIUM ?? "/usr/bin/chromium", headless: true });
  try {
    for (const width of WIDTHS) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 } });
      const { ticket } = await api("POST", "/v1/auth/tickets", { purpose: "login", handle: me });
      const page = await ctx.newPage(), errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      page.on("dialog", (d) => void d.accept());
      await page.goto(`${BASE}/login?t=${encodeURIComponent(ticket)}`);
      await page.waitForLoadState("networkidle").catch(() => {});
      const shot = async (name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${width}.png` }); };
      const go = async (path) => { await page.goto(BASE + path); await page.locator("h1").first().waitFor({ timeout: 15000 }); };
      const noSideScroll = async () => check("no sideways scroll", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));

      row = `reroute@${width}`;
      const { id } = await api("POST", `/v1/channels/${CH}/threads`, { title: `Options at ${width}`, body: "" });
      threads.push(id);
      const reroute = async () => { await page.locator('summary[aria-label="Channel options"]').click(); await page.getByRole("button", { name: "Reroute…" }).click(); };
      await go(`/c/${CH}`);
      await reroute();
      const form = page.getByRole("form", { name: "Reroute this channel" });
      await option(form, "fastMode").waitFor({ timeout: 10000 });
      check("the channel's own option is shown as its", (await option(form, "ultracode").locator("option").first().innerText()) === "The channel's: true");
      await option(form, "fastMode").selectOption({ label: "On" });
      await option(form, "Run").selectOption(SOL);
      check("another model shows its own options only", await option(form, "serviceTier").isVisible() && !(await option(form, "fastMode").count()) && !(await option(form, "ultracode").count()));
      await option(form, "Run").selectOption(NEXT);
      check("a model that does not take fastMode does not offer it", !(await option(form, "fastMode").count()) && await option(form, "ultracode").isVisible());
      await option(form, "Run").selectOption("");
      check("a choice made before does not come back with the model", (await option(form, "fastMode").inputValue()) === "");
      await option(form, "fastMode").selectOption({ label: "On" });
      await option(form, "ultracode").selectOption({ label: "Take it off" });
      await form.getByRole("button", { name: "Check" }).click();
      const said = form.getByRole("status");
      await said.waitFor();
      check("a check says what would change", /Options\s*ultracode=true → fastMode=true/.test(await said.innerText()) && (await said.innerText()).includes("offers the run"), await said.innerText());
      await shot("reroute");
      await noSideScroll();
      await form.getByLabel("Reason").fill("Faster today");
      await form.getByRole("button", { name: "Reroute", exact: true }).click();
      const banner = page.getByLabel("This channel is rerouted");
      await banner.waitFor({ timeout: 10000 });
      check("the banner names the options", (await banner.innerText()).includes("fastMode=true"));
      const o = (await api("GET", `/v1/threads/${id}/why`));
      check("why gives the run's options", JSON.stringify(o.layer.options) === '{"fastMode":true}' && o.candidates.length === 1, o);

      row = `operations@${width}`;
      await go("/ops");
      const line = page.getByLabel("Active reroutes");
      await line.waitFor({ timeout: 10000 });
      check("Operations shows them", /Options\s*ultracode=true → fastMode=true/.test(await line.innerText()), await line.innerText());
      await line.scrollIntoViewIfNeeded();
      await shot("operations");
      await page.getByRole("button", { name: `Lift the reroute on ${CH}` }).click();
      await line.waitFor({ state: "detached", timeout: 10000 });

      row = `override@${width}`;
      await go(`/t/${id}`);
      await page.locator('summary[aria-label="Thread options"]').click();
      await page.getByRole("button", { name: "Override run…" }).click();
      const panel = page.getByRole("group", { name: "Override this thread's run" }), apply = panel.getByRole("button", { name: "Override", exact: true });
      check("nothing chosen, nothing to set", await apply.isDisabled());
      await option(panel, "fastMode").selectOption({ label: "On" });
      await panel.getByRole("checkbox").check();
      check("later steps need a run named", !(await option(panel, "fastMode").count()) && await apply.isDisabled());
      await panel.getByRole("checkbox").uncheck();
      await shot("override");
      await noSideScroll();
      await apply.click();
      const chip = page.locator(".chip", { hasText: `Runs ${OPUS} with fastMode=true, ultracode=true` });
      await chip.waitFor({ timeout: 10000 });
      check("the thread says what it runs with", true);
      await page.locator('summary[aria-label="Thread options"]').click();
      await page.getByRole("button", { name: "Override run…" }).click();
      await option(panel, "Run").selectOption(SOL);
      await option(panel, "serviceTier").selectOption("=priority");
      await apply.click();
      await page.locator(".chip", { hasText: `Runs ${SOL} with serviceTier=priority` }).waitFor({ timeout: 10000 });
      check("a run and its options go together", true);
      await page.locator('summary[aria-label="Thread options"]').click();
      await page.getByRole("button", { name: "Override run…" }).click();
      await panel.getByRole("button", { name: "Clear this thread's" }).click();
      await page.locator(".chip", { hasText: `Runs ${SOL}` }).waitFor({ state: "detached", timeout: 10000 });
      const panelOpen = async () => { await page.locator('summary[aria-label="Thread options"]').click(); await page.getByRole("button", { name: "Override run…" }).click(); };
      await panelOpen();
      await option(panel, "Run").selectOption(SOL);
      await option(panel, "serviceTier").selectOption("=priority");
      await panel.getByRole("checkbox").check();
      await apply.click();
      await page.getByText(`Later steps run ${SOL} with serviceTier=priority where it is allowed and offered.`).waitFor({ timeout: 10000 });
      check("the options kept for later steps are said", true);
      await panelOpen();
      await panel.getByRole("button", { name: "Clear the lineage's" }).click();
      await page.locator(".chip", { hasText: `Runs ${SOL}` }).waitFor({ state: "detached", timeout: 10000 });
      check("clearing puts the channel's back", JSON.stringify((await api("GET", `/v1/threads/${id}`)).run_layer.options) === '{"ultracode":true}');

      if (width >= 1000) {
        row = `flow@${width}`;
        await page.goto(`${BASE}/flow`);
        await page.getByText(`Options (${P})`).first().click({ timeout: 15000 });
        const side = page.getByLabel(`Design of #${CH}`);
        await option(side, "fastMode").selectOption({ label: "On" });
        await shot("flow");
        await side.getByRole("button", { name: /^Save/ }).click();
        await side.getByText("Saved.").waitFor({ timeout: 10000 });
        const file = async () => (await api("GET", `/v1/config/file?path=${encodeURIComponent(FILE)}`)).text;
        check("the channel's file keeps the option it had and gets the new one", /options: \{ ultracode: true, fastMode: true \}/.test(await file()), await file());
        await side.locator("label").filter({ hasText: /^Model/ }).locator("select").selectOption("codex:gpt-6.1-sol");
        await side.getByRole("button", { name: /^Save/ }).click();
        await side.getByText("Saved.").waitFor({ timeout: 10000 });
        check("another model starts with none", !(await file()).includes("options:"), await file());
        await applyConfig({ [FILE]: YAML }, `run-options ${P}: again`);
      }
      check("no page errors", !errors.length, errors);
      await ctx.close();
    }
  } finally {
    await browser.close();
    for (const id of threads) await api("POST", `/v1/threads/${id}/cancel`, {}).catch(() => {});
    await applyConfig({ [FILE]: null }, `run-options ${P}: clean up`).catch((e) => console.log(`cleanup: ${e.message.slice(0, 160)}`));
    await api("POST", `/v1/people/${AGENT}/remove`, {}).catch(() => {});
  }
}

await main().catch((e) => { check(`ran to the end: ${e.stack ?? e}`, false); });
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
