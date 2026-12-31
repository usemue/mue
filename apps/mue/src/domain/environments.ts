// Environments (ADR 0029): `environments/<name>/` compiled: what is installed on the machine a step runs on. Pure: no database, no clock.
import { decode, EnvironmentFile } from "../schema/config.ts";
import { canonical, contentHash, type Files, type Snapshot } from "./config.ts";
import { parse as parseYaml, type Borrowed } from "./config-yaml.ts";
import { type AdvertisedEnvironment, ENVIRONMENT_NAME, shortHash } from "./environment-advert.ts";
import { type Run, stepEnvironment } from "./runs.ts";

export interface Environment {
  name: string;
  description: string;
  /** Advisory labels: shown, never matched on. */
  provides: string[];
  /** What the image is built from: `environment.yaml`, `build.sh` and `boot.sh`, as written. Not `prepare.sh`, which changes nothing in it. */
  hash: string;
}

const FILES = ["environment.yaml", "build.sh", "boot.sh", "prepare.sh"];

/** What a wrapper says of the environment a step names, or undefined when it does not have it (or the step names none). */
export const environmentOn = (advert: { environments?: readonly AdvertisedEnvironment[] | undefined }, name: string | undefined): AdvertisedEnvironment | undefined =>
  name === undefined ? undefined : advert.environments?.find((e) => e.name === name);

/** Whether it is a step whose environment has a `prepare.sh` and that has no worktree to run it in. New configuration is refused it; an older revision may hold one. */
export const lacksWorktree = (run: Run | null | undefined): boolean => !!run?.prepares && !run.worktree;

/**
 * Why a run's step never starts on this wrapper, or null: it needs an environment the wrapper does not advertise, or one whose
 * `prepare.sh` would not run, for it is never skipped. Matched by name alone (ADR 0029); a cloud runner's row is judged by its
 * own names (`stepRefused`), and its agent runs the script itself.
 */
export function environmentProblem(advert: { environments?: readonly AdvertisedEnvironment[] | undefined; prepares?: boolean | undefined; runner?: string | undefined }, run: Run | null | undefined): string | null {
  const name = stepEnvironment(run);
  if (name === undefined || advert.runner !== undefined) return null;
  if (!environmentOn(advert, name)) return `does not advertise environment ${name}`;
  if (lacksWorktree(run)) return `cannot run the prepare.sh of environment ${name}: this run has no worktree of its own (process.run.worktree)`;
  return run?.prepares && !advert.prepares ? `does not run prepare.sh, which environment ${name} has: upgrade it (mue upgrade)` : null;
}

/** ` with environment media`, for a message about where a run is offered; nothing where its step needs none. */
export const inEnvironment = (run: Run | null | undefined): string => (stepEnvironment(run) === undefined ? "" : ` with environment ${stepEnvironment(run)}`);

/** The environment a claim's step named, as recorded: `hash` as its pinned revision defines it (null: no valid definition there), `running` as its machine says it was built (null: the machine only declares it). */
export interface ClaimEnvironment { name: string; hash: string | null; running: string | null }

/** `files`: where to read its definition, in the revision `rev`. */
export interface StepEnvironment extends ClaimEnvironment { rev: string; files: string[] }

/** What a claim on this wrapper records and its agent is told, or null: the step names no environment, or runs on a cloud runner. */
export function claimEnvironment(pinned: Pick<Snapshot, "rev" | "files" | "environments">, run: Run | null | undefined, advert: { environments?: readonly AdvertisedEnvironment[] | undefined; runner?: string | undefined }): StepEnvironment | null {
  const name = stepEnvironment(run);
  if (name === undefined || advert.runner !== undefined) return null;
  return {
    name, hash: pinned.environments.get(name)?.hash ?? null, running: environmentOn(advert, name)?.hash ?? null,
    rev: pinned.rev, files: FILES.map((f) => `environments/${name}/${f}`).filter((f) => pinned.files[f] !== undefined),
  };
}

/** Whether a machine was built from the pinned definition, in words, after the environment's name. A mismatch is said, and stops nothing. */
export function environmentState({ hash, running }: Pick<ClaimEnvironment, "hash" | "running">): string {
  if (running === null) return hash === null ? "declared by the machine, and not defined in the pinned configuration" : `declared by the machine (nothing was built from definition ${shortHash(hash)})`;
  if (running === hash) return `built from the pinned definition ${shortHash(hash)}`;
  return `built from definition ${shortHash(running)}, ${hash === null ? "and not defined in the pinned configuration" : `not the pinned ${shortHash(hash)}`}`;
}

