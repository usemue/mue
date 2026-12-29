# Contributing to Mue

Bug reports, fixes, documentation and ideas are welcome. For anything larger than a fix, open an issue first, so nobody
writes something that does not fit. Report a vulnerability [privately](SECURITY.md), never in an issue.

## Set up

You need what the [quickstart](README.md#quickstart) needs (Git, Bun 1.3.3 or later, Postgres 18's programs on the
`PATH`). A few tests also need the `sqlite3` command, [Node](https://nodejs.org) 22.12 or later, and a UTF-8 locale
(`LANG=C.UTF-8` will do).

```sh
git clone https://github.com/usemue/mue.git && cd mue
bun install --frozen-lockfile        # installs apps/mue and apps/mue-voice, each from its own bun.lock
bun run check                        # what CI runs: typecheck and tests
```

- `bun run check` starts throwaway Postgres clusters and never touches a Mue you run. It does not work as `root`,
  because Postgres does not.
- One test file: `cd apps/mue && bun test test/experiments.test.ts`.
- Something to click on: `apps/mue/scripts/preview.sh` starts a throwaway Mue with demo data and the web app from
  source. `bun run dev` in `apps/mue` uses your own `~/.mue`.
- Each app has its own `bun.lock`: change a dependency from inside that app.
- The Android app has its own build: see [apps/mue-phone](apps/mue-phone/README.md#build).

[CONTEXT-MAP.md](CONTEXT-MAP.md) says where to read about each part, and the [decision records](apps/mue/docs/adr) why
it works the way it does.

## Send a change

1. Fork, and work on a branch.
2. Keep the change to one thing. Add a test that fails without it.
3. Mue gives mechanisms, and channels hold policy: keep one team's workflow rules out of the server.
4. What the web app can do, the `mue` CLI can do too, and the other way around.
5. Never edit a migration that has been released. Add the next number in `apps/mue/migrations`.
6. Write in Canadian English, in plain words. Commit no secrets, real IDs or private host names.
7. Run `bun run check`, then open a pull request that says what changes for a person using Mue, and how you checked it.

By sending a change you agree that it is under this repository's [MIT License](LICENSE), and that you have the right to
give it.

## Changes made with AI

AI help is welcome: much of Mue was written with it. Two rules:

- **Say so.** Name the tool in the pull request, and say what it did.
- **A person answers for it.** You have read every line, you can explain it, and you ran it. You reply to the review
  yourself.

We close pull requests that nobody stands behind, without a review. The same goes for issues and vulnerability reports:
check that the problem is real before you send it.

## What happens to your pull request

Day-to-day work on Mue happens in a private repository. This one gets a **snapshot** of it for each release: one commit
on `main`, with a version tag. So **a pull request here is never merged with GitHub's button**. Instead:

1. A maintainer reviews it here, like any pull request.
2. Once it is ready, they apply it to the private repository with `git am`, which keeps you as the author there.
3. It reaches `main` here with the next release. That snapshot's commit credits you with a `Co-authored-by` line, with
   the name and email address of your commits.
4. The maintainer closes your pull request with a link to the release. Closed means shipped here, not refused.

Use an email address in your commits that you are fine with making public. [GitHub's `noreply`
address](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-email-preferences/setting-your-commit-email-address)
works, and still links the credit to your profile.

A snapshot replaces the files of the one before, so your branch may need a rebase after a release.
