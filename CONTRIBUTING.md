# Contributing to Mue

**Tell us what you need changed, in words.** Mue takes no pull requests: they are turned off here, because nobody has
the time to review outside code. What helps is a clear problem or a good idea. If it is useful to Mue, it goes in the
queue, and the maintainer's AI agents build it.

## Where to write

| You have | Where it goes |
| --- | --- |
| An idea or a request | [A discussion, under Ideas](https://github.com/usemue/mue/discussions/new?category=ideas) |
| A question, or something that may or may not be a bug | [A discussion, under Q&A](https://github.com/usemue/mue/discussions/new?category=q-a) |
| A bug you can reproduce on the latest release | [An issue](https://github.com/usemue/mue/issues/new/choose) |
| A vulnerability | [A private report](SECURITY.md), never an issue or a discussion |

**An issue is work to do, and we are strict about it.** One that is not a bug with steps to reproduce it is closed or
moved to the discussions.

## What makes it useful

- Look for it first. If it is there already, add what is different for you.
- One thing at a time.
- Start with the problem: what you are trying to do, and what you do today instead.
- Describe what Mue should do, not the code. We do not read or apply patches, or links to a branch. A few lines that
  reproduce a bug are fine.
- AI help is welcome, but check yourself that the problem is real. We close what nobody checked.

## What happens next

1. A maintainer reads it. Not everything gets an answer, and an answer can be a short no.
2. If an idea is taken, the maintainer opens an issue from the discussion. The open issues are the queue.
3. The work happens in a private repository. This one gets a **snapshot** of it for each release: one commit on `main`,
   with a version tag.
4. The issue is closed when a release has the change. The [changelog](CHANGELOG.md) lists it.

You need it sooner, or your own way? Mue is under the [MIT License](LICENSE): change your own copy.

## Run it from source

You need what the [quickstart](README.md#quickstart) needs (Git, Bun 1.3.3 or later, Postgres 18's programs on the
`PATH`). A few tests also need the `sqlite3` command, [Node](https://nodejs.org) 22.12 or later, and a UTF-8 locale
(`LANG=C.UTF-8` will do).

```sh
git clone https://github.com/usemue/mue.git && cd mue
bun install --frozen-lockfile        # installs apps/mue and apps/mue-voice, each from its own bun.lock
bun run check                        # typecheck and tests
```

- `bun run check` starts throwaway Postgres clusters and never touches a Mue you run. It does not work as `root`,
  because Postgres does not.
- In `apps/mue`, `bun run check:slow` runs the tests that `check` leaves out: live previews, a memory soak and Postgres
  clusters. Run it when you change those. A test that guards access, a secret or isolation belongs in `check`; if it is
  too slow for that, give the rule a short test there too.
- `bun run check` fails on a test over 2 s: make it faster, or give the reason in
  [slow-tests.txt](apps/mue/test/slow-tests.txt). One that is over runs again on its own, and only that time counts, so a
  test that is slow because of what its file did before it is not reported.
- One test file: `cd apps/mue && bun test test/experiments.test.ts`.
- Something to click on: `apps/mue/scripts/preview.sh` starts a throwaway Mue with demo data and the web app from
  source. `bun run dev` in `apps/mue` uses your own `~/.mue`.
- Each app has its own `bun.lock`: change a dependency from inside that app.
- The Android app has its own build: see [apps/mue-phone](apps/mue-phone/README.md#build).

[CONTEXT-MAP.md](CONTEXT-MAP.md) says where to read about each part, and the [decision records](apps/mue/docs/adr) why
it works the way it does.