/** What `mue why` says of the environment a step names: its pinned definition, and each agent whose wrapper has it. */
export interface EnvironmentView { name: string; hash: string | null; on: { agent: string; running: string | null; state: string }[] }

export function environmentView(pinned: Pick<Snapshot, "rev" | "files" | "environments">, run: Run | null | undefined, wrappers: readonly { agent: string; advert: { environments?: readonly AdvertisedEnvironment[] | undefined; prepares?: boolean | undefined; runner?: string | undefined } }[]): EnvironmentView | null {
  const name = stepEnvironment(run);
  if (name === undefined) return null;
  const on = wrappers.flatMap(({ agent, advert }) => {
    const e = environmentProblem(advert, run) ? null : claimEnvironment(pinned, run, advert);
    return e ? [{ agent, running: e.running, state: environmentState(e) }] : [];
  });
  return { name, hash: pinned.environments.get(name)?.hash ?? null, on };
}

/** The `prepare.sh` of the environment a step names, in the revision these files are; undefined: none. */
export function prepareScript(files: Files, run: Run | null | undefined): string | undefined {
  const name = stepEnvironment(run);
  return name === undefined ? undefined : files[`environments/${name}/prepare.sh`];
}

/** The files under `environments/` by folder, whole paths kept; `""` holds those in no folder. */
function folders(files: Files): Map<string, Files> {
  const out = new Map<string, Files>();
  for (const path of Object.keys(files).sort()) {
    if (!path.startsWith("environments/")) continue;
    const name = /^environments\/([^/]*)\//.exec(path)?.[1] ?? "";
    let own = out.get(name);
    if (!own) out.set(name, own = {});
    own[path] = files[path]!;
  }
  return out;
}

/**
 * Every valid environment, by name. `fresh`: new configuration being accepted, against `prior`, the files it would
 * replace: a folder's mistakes are refused unless `prior` has the folder as it is. A stored revision still compiles,
 * without the environment: servers from before environments took any file here.
 */
export function compileEnvironments(files: Files, invalid: { path: string; message: string }[], fresh: { prior: Files } | null, borrowed?: Borrowed): Map<string, Environment> {
  const out = new Map<string, Environment>();
  const before = folders(fresh?.prior ?? {});
  for (const [name, own] of folders(files)) {
    const problems: { path: string; message: string }[] = [];
    const at = `environments/${name}/`;
    const bad = (file: string, message: string) => problems.push({ path: at + file, message });
    if (!ENVIRONMENT_NAME.test(name)) {
      for (const path of Object.keys(own)) problems.push({ path, message: "an environment is a folder, environments/<name>/, the name in at most 40 lower-case letters, digits and dashes" });
    } else {
      for (const path of Object.keys(own)) if (!FILES.includes(path.slice(at.length))) problems.push({ path, message: `an environment holds only ${FILES.join(", ")}` });
      const yaml = own[`${at}environment.yaml`], build = own[`${at}build.sh`], boot = own[`${at}boot.sh`];
      if (!build?.trim()) bad("build.sh", "an environment needs a build.sh, which must not be empty");
      if (yaml === undefined) bad("environment.yaml", "an environment needs an environment.yaml with its description");
      else {
        try {
          const f = decode(EnvironmentFile, parseYaml(yaml, borrowed) ?? {});
          const oneLine = (s: string) => !!s.trim() && !s.trim().includes("\n");
          if (!oneLine(f.description)) bad("environment.yaml", "description is one line");
          if (!(f.provides ?? []).every(oneLine)) bad("environment.yaml", "provides is a list of labels, each one line");
          out.set(name, {
            name, description: f.description.trim(), provides: (f.provides ?? []).map((p) => p.trim()),
            hash: contentHash({ "environment.yaml": yaml, "build.sh": build ?? "", ...(boot === undefined ? {} : { "boot.sh": boot }) }),
          });
        } catch (e) {
          bad("environment.yaml", e instanceof Error ? e.message.replace(/^SchemaError\(|\)$/g, "") : String(e));
        }
      }
    }
    if (!problems.length) continue;
    out.delete(name);
    if (fresh && canonical(own) !== canonical(before.get(name) ?? {})) for (const p of problems) invalid.push(p);
  }
  return out;
}
