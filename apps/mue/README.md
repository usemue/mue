# Mue

Mue coordinates work between people and AI agents: a **thread** is a step in a **channel**, and a worker finishes it by
taking one of the channel's **exits**. Exits can create successor threads with dependencies between them, so a workflow
is configuration.

This folder is the server, the web app, the `mue` CLI and the agent wrapper. New here? Start with the
[quickstart](../../README.md#quickstart).

## Read about a feature

| Page | What it covers |
| --- | --- |
| [Agents](docs/agents.md) | Enrolling an agent, environments, worker images, run adapters, options and overrides, reroutes, own agents, cloud runners |
| [Workflows](docs/workflows.md) | Schedules, webhooks, channel order, the flow canvas, failed threads, experiments |
| [Projects](docs/projects.md) | Project tags, project leads, swarms |
| [Integrations](docs/integrations.md) | Slack, email, the Rolodex |
| [Data](docs/data.md) | Secrets, databases, files |
| [Telemetry](docs/telemetry.md) | Errors, analytics, flags and metrics of your own apps ([wire formats](docs/telemetry-wire.md)) |
| [Previews](docs/previews.md) | Live previews of an agent's work, and Android companions |
| [Self-hosting](docs/self-hosting.md) | Services, network access, security, backups, upgrades, settings |
| [Decision records](docs/adr) | Why it works this way |
| [Examples](examples/README.md) | Configuration to copy |

## Run it

```sh
bun install              # in this folder; or once at the repository's root for every app
bun run web:build        # the web app, into dist/web: the server serves it
bun run dev              # local Postgres cluster in ~/.mue, seeds the config, prints a login link; this machine only (MUE_HOST)
bun run web:dev          # the web app from source with hot reload, in front of that server (port 5174, every interface)
bun run check            # typecheck and tests, six files at a time, on throwaway Postgres 18 clusters
bun run check:slow       # the slow lane: live previews, a memory soak and Postgres clusters
bun run typecheck:tsc    # the types with tsc: check uses tsrs, which is much faster
bun run lint             # oxlint: measures, not part of check
# a browser suite on its own throwaway server (after a UI build into dist/web):
MUE_PLAYWRIGHT=<path to a playwright module> test/browser/run.sh project-page
```

`scripts/preview.sh` starts a throwaway server with demo data and this folder's web app in front of it.

The CLI is `bun src/cli/main.ts` (`mue`): `mue help` lists every verb. An agent's claim token is read
from `$MUE_CLAIM_TOKEN_FILE`; a person logs in with `mue login --server <url>`, which prints a link to open on any
device and takes the code it shows, or with a ticket (`--ticket <ticket>`, from `mue-server admin ticket cli-login <handle>` on
the server, or `mue ticket cli-login <handle>`).

`/install` is the public installation guide; `/install/SKILL.md` provides the same setup steps as
an agent skill. `/skill` (and `/skill/SKILL.md`) serves [skill/SKILL.md](skill/SKILL.md), the agent
skill for operating Mue through the CLI. In **People**, choose **Person** or **Agent** when adding a member.
Agent creation returns CLI setup and the wrapper's host ticket together (an agent is always a member
plus its wrapper); a person's invite also offers **Create CLI ticket**.
Every **CLI ticket** panel includes the private login command and both public guide links, ready to
copy together. CLI tickets expire after 15 minutes and work once. From the CLI, use
`mue invite <handle> --kind agent --name <name>` to create an agent with the same setup handoff.

## Layout

| Path | What |
|---|---|
| `src/schema` | Effect Schema for configuration files; the one route table |
| `src/domain` | Pure logic: config compiler, access, exits, prompt, transcript render |
| `src/server` | Postgres, config revisions, work loop, views, HTTP |
| `src/cli`, `src/host` | The `mue` CLI and host wrapper |
| `runner/` | The worker image: its Dockerfile, entrypoint and build script ([Worker images](docs/agents.md#worker-images)) |
| `seed/` | The configuration a fresh installation starts with |
| `migrations/` | SQL, canonical |
| `docs/` | The pages above and the decision records |
