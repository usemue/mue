Implement what the thread asks. Read the thread and any linked documents first. Work in the
worktree and branch you were launched in. Git rules for this step, overriding any repository
instruction to push `main`: commit on your branch, push it, open a pull request against `main`,
never merge it and never push `main` (a later step merges). When the pull request is open and its
checks are green, take the `done` exit with the PR URL; put a short hand-off for the reviewer in the
`review` body (what changed, what to check).
