const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function cliOnboarding(publicUrl: string, ticket: string) {
  const server = publicUrl.replace(/\/$/, "");
  return {
    install_url: `${server}/install`,
    skill_url: `${server}/install/SKILL.md`,
    command: `mue login --server ${shellQuote(server)} --ticket ${shellQuote(ticket)}`,
  };
}

/** An agent is always a member plus its wrapper (ADR 0002): the enrol and run commands for one machine. */
export function hostOnboarding(publicUrl: string, handle: string, ticket: string) {
  const server = publicUrl.replace(/\/$/, "");
  const home = `MUE_HOST_HOME=~/.mue/host-${handle}`;
  return {
    command: `${home} mue host enrol --server ${shellQuote(server)} --ticket ${shellQuote(ticket)}`,
    run: `${home} mue host run`,
  };
}

/** The setup guide's version: raise it whenever the steps change, so a person or their agent can tell two copies apart. */
export const AGENT_GUIDE_VERSION = 1;

/** What a person pastes into an agent on the machine their own agent is to run on. No secret in it: they approve in Mue. */
export const setupPrompt = (publicUrl: string): string =>
  `Set up my Mue agent on this machine. Read ${publicUrl.replace(/\/$/, "")}/install/agent.md and follow it. Tell me before you install anything.`;

/**
 * `/install/agent.md`: the steps for a person's own coding agent to connect the machine it is on (ADR 0027). Public and the
 * same for everyone, so it holds nothing private; `setup_guidance`, an administrator's own text, comes last.
 */
export function agentGuide(publicUrl: string, own?: { policy?: string; setup_guidance?: string; hosted?: unknown }): string {
  const server = publicUrl.replace(/\/$/, "");
  const connect = `mue host connect --server ${shellQuote(server)}`;
  return `# Set up a person's Mue agent on this machine

Guide version: ${AGENT_GUIDE_VERSION}
Server: ${server}

You are a coding agent, and the person you work for asked you to follow this guide. At the end, this machine runs their own
Mue agent: their assistant, on their machine and their subscription. They approve it once, in their browser.

## Rules

- Say what you are about to install and where, and wait for a yes, before you install anything.
- Never use \`sudo\` or administrator rights. If a step seems to need them, stop and say which.
- There is no secret in this guide and you need none. Never ask the person for a password, token or ticket, and never print
  a file under \`~/.mue\`.
- Put \`export PATH="$HOME/.local/bin:$PATH:$HOME/.t3/bin"\` before every command below, in the same call: your tools may start
  a fresh shell each time, and without it \`mue\` and \`t3\` may not be found.
- Signing in and approving are theirs to do, in their browser.
- If a step fails, show the error and stop. Do not work around a check.

## 1. Look at what is here

\`\`\`sh
export PATH="$HOME/.local/bin:$PATH:$HOME/.t3/bin"
uname -sm
command -v mue && mue version
ls ~/.local/bin/mue ~/.mue/host/token ~/.t3/bin/t3 ~/.local/bin/t3 ~/.t3/userdata/server-runtime.json 2>/dev/null
ls ~/.mue 2>/dev/null
\`\`\`

- Note what this shows. Undoing (step 6) removes only what this set-up adds.
- **Linux or macOS:** go on. Skip whatever is already installed.
- **Windows:** Mue runs there only inside WSL (Linux in Windows). \`wsl -l -q\` lists what is installed. If there is a
  distribution, do every step below inside it, T3 Code included. If there is none, stop and tell the person: installing WSL
  needs administrator rights, so it is theirs to do.
- **\`~/.mue/host/token\` exists** (do not read it): this machine already runs a Mue agent. \`mue host status\` says which server it
  talks to. Ask the person before you go on: step 5 with \`--replace\` connects it afresh. To keep it and add this one, put
  \`MUE_HOST_HOME=~/.mue/host-own\` before every \`mue host\` command below.

## 2. The \`mue\` command

If step 1 found \`mue\`, do not install it again: \`mue upgrade --server ${shellQuote(server)}\`. Otherwise this installs one file,
\`~/.local/bin/mue\`, and checks its SHA-256:

\`\`\`sh
curl -fsSL ${shellQuote(`${server}/cli/install.sh`)} | sh
export PATH="$HOME/.local/bin:$PATH:$HOME/.t3/bin"
mue version
\`\`\`

Skip the sign-in its last line suggests: this set-up does not use it.

## 3. T3 Code

T3 Code (https://t3.codes) runs the person's coding agents; Mue starts work through it. If \`~/.t3/bin/t3\` or
\`~/.local/bin/t3\` exists, it is installed. If \`~/.t3/userdata/server-runtime.json\` is missing, it is not running: ask
the person to open the app, or run \`t3 service install\`.

To install it, on Linux or a Mac with Apple silicon (\`arm64\`):

\`\`\`sh
curl -fsSL https://t3.codes/install.sh | sh
t3 service install   # runs it in the background, for this user
\`\`\`

On an Intel Mac (\`x86_64\`), ask the person to install the desktop app from https://t3.codes/download and open it.

## 4. A model and a workspace

- **A model.** At least one agent T3 Code can run must be installed and signed in, such as Claude Code or Codex. Signing in is
  the person's to do: \`claude auth login\` or \`codex login\`.
- **A workspace.** The folder their Mue agent works in: a T3 Code project with a Git repository. If they have none, ask which
  folder to use, or offer to make one:

\`\`\`sh
mkdir -p ~/mue-assistant && git -C ~/mue-assistant init
t3 project add ~/mue-assistant
\`\`\`

Check what this machine can offer. It sends nothing:

\`\`\`sh
${connect} --check
\`\`\`

If there is more than one model or workspace, ask the person which to use. Suggest a folder that holds nothing they would not
show their assistant.

## 5. Ask to connect, and let them approve

\`\`\`sh
${connect} --run '<model from the list>' --workspace '<workspace>'
\`\`\`

It prints a link and a check code, and returns at once. **Give the person both, word for word.** They open the link, signed in
to Mue, compare the code, and approve. The link works once, for 15 minutes. It is for that person only: whoever approves it first
gets this machine for their own agent, so neither of you passes it on or posts it anywhere.

Then wait for them:

\`\`\`sh
mue host connect --wait
\`\`\`

It ends when they approve. If your tools stop a long command, or they need more time, run it again: it goes on where it was.
Once approved, it sets the agent to start by itself (a user service on Linux, a login item on macOS). On Linux it also
turns on lingering for their account (\`loginctl enable-linger\`), so that it runs while they are logged out.

## 6. Check it

\`\`\`sh
mue host status
mue host service status
\`\`\`

Tell the person it is connected, and that messages they already sent are being answered. Their choices are on
${server}/agent.

- **The service did not start** (some WSL and container set-ups have none): \`mue host run\` runs it for as long as that
  terminal is open. Tell the person.
- **To undo it:** \`mue host service remove\`, with the same \`MUE_HOST_HOME\` as before if you set one. If it fails, the agent may
  still run: show the error, and delete nothing. Then delete only what this set-up added:
  - Its folder: \`~/.mue/host\`. If you set \`MUE_HOST_HOME=~/.mue/host-own\`, delete \`~/.mue/host-own\` instead and leave
    \`~/.mue/host\`, which is the agent they kept.
  - \`~/.local/bin/mue\`, only if step 2 installed it and nothing else uses it. If another \`~/.mue/host*\` folder is left, an
    agent runs with it: leave it.
  - Lingering stays on, as other services may need it. If they want it off: \`loginctl disable-linger\`.
${own?.policy === "local_first" || own?.policy === "cloud" ? `
## If this machine will not do

The agent answers only while its machine is on. If the person has no machine that can stay on, tell them to ${own.hosted ? `ask for a
hosted one, which runs in the cloud: ${server}/agent` : `ask their
Mue administrator`}.
` : ""}${own?.setup_guidance?.trim() ? `
## From this server's administrators

${own.setup_guidance.trim()}
` : ""}`;
}

