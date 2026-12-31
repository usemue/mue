// `prepare.sh` of a step's environment (ADR 0029): run in the claim's own worktree, before its agent starts or goes on.
import { writeFileSync } from "node:fs";

export interface PrepareInput {
  /** The script, as the thread's pinned revision has it. */
  script: string;
  /** The claim's directory. */
  dir: string;
  worktree: string;
  scratch: string;
  /** `MUE_ENV_FILE`: made here, empty, for the script to write shell lines to. */
  envFile: string;
  secrets: readonly { var: string; value: string }[];
  /** How long it may take, and how long it then gets to stop, in ms. */
  limit: number;
  grace: number;
}

/** `stopped`: Mue ended it, so it did not fail. `log`: the end of what it printed, without the claim's secrets. */
export type PrepareResult = { ok: true } | { ok: false; stopped: boolean; error: string; log: string };

export interface Preparing {
  pid: number;
  stop(why: string): void;
  done: Promise<PrepareResult>;
}

/** What is kept of the output in memory, and what of that is reported. */
const KEPT = 64 * 1024, REPORTED = 4000;

/** Signal its process group (it runs detached, as the leader); one already gone is no error, only false. */
export function signalGroup(pid: number, sig: NodeJS.Signals): boolean {
  try {
    return process.kill(-pid, sig);
  } catch {
    return false;
  }
}

/** `text` without a claim's secret values, for `prepare.sh` and script steps alike: the longest first, so one that holds another leaves nothing. */
export function withoutSecrets(text: string, values: readonly string[]): string {
  return values.filter((v) => v.length >= 4).sort((a, b) => b.length - a.length).reduce((s, v) => s.split(v).join("[secret]"), text);
}

/** Without the secrets, then cut: a cut first could leave a part of one, as the start of what is `KEPT` may. */
function reported(text: string, cut: boolean, secrets: PrepareInput["secrets"]): string {
  const clean = withoutSecrets(text, secrets.map((s) => s.value));
  return (cut ? clean.slice(Math.max(0, ...secrets.map((s) => s.value.length))) : clean).slice(-REPORTED);
}

/** Start it, as this user and in its own process group. It sees the claim's secrets, and none of the wrapper's own Mue variables. */
export function startPrepare(x: PrepareInput): Preparing {
  const file = `${x.dir}/prepare.sh`;
  writeFileSync(file, x.script, { mode: 0o600 });
  writeFileSync(x.envFile, "", { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MUE_")));
  const p = Bun.spawn(["bash", "-c", 'exec bash "$0" 2>&1', file], {
    cwd: x.worktree, stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true,
    env: { ...env, ...Object.fromEntries(x.secrets.map((s) => [s.var, s.value])), MUE_ENV_FILE: x.envFile, MUE_SCRATCH_DIR: x.scratch, TMPDIR: x.scratch },
  });
  const over: { why?: { text: string; stopped: boolean } } = {};
  let kill: ReturnType<typeof setTimeout> | undefined;
  const end = (text: string, stopped: boolean) => {
    if (over.why) return;
    over.why = { text, stopped };
    signalGroup(p.pid, "SIGTERM");
    kill = setTimeout(() => signalGroup(p.pid, "SIGKILL"), x.grace);
  };
  const timer = setTimeout(() => end(`took longer than ${Math.round(x.limit / 60_000)} minutes`, false), x.limit);

  let text = "", cut = false;
  const reader = p.stdout.getReader();
  const read = (async () => {
    const utf8 = new TextDecoder();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      text += utf8.decode(r.value, { stream: true });
      if (text.length > 2 * KEPT) {
        text = text.slice(-KEPT);
        cut = true;
      }
    }
  })().catch(() => {});

  const done = (async (): Promise<PrepareResult> => {
    const code = await p.exited;
    clearTimeout(timer);
    clearTimeout(kill);
    // What it left running goes with it: nothing else would end it, and it may hold the output open. What moved to another session is not waited for.
    signalGroup(p.pid, "SIGKILL");
    await Promise.race([read, Bun.sleep(1000)]);
    await reader.cancel().catch(() => {});
    if (!over.why && code === 0) return { ok: true };
    return { ok: false, stopped: over.why?.stopped ?? false, error: over.why?.text ?? `ended with exit code ${code}`, log: reported(text, cut, x.secrets) };
  })();
  return { pid: p.pid, stop: (reason) => end(reason, true), done };
}
