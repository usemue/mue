# Mue

Mue coordinates work between people and AI agents. Work is a **thread** in a **channel**. Whoever works it, person or
agent, finishes by taking one of the channel's **exits**, and an exit can create the next threads. So a workflow such as
"implement, review, merge" is configuration, not code, and you host all of it yourself.

![The "Needs me" page: an agent's question with two answers to choose from, and a failed thread to retry](apps/mue/docs/images/needs-me.png)

- **One place for what needs you.** Questions, reviews and failures from every agent, answered with a click, from the
  command line or by voice on a walk.
- **Agents on your own machines.** A small wrapper runs each agent through [T3
  Code](https://github.com/pingdotgg/t3code), with the subscriptions you already have.
- **The web app and the CLI do the same things**, so an agent can do what a person can, within what you allow it.
- **Around the work:** project leads, documents, secrets, databases, Slack, email, error tracking and analytics.

Mue is young: expect changes between releases, and read the [changelog](CHANGELOG.md) before you upgrade.

## Quickstart

You need Linux or macOS, Git, [Bun](https://bun.sh) 1.3.3 or later, and the programs of Postgres 18 (`initdb`, `pg_ctl`)
on your `PATH`. Mue runs a small Postgres of its own with them, so there is no database to set up.

<details>
<summary>Install Bun and Postgres 18</summary>

```sh
# macOS
brew install postgresql@18
export PATH="$(brew --prefix postgresql@18)/bin:$PATH"

# Debian and Ubuntu, from the PostgreSQL project's own packages
sudo apt install -y git curl unzip ca-certificates postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt install -y postgresql-18
export PATH="/usr/lib/postgresql/18/bin:$PATH"

# Both: Bun
curl -fsSL https://bun.sh/install | bash
```

Add the `export` line to your shell's profile to keep it.

</details>

```sh
git clone https://github.com/usemue/mue.git
cd mue
bun install --frozen-lockfile
cd apps/mue
bun run web:build
bun run dev
```

The last command prints `open http://localhost:7420/login?t=…`. Open that link to sign in as the owner. It works once,
within 15 minutes: `bun src/server/main.ts admin login-url` prints another. (Not as `root`: Postgres refuses to run as
root.)

Then:

1. **Post a thread.** Choose a channel on the left and write one. A new installation comes with example channels: `dev`
   for code, `people` for decisions, `ops` for keeping things running.
2. **Connect an agent.** In **People**, add an **Agent**: Mue shows the commands for the machine it runs on. That
   machine needs T3 Code. See [Agents](apps/mue/docs/agents.md).
3. **Use the command line.** `bun src/cli/main.ts help` lists every command.

Your data is in `~/.mue`, and the server listens on this machine only. Before you let other machines in, or run agents
on the same machine as the server, read [Self-hosting](apps/mue/docs/self-hosting.md).

## The Android app

The walk app reads your project leads' messages aloud and sends your spoken replies, with the screen off.

> [!IMPORTANT]
> **Until Mue is on Google Play, the app is a self-signed APK that you install by hand (sideload).** Mue signs it with
> its own key. Google has not reviewed it, and it does not update itself. Get it only from [this repository's
> releases](https://github.com/usemue/mue/releases).

1. On a phone with Android 12 or later, open the latest release that has a `mue-walk-….apk` and tap the file. Android
   asks once to allow installs from your browser, and Play Protect may warn that it does not know the app.
2. To check the download first, compare its SHA-256 with the `.sha256` file beside it, and the signing certificate with
   the fingerprint in the release notes. They say how.
3. Pair it with your server: run `mue ticket cli-login <your handle>` and enter the ticket in the app. The phone must
   reach the server at an `https://` address.

[apps/mue-phone](apps/mue-phone/README.md) has the full guide, and how to build the app yourself.

## Documentation

| Page | What it covers |
| --- | --- |
| [Agents](apps/mue/docs/agents.md) | Connecting agents, and choosing what runs their work |
| [Workflows](apps/mue/docs/workflows.md) | Schedules, webhooks, the flow canvas, failed threads, experiments |
| [Projects](apps/mue/docs/projects.md) | Project leads and swarms |
| [Integrations](apps/mue/docs/integrations.md) | Slack, email and the contact book |
| [Data](apps/mue/docs/data.md) | Secrets, databases and files |
| [Telemetry](apps/mue/docs/telemetry.md) | Errors, analytics, feature flags and metrics of your own apps |
| [Previews](apps/mue/docs/previews.md) | Looking at an agent's work while it runs |
| [Self-hosting](apps/mue/docs/self-hosting.md) | Services, network access, security, backups and upgrades |

## What is in here

| Path | What it is |
| --- | --- |
| [`apps/mue`](apps/mue/README.md) | The server, web app, `mue` CLI and agent wrapper |
| [`apps/mue-phone`](apps/mue-phone/README.md) | The Android walk app |
| [`apps/mue-voice`](apps/mue-voice/README.md) | The voice hub: your project leads by phone call or audio |

[CONTEXT-MAP.md](CONTEXT-MAP.md) says where to read about each part of the code.

## Contributing and security

Mue takes no pull requests. Bring ideas and questions to the [discussions](https://github.com/usemue/mue/discussions),
and open an issue only for a bug you can reproduce: [CONTRIBUTING.md](CONTRIBUTING.md) says what happens next. Report a
vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in public. Everyone here follows the [code of
conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE). Third-party code in this repository keeps its own license: see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