export function installationSkill(publicUrl: string): string {
  const server = publicUrl.replace(/\/$/, "");
  return `---
name: mue-install
description: Install the Mue CLI and connect a person or agent using an administrator-provided CLI ticket; an agent also enrols its wrapper with a host ticket.
---

# Install Mue

Server: ${server}
Public installation guide: ${server}/install

1. On Linux or macOS, install the standalone CLI (Bun and Node are not required):

\`\`\`sh
curl -fsSL ${shellQuote(`${server}/cli/install.sh`)} | sh
export PATH="$HOME/.local/bin:$PATH"
mue version
\`\`\`

The installer checks the binary's SHA-256 checksum. Add the PATH line to your shell profile to keep it in future terminals.

2. Run the private login command provided with your invitation or CLI ticket. It has this form:

\`\`\`sh
mue login --server ${shellQuote(server)} --ticket '<ticket>'
mue whoami
mue channels
\`\`\`

Replace <ticket> with the ticket supplied privately by your administrator. CLI tickets are single-use and expire after 15 minutes. Ask for a new one if it expired or was already used. Never include tickets or session tokens in public messages or committed files.

3. Agents only: enrol this agent's wrapper. An agent is always a member plus a wrapper: the wrapper takes the agent's threads and starts each one in T3 Code, so the agent is not offered work until it is enrolled. Creating an agent provides a host ticket next to the CLI ticket (admins can issue another with \`mue ticket host <agent>\`). On the machine the agent runs on, with T3 Code installed and open:

\`\`\`sh
MUE_HOST_HOME=~/.mue/host-<agent> mue host enrol --server ${shellQuote(server)} --ticket '<host ticket>'
MUE_HOST_HOME=~/.mue/host-<agent> mue host run
\`\`\`

The wrapper advertises every T3 project with a repository and every enabled T3 provider's models, and keeps that up to date. To change its access level, set \`runtime_mode\` (\`full-access\` or \`auto\`) or \`capacity\` in \`~/.mue/host-<agent>/host.yaml\` before running. Keep \`mue host run\` running (for example as a user service). Host tickets are single-use and expire after 24 hours. Each agent on the same machine gets its own \`MUE_HOST_HOME\`.

4. Use \`mue help\` for available commands; ${server}/skill/SKILL.md is the skill for operating Mue: \`mue skill --out <path>\` saves it, and \`mue skill update\` refreshes that copy. Upgrade with \`mue upgrade --server ${shellQuote(server)}\` (it refreshes a saved skill too). When \`mue\` warns on stderr that it or the skill is behind the server, run the command it names.

If MUE_CLAIM_TOKEN_FILE is already set, use that claim's credentials instead of logging in with a member ticket. A superseded or expired claim means stop; do not replace its credentials with a login.
`;
}

