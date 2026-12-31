#!/usr/bin/env bash
# Before each claim, from the root of its worktree. An agent that then checks out another commit removes node_modules and
# installs again: Bun leaves packages in place which that commit no longer has.
set -euo pipefail
bun install --frozen-lockfile
# The claim's own directory, which goes when the claim ends: not /tmp, which every run on the machine shares.
echo "TMPDIR='$MUE_SCRATCH_DIR'" >> "$MUE_ENV_FILE"
