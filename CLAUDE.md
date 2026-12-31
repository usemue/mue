# Working in this repository

Mue coordinates work between people and AI agents. [CONTEXT-MAP.md](CONTEXT-MAP.md) says where to read about each
part: open the entry for the part you change before you change it.

## How to work

These lean towards caution over speed. For a trivial change, use judgment.

### 1. Think before coding

- State your assumptions. If you are not sure, ask.
- If a request can be read in more than one way, say so rather than picking one silently.
- If there is a simpler way, say so, and push back when it is warranted.
- If something is unclear, stop and name what is confusing.

### 2. Simplicity first

Write the least code that solves the problem.

- No features beyond what was asked, and no abstraction for code used once.
- No configurability nobody asked for, and no handling of errors that cannot happen.
- If 200 lines could be 50, rewrite them.

### 3. Surgical changes

Touch only what the task needs.

- Do not improve, reformat or refactor code next to your change. Match the style that is there.
- Remove the imports, variables and functions your change leaves unused. Mention older dead code; do not delete it.
- Every changed line should trace to the request.

### 4. Goal-driven execution

Turn the task into something you can check, then loop until it holds.

- A bug: write a test that reproduces it, then make it pass. A refactor: the tests pass before and after.
- For work with several steps, write a short plan with the check for each step.
- Report what you ran and what it said, failures included.

## The repository

- `git remote -v` says which GitHub repository this checkout is of. Use `gh` for its pull requests and issues.
- The public repository, `usemue/mue`, takes no pull requests. If this checkout is of it, never open one: say what is
  needed [in words](CONTRIBUTING.md) instead.
- Anywhere else, work on a branch and open a draft pull request against `main`. Never push to `main` or force-push.
- `mue` is Mue's own CLI: `mue help` lists its verbs, and [the skill](apps/mue/skill/SKILL.md) explains how to work with
  it. An agent working a Mue thread reads and answers it there.

| Path | What it is |
| --- | --- |
| `apps/mue` | The server, web UI, `mue` CLI and agent wrapper |
| `apps/mue-voice` | The voice hub, a client of Mue |
| `apps/mue-phone` | The Android walk app (Kotlin) |

## Checks

```sh
bun install --frozen-lockfile        # at the root: installs apps/mue and apps/mue-voice
cd apps/mue && bun run check         # typecheck and tests, six files at a time on throwaway Postgres 18 clusters
bun run check:slow                   # from the same folder: the slow lane (live previews, Postgres clusters)
bun test test/experiments.test.ts    # one file, from the same folder
bun run check                        # at the root: both apps, then every other test in the repository
```

- Each app has its own `bun.lock`: change a dependency from inside that app.
- Mue runs on Bun 1.3.3 and later. Behaviour that differs between versions (Unicode data, error text) must not decide
  whether a test passes.
- In `apps/mue`, run `bun run check:slow` too when you change previews, tunnels, `src/host/main.ts` or
  `pgcluster.ts`. `bun run check` leaves it out.
- In `apps/mue`, `bun run check` has a budget of 3 minutes. It prints the slowest files, and fails on a test over 2 s
  that [slow-tests.txt](apps/mue/test/slow-tests.txt) does not list.
- Test what must stay true, not how the code does it. Extend the file that covers the area; a new file needs a reason in
  the pull request.
- A bug fix adds one test that fails without it. Test the CLI once per verb, and the rules behind it in process.
- Tests must not depend on chance or the clock: fix the inputs, and read the current minute once per test. Never assert
  elapsed milliseconds or sleep for a real interval: pass the interval in.
- A test of a migration or of going back (`admin drop-…`) goes, with its command, once the release after it is out.
- `bun run dev` in `apps/mue` uses `~/.mue`. For a throwaway server, set your own `MUE_HOME`, `MUE_PORT` and
  `MUE_PG_PORT`.

## Conventions

- Mue provides mechanisms, channels provide policy: keep workflow rules of one team or company out of the server.
- Read the [decision records](apps/mue/docs/adr) for the area you touch. A change that goes against one updates it or
  adds a new one.
- What the web app can do, the `mue` CLI can do too, and the other way around.
- Never edit a migration that is on `main`. Add the next number in `apps/mue/migrations`, and keep the previous release
  working on the new schema.
- Write in Canadian English, in plain words. Commit no secrets, account IDs, live thread or member IDs, people's names
  or private host names: tests and examples use made-up ones (`th_01jq7zk3v9w2x4y6b8c0d1e2f3`, `mue.example.com`).
