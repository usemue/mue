// What `serve` (main.ts) works out for an agent launch before it touches anything: whether this machine can do the
// offered run and with which settings, and the text its conversation is sent.
import type { Offer } from "../server/work.ts";
import { optionValue } from "../domain/run-key.ts";
import { runtimeAboveCap } from "../domain/runtime-mode.ts";
import type { HostConf, Parked, RunSettings } from "./main.ts";
import type { T3Project, T3Provider } from "./t3.ts";

export type AgentRun = Exclude<Offer["run"], { runner: "script" }>;
type Model = T3Provider["models"][number];

/** The run's options (ADR 0023) as T3 takes them, typed, in one order; throws on one the model does not take. */
function optionsFor(run: AgentRun, model: Model): { id: string; value: string | boolean }[] {
  return Object.entries(run.options ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, asked]) => {
    const o = model.options?.find((x) => x.id === id), value = o && optionValue(o, asked);
    if (value === undefined) throw new Error(`${run.model} does not take ${id}=${asked} in T3 here`);
    return { id, value };
  });
}

/** The access level the run gets; throws on one this machine or its provider does not allow. */
function modeFor(run: AgentRun, provider: T3Provider, cap: string): string {
  // This wrapper's own runtime_mode is a ceiling (ADR 0020, S2): a channel step never runs this machine at more access.
  const capped = runtimeAboveCap(run.runtime_mode, cap);
  if (capped) throw new Error(`refused: ${capped}`);
  const mode = run.runtime_mode ?? cap;
  if (provider.runtimeModes && !provider.runtimeModes.includes(mode)) throw new Error(`${run.provider} cannot run in ${mode} mode here`);
  return mode;
}

/** An offered agent run as this machine starts it: its T3 project, effort and options, and its settings; throws, saying why, when it cannot. */
export function runHere(o: Offer, run: AgentRun, here: { projects: T3Project[]; providers: T3Provider[]; conf: Pick<HostConf, "runtime_mode"> }) {
  const project = here.projects.find((x) => x.title === run.workspace);
  if (!project) throw new Error(`no T3 project named ${run.workspace} here`);
  const provider = here.providers.find((x) => x.id === run.provider);
  const model = provider?.models.find((m) => m.slug === run.model);
  if (!provider || !model) throw new Error(`${run.provider} ${run.model} is not available in T3 here`);
  const runtimeMode = modeFor(run, provider, here.conf.runtime_mode);
  if (run.effort !== "default" && !model.effortOption) throw new Error(`${run.model} has no effort setting in T3`);
  const effort = run.effort === "default" ? null : { option: model.effortOption!, value: run.effort };
  const options = optionsFor(run, model);
  const sensitive = !!o.thread.sensitive;
  const settings: RunSettings = {
    workspace: run.workspace, provider: run.provider, model: run.model, effort: run.effort, ...(options.length ? { options: Object.fromEntries(options.map((x) => [x.id, x.value])) } : {}), runtimeMode, worktree: run.worktree, secrets: [...o.secrets].sort(),
    sensitive, transcript: sensitive ? "none" : o.thread.transcript ?? "normal",
  };
  return { project, effort, options, settings };
}

/** The continuation prompt, when `prev` (the conversation being continued) was last sent the same step: only what is new (ADR 0003). Otherwise null: the full prompt. */
export function deltaFor(o: Offer, prev: Parked | null): string | null {
  return prev && o.continuation?.after === prev.claimId && !!o.step && prev.step === o.step ? o.continuation.prompt : null;
}

/** What a launch's text is written from. `cont`: it continues a conversation; `delta`: with this alone (`deltaFor`); `note`: a warning to put first. */
export interface Launch { o: Offer; member: string; server: string; home: string; agentDir: string; dir: string; scratch: string; envFile: string | null; /** Its environment's `prepare.sh` ran: the file of variables it wrote, null when it wrote none. */ prepared?: { env: string | null } | undefined; cont: boolean; delta: string | null; note: string | null }

/** A file of the skill as pinned for the thread, in the claim directory; null when the server sent none. */
const skillFile = (x: Launch, name: string): string | null => (x.o.skill[`skills/mue/${name}`] ? `${x.dir}/skills/mue/${name}` : null);
const shell = (line: string): string[] => ["```sh", line, "```"];
const KEEP_EXPORTS = "Every `mue` command needs those variables (prefix them if your shell does not keep exports).";