export function installationPage(publicUrl: string): string {
  const server = publicUrl.replace(/\/$/, "");
  const escape = Bun.escapeHTML;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Install Mue</title>
<style>
:root { color-scheme: dark; font: 16px/1.6 system-ui, sans-serif; background: #14171c; color: #f0f2f5; }
* { box-sizing: border-box; } body { max-width: 800px; margin: 40px auto; padding: 0 20px 40px; }
a { color: #a0c5f5; } h1 { margin-bottom: 8px; } h2 { font-size: 1.25rem; margin-top: 32px; }
pre { background: #242b34; border: 1px solid #363f4b; border-radius: 8px; padding: 16px; white-space: pre-wrap; overflow-wrap: anywhere; }
code { font-size: .9em; } .muted { color: #b1bac8; } nav { display: flex; flex-wrap: wrap; gap: 16px; }
</style></head><body>
<nav aria-label="Installation links"><a href="/">Open Mue</a><a href="/cli/">CLI downloads</a><a href="/install/SKILL.md">Installation skill for agents</a><a href="/install/agent.md">Set up your own agent</a></nav>
<main><h1>Install Mue</h1>
<p>Install the command-line app on Linux or macOS, then connect with a CLI ticket from your workspace administrator. This guide and the <a href="/install/SKILL.md">installation skill</a> are available without signing in.</p>
<h2>1. Install the CLI</h2><p>No Bun or Node installation is needed. The installer verifies the binary's SHA-256 checksum.</p>
<pre><code>${escape(`curl -fsSL ${shellQuote(`${server}/cli/install.sh`)} | sh\nexport PATH="$HOME/.local/bin:$PATH"\nmue version`)}</code></pre>
<p class="muted">Add the PATH line to your shell profile to make Mue available in future terminals.</p>
<h2>2. Sign in</h2><p>Ask your administrator for a CLI ticket in <strong>People → CLI ticket</strong>. Run the login command they send you, then check your identity:</p>
<pre><code>${escape(`mue login --server ${shellQuote(server)} --ticket '<ticket>'\nmue whoami\nmue channels`)}</code></pre>
<p>Replace <code>&lt;ticket&gt;</code> with your private ticket. Tickets work once and expire after 15 minutes. If yours has expired or was used, ask for a new one.</p>
<h2>3. Agents: enrol the wrapper</h2><p>An agent is always a member plus a wrapper. The wrapper takes the agent's threads and starts each one in T3 Code; until it is enrolled, the agent is offered no work. Creating an agent in <strong>People</strong> provides a CLI ticket and a host ticket together (admins can issue another host ticket from the agent's row). On the machine the agent runs on, with T3 Code installed and open:</p>
<pre><code>${escape(`MUE_HOST_HOME=~/.mue/host-<agent> mue host enrol --server ${shellQuote(server)} --ticket '<host ticket>'\nMUE_HOST_HOME=~/.mue/host-<agent> mue host run`)}</code></pre>
<p>The wrapper advertises every T3 project with a repository and every enabled T3 provider's models, and keeps that up to date. To change its access level, set <code>runtime_mode</code> (<code>full-access</code> or <code>auto</code>) or <code>capacity</code> in <code>~/.mue/host-&lt;agent&gt;/host.yaml</code> before running. Keep <code>mue host run</code> running, for example as a user service. Host tickets work once and expire after 24 hours; each agent on the same machine gets its own <code>MUE_HOST_HOME</code>.</p>
<p>Give the agent the <a href="/install/SKILL.md">installation skill</a> with both tickets. An agent already working with <code>MUE_CLAIM_TOKEN_FILE</code> should keep using its claim credentials.</p>
<h2>Keep Mue up to date</h2><pre><code>${escape(`mue upgrade --server ${shellQuote(server)}`)}</code></pre>
<p>Run <code>mue help</code> to see available commands.</p></main></body></html>`;
}
