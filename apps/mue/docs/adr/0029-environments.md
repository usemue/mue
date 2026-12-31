# 0029 · Environments: what a step's machine has installed

Status: accepted. Built so far: the definitions, who may change and read them, their export, steps that name one, `prepare.sh`, and worker
images with `boot.sh`. "Not built yet" lists the rest.

## Context

A step cannot say what it needs installed. The only way today is to grant its work to the agent whose machine happens to
have it, so a toolchain becomes an identity: adding `ffmpeg` means a new member, with its token, grants and manager,
though no right changes. Agents cannot see how their machine was made either, and what each run sets up for itself is
prose in a channel's policy.

## Decision

**Three separate axes.** An environment is a fact about the machine, never about who acts.

| Axis | The question | In Mue |
|---|---|---|
| Authority | Who acts, with which rights and secrets? | The agent member (ADR 0002), a worker class included (ADR 0014), and the role cap (ADR 0013) |
| Supply | How many machines, and how full? | Wrappers, and a worker class's `fleet.max` (ADR 0014) |
| Environment | What is installed, and how did it start? | `environments/<name>/` |

**An environment selects; it never grants** a right, a role or a secret. One environment for each worker class was the
alternative, and needs no code. But then the same tools with other rights, or other tools with the same rights, each need
another identity.

**A definition is a folder in the configuration:** `environment.yaml` (`description`, and `provides`, labels that are only
shown), `build.sh`, and optionally `boot.sh` and `prepare.sh`. Unknown keys and files are refused. A name has at most 40
characters, because an image's tag holds it beside the hash and a commit, and a registry takes 128 for the whole tag.

**Three tiers**, by how often they run:

| Script | When | As | May see |
|---|---|---|---|
| `build.sh` | The image is built | root | The network. No secret of Mue's |
| `boot.sh` | The machine starts, after it enrolled | the agent's user | What an agent there sees |
| `prepare.sh` | Before each claim, in its own worktree | the agent's user | The claim's secrets, not its token |

**Trust rules**

- **Only installation admins change one** (`mayApply`): the scripts run on machines that serve many channels, so a
  channel's admin does not decide them. Anyone else proposes a draft, an agent included, which an admin reads and merges.
- **Every member and every claim reads them**, as they read `policies/`, so an agent can look up how its machine was made.
  They hold no secret.
- **What starts the machine is Mue's own**, never configuration: it handles the class token. No script from the
  configuration ever sees that token, or a claim's.
- **No secret of Mue's goes into an image layer or a log.**

**The hash** is sha256 over `environment.yaml`, `build.sh` and `boot.sh` as written: what an image is made from. `prepare.sh`
is left out, since it changes nothing in the image. So is the name. An image's tag adds the name and the runner's commit, so
the server need not know the base image. **Matching is by name.** The hash is recorded and shown, and never refuses
work: threads pinned to an old revision would otherwise be stranded once its machines are gone.

**One source for a build:** `mue environment export <name> --dir <dir>` writes the files of one revision and prints their
hash, computed by the function the server compiles with. It writes only into an empty folder: a `boot.sh` left by an earlier
export would end up in the image.

**A mistake is refused in new configuration, not in a stored revision.** Until now Mue took any file under `environments/`
unread, and an older server put back still does. If a stored revision with a mistake did not compile, the newer
server could not read its own configuration after the next upgrade. So such an environment is left out of the compiled revision, and is refused once a draft touches
it. It does not hold up drafts about something else.

**A step names one** in `process.run.environment`, beside `workspace`. The key is the one cloud runners have (ADR 0028). Which it
means follows from the channel's adapter:

- *A wrapper's*: an environment defined here. New configuration that names an undefined one, or takes away one that a channel
  names, is refused. A stored revision still compiles.
- *A cloud runner's*: the vendor's, by its name in `ops/runners.yaml`, as before. It needs no definition here.

**A wrapper says what it has** in its `host.hello`: the names in its `host.yaml` (host mode: a person says this machine will do, and
nothing is built or checked), and what `/etc/mue/environment.json` in an image says, with the hash it was built from. The server
offers a step that names an environment only to a wrapper that has that name, for work and for a lead's wake alike. A thread held for the last
wrapper that ran it is let go when that wrapper no longer has the environment. The advert is the wrapper's own word, as its
workspaces are: a false one leads to a failed run, and to no right.

**The environment is the step's, not the run's.** An override or a reroute changes the adapter, provider, model and effort, and
leaves it. On a cloud runner such a step needs a runner that has the name too, or it does not go there. A cloud runner's own name does
not follow a thread to another adapter, as before.

**A claim records** the name, the hash its pinned revision defines, and the hash its machine was built from: none in host mode. The
agent's prompt says them, with where to read the scripts, and so do `mue why` and the thread page. A claim on a cloud runner
records none, since Mue did not define what is there.

**The wrapper runs `prepare.sh`** for each claim, a continued conversation's too, after it activated the claim and before the agent.
The offer carries the script of the thread's pinned revision.

- *Only in the claim's own worktree.* New configuration that names such an environment without `worktree: true` is refused. A stored
  revision compiles, and its threads are offered to no wrapper.
- *Never skipped in silence.* A wrapper says that it runs these scripts (`prepares` in its `host.hello`), and one that does not is
  offered no such step. A lead has no worktree, so it does not wake there. One predicate (`environmentProblem`) judges all but the lead.
