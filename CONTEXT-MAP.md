# Context map

Where to read about each part of this repository. Start with the row for what you change.

| Part | Read | For |
| --- | --- | --- |
| [`apps/mue`](apps/mue) | [README.md](apps/mue/README.md) | The server, web UI, `mue` CLI and agent wrapper: how to run it, and a page for each feature. Its [Layout](apps/mue/README.md#layout) section maps the source |
| | [docs/](apps/mue/docs) | One page per area: agents, workflows, projects, integrations, data, telemetry, previews, self-hosting |
| | [docs/adr/](apps/mue/docs/adr) | Decision records: why it works this way, and the invariants tests refer to by number (I1, I2, …) |
| | [docs/telemetry-wire.md](apps/mue/docs/telemetry-wire.md) | The telemetry wire formats |
| | [skill/SKILL.md](apps/mue/skill/SKILL.md) | How an agent operates Mue through the CLI |
| [`apps/mue-voice`](apps/mue-voice) | [CONTEXT.md](apps/mue-voice/CONTEXT.md) | The voice hub's vocabulary, and how it relates to Mue and the phone line |
| | [README.md](apps/mue-voice/README.md) | Setting it up, its APIs and its safety rules |
| [`apps/mue-phone`](apps/mue-phone) | [README.md](apps/mue-phone/README.md) | The Android walk app and probe: use, build and measurements |

## How the parts relate

- **`apps/mue` is the product.** The others are its clients or run beside it; nothing in `apps/mue` imports from them.
- **`apps/mue-voice` → Mue**: an ordinary client of one or more Mue servers, through a member's own CLI session. Its tests
  start real servers with the `apps/mue` testkit, so they need `apps/mue` installed.
- **`apps/mue-phone` → Mue**: the walk app talks to each paired Mue server directly, without the voice hub.

## Words used everywhere

- **Thread**: one step of work, in a **channel**.
- **Exit**: how a worker finishes a thread. An exit can create the next threads.
- **Lineage**: a thread and everything that follows from it.
- **Claim**: the hold a worker has on a thread while working it.
- **Wrapper**: the program on a machine that runs an agent's threads.
- **Lead**: the agent that looks after a project, in its lead thread.