/** A lead: no claim to take; it acts as its agent, and is woken again in this conversation. */
function leadPreamble(x: Launch, where: string): string[] {
  const setup = shell(`unset MUE_CLAIM_TOKEN_FILE MUE_TOKEN; export MUE_SERVER=${x.server} MUE_CONFIG_DIR=${x.agentDir} MUE_LEAD_WAKE=${x.o.claim_id} MUE_SCRATCH_DIR=${x.scratch} PATH=${x.home}/bin:$PATH`);
  // The Mue-wide lead guide in place of the worker skill, whose first step is a claim a lead never takes; an older
  // server sends none, and the lead is pointed at the skill as before.
  const guide = skillFile(x, "LEAD.md"), file = guide ?? skillFile(x, "SKILL.md");
  const what = guide ? "Your Mue lead guide" : "Your Mue skill";
  if (x.cont) {
    return [
      `You are woken again as this project's lead, in this same conversation. ${x.delta ? `Only what is new follows (${where}).` : `The lead thread as it stands now follows; ${where}.`} Your Mue CLI acts as @${x.member}; this wake has its own MUE_LEAD_WAKE, so set it up again:`,
      ...setup,
      ...(file ? [`${what} is now at ${file}.`] : []),
      "",
    ];
  }
  return [
    ...(file ? [`${what} is ${file}: read it first.`] : []),
    `You are a Mue project lead. Your Mue CLI acts as @${x.member}, with your own agent's rights; set it up in your shell before anything else:`,
    ...setup,
    KEEP_EXPORTS,
    "",
  ];
}

function workerPreamble(x: Launch, where: string): string[] {
  const setup = shell(`export MUE_SERVER=${x.server} MUE_CLAIM_TOKEN_FILE=${x.dir}/token MUE_SCRATCH_DIR=${x.scratch} PATH=${x.home}/bin:$PATH`);
  const skill = skillFile(x, "SKILL.md");
  const last = [
    // The scratch directory goes with the claim: anything to keep belongs in the work itself.
    `MUE_SCRATCH_DIR (${x.scratch}) is this claim's private scratch directory, removed when the claim ends.`,
    ...(x.envFile ? [`Secrets for this step are in ${x.envFile}: load them with \`set -a; . ${x.envFile}; set +a\` when a command needs them; never print them.`] : []),
    ...(x.prepared ? [`The \`prepare.sh\` of this step's environment has run in your worktree.${x.prepared.env ? ` It set variables in ${x.prepared.env}: load them with \`set -a; . ${x.prepared.env}; set +a\` in each command that needs them.` : ""}`] : []),
    "",
  ];
  const back = "Your earlier claim on this Mue thread has ended and the thread is back with you, in this same conversation.";
  if (x.delta) {
    return [
      `${back} The step, its rules and your skill are unchanged; only what is new follows (${where}). This is a new claim with a new token: set up the CLI again, then run \`mue claim ${x.o.thread.id}\` before anything else:`,
      ...setup,
      ...(skill ? [`Your Mue skill is now at ${skill}.`] : []),
      ...last,
    ];
  }
  return [
    ...(x.cont ? [`${back} This is a new claim with a new token: set up the CLI again as below, then run \`mue claim ${x.o.thread.id}\` before anything else. The thread as it stands now follows; ${where}.`, ""] : []),
    ...(skill ? [`Your Mue skill for this thread is ${skill}: read it first.`] : []),
    "You are working a Mue thread. Before anything else, set up the Mue CLI in your shell:",
    ...setup,
    KEEP_EXPORTS,
    ...last,
  ];
}

/** The text a launch sends: how to set up the CLI here, then the prompt (or, continued on the same step, only what is new). */
export function launchText(x: Launch): string {
  const prompt = x.delta ?? x.o.prompt;
  const where = prompt.includes("\n## Asked and answered\n") ? 'the answer is under "Asked and answered"' : x.delta ? 'what changed is under "New on the thread"' : "what changed is in the thread below";
  const preamble = (x.o.lead ? leadPreamble : workerPreamble)(x, where);
  return (x.note ? `${x.note}\n` : "") + preamble.join("\n") + prompt;
}