- *Without the claim's token,* which is written once the script is over. This keeps the token out of a script's reach by
  accident. It is no wall: the script runs as the agent's user, and only an installation admin can write one.
- *A failure, or 15 minutes, is `run_failed`,* with the end of the log on the thread. Its process group ends with it, also after a success.
- *Cut short because its wrapper stopped or restarted, it is no failed run.* The wrapper reports `host_terminating` with `preparing: true`, the claim
  ends `prepare_interrupted`, and the thread goes back to the queue. The third in a row waits for a person instead (`UNFINISHED_HOLD`, as in
  ADR 0010): the script may be what takes its wrapper down, by using up the memory for one. The count starts again when a person
  puts the thread back, and at a run that got further or failed. Such an end neither counts as a failed run nor breaks the count of them, on an
  ephemeral wrapper too, so a script that does both in turn is held as well. A server from before this ignores `preparing` and sets no limit.
- *Beside other work:* the wrapper goes on polling and beating while it runs, and counts the claim against its capacity.

**On a cloud runner the agent runs it.** No wrapper is there, so the message that starts each claim asks the agent to fetch the script with
`mue`, run it, and stop if it fails. That is not enforced, and the agent there already holds the claim's token. Refusing such steps
was the alternative. It was turned down because then no step with a `prepare.sh` could move to the cloud.

**The worker image is public, in `runner/`,** so that whoever runs Mue can build one with Docker alone. The `Dockerfile` is the runner:
what every agent needs, and the `mue` of one commit. A step's own tools belong in `build.sh`, so the runner has no Postgres.
`build-push.sh <commit> <repository>|--local --environment <name>` puts an environment on top.

- *Two sources, both fixed:* the commit, by `git archive`, so no checkout's state goes in, and one revision of the environment, by its export.
- *The image says what it is:* its files in `/etc/mue/environment/`, and `/etc/mue/environment.json`, written after `build.sh` ran. `prepare.sh`
  is left out: a claim gets it from its own revision, and the hash does not cover it, so the image's could be an old one.
- *The tag* is `env-<name>-<hash>-<commit>`, with 12 characters of the hash. All 64 would leave a name 18 characters. A tag that a registry
  already has is not built again, and the digest is printed either way.
- *Any OCI registry, or none.* Only an ECR address reaches AWS.
- *A secret for `build.sh`* is a BuildKit `--secret` mount, never a build argument, which the image's history would keep.

**One container, one start.** The entrypoint leaves a mark outside the agents' home before anything runs as their user, and refuses to start
where it finds one. A second start would bring the class token to a home that agents could write to, and a shell profile or a `.curlrc`
left there could read it. A container started with `--user` can leave no mark, but there agents can read the token from the first start.

**The entrypoint runs `boot.sh`** as the agent's user, after the enrolment and before the wrapper.

- *The class token is gone by then,* from every process that user can read. That holds only where the container started as root, so with a
  `boot.sh` any other start is refused, before it enrols.
- *If it fails, takes over 15 minutes, or is cut short by a SIGTERM,* the entrypoint says `host.bye terminate` before it exits. The wrapper is
  enrolled but does not run yet, so nothing else would free its place in `fleet.max` before `offline_after`.
- *Its output stays in the container* (`~/.mue/boot.log`). It sees the providers' keys, and the container's log goes to other places.

**Virtual machines and snapshots.** A definition holds for a VM as for a container: `build.sh` makes an image or a snapshot. Whatever starts
the machines keeps two rules:

1. **`boot.sh` must be safe to run again.** It runs after every fork and every cold start, on a disk where it may have run before. A resume
   with the memory intact does not run it: its services still run. This allows no second enrolment there: a disk that agents have used is
   never given the class token again.
2. **A snapshot is taken after `build.sh`, and before T3 Code starts or the wrapper enrols.** The wrapper's session and T3's state are files
   in the agent's home. In a snapshot, every fork would act as the same wrapper, and hold its credentials.

**Who signs in to the providers.** A shared worker class uses API keys, given to its containers when they start. A personal subscription stays on
a permanent machine with one owner. A login file copied to several machines breaks when one renews it, and makes one person's account
everyone's.

## Not built yet

- A launcher that starts machines and stops them. What it needs is there: a wrapper for one claim, and the demand by environment (ADR 0014).
- Building an image when its definition changes.

## Consequences

- A channel that names no environment runs as before. The migration adds three nullable columns to `claims`.
- **Before the upgrade,** look for files already under `environments/`: only admins could read them, and now everyone can, in
  old revisions too.
- **Deploy order:** the server first, then the CLI. A new CLI on an older server finds no environment, unless its user is an
  admin. Wrappers come before the first channel that names an environment: an older one says it has none, so it is never offered such a step.
- **`prepare.sh` has the same order**: the server, the wrappers, then the first environment with one. It needs no migration. A server from
  before it takes the same configuration and skips the script, so pause those channels before going back.
- **Going back** to a server from before steps named one: it refuses `environment` on a wrapper's run, also in a revision a thread is
  pinned to. `mue-server admin drop-step-environments`, from the newer server, takes it out of every stored revision, and keeps a cloud run's
  own where both came from one base. What it said is lost, so those steps go to any wrapper that offers the run.
- **Going back further needs nothing for the definitions.** An older server keeps the files, in the live configuration and in stored revisions, and
  its drafts, exports and imports carry them. It does not check them, only admins can change them there as here, and only
  admins can read them.
