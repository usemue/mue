# Security

## Report a vulnerability

**Report it privately, through GitHub: [open a report](https://github.com/usemue/mue/security/advisories/new).** Only
the maintainers see it. Never use a public issue or discussion for it.

Say what an attacker can do, what they need first (a member account, a claim token, the network), the version or commit,
and the steps to reproduce. Test only against a Mue of your own. Check that it is real before you send it: we close
reports that nobody reproduced. Do not send a patch: we write the fix ourselves.

We aim to answer within a week, to tell you what we make of it, and to agree with you on when to publish. We credit you
in the advisory unless you would rather not. There is no bounty.

## Supported versions

| Version | Security fixes |
| --- | --- |
| The latest release | Yes |
| Anything older | No: upgrade |

Fixes come as a new release, listed in the [changelog](CHANGELOG.md) and in a GitHub security advisory.

## What Mue trusts

It helps to know what is meant to hold, and what is not.

**Meant to hold.** A way around one of these is a vulnerability:

- A member sees and does only what their role and the configuration's grants allow, in the web app, the CLI and the API.
- A claim token acts only for its own claim, and stops working when the claim ends.
- Secret values are encrypted in the database, and only those the configuration lets use or reveal them can.
- Text from outside (email, webhooks, Slack, telemetry, previews) cannot run script in Mue's pages or act as a member.
- Without `MUE_HOST`, the server listens on its own machine only.

**Trusted by design.** These are not vulnerabilities by themselves:

- **The server's Unix user** can read everything, the key that opens the secrets (`installation.key`) included. An agent
  that runs as that user can too, so [run agents as another user](apps/mue/docs/self-hosting.md#keep-it-safe).
- **The owner and installation administrators** can run commands on the machines with a wrapper, through configuration.
- **The server** can run code on every machine with a wrapper: `mue upgrade` installs the program it serves, checked
  against a SHA-256 from the same server. Reach it over HTTPS only.
- **An agent** can do what its access level, its machine's user and its grants allow, and text it reads can mislead it.
