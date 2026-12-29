# ADR 0001: first-build shape of Mue

Status: accepted

**Context.** Mue coordinates work through channels, threads and exits. The first build keeps complexity low; these choices can be revisited as requirements grow.

**Decisions.**

1. **Name and paths:** `apps/mue`, CLI `mue`, server `mue-server`, env `MUE_*`.
2. **Toolchain:** Bun (1.3.3) and TypeScript 5.9 `tsc`.
3. **SQL:** postgres.js with raw SQL everywhere, no Kysely. The query surface is small and the
   claim, exit and tail paths were raw SQL in the spec anyway.
4. **Effect:** Effect Schema validates configuration files. The work loop and wrapper are plain
   async TypeScript; adopt Effect services where a module measurably benefits.
5. **Events:** one unpartitioned table; live delivery is the `(xid, id)` watermark tail.
6. **Claim tokens** live until their claim ends (revoked by `endClaim`) instead of 5-minute renewals.
7. **Idempotency** responses are stored after the business transaction commits, not inside it.
8. **People log in with single-use links** (`login` tickets) and CLI tickets; passkeys need HTTPS
   and come with the phone milestone. **Hosts** enrol with a host ticket and hold a host session
   token rather than an SSH key. (Since ADR 0002 a host is an agent member's wrapper.)
9. **Search** is Postgres FTS over messages plus title matching.
10. **Tasks are keyed by their `key`** in `tasks.yaml` (`tasks: [{key, title, after, notes}]`), not
    by generated `tk_` IDs: people and agents write plans by hand. Renaming a key is a new task;
    a removed task that had not started becomes `dropped`.
11. **Content writes** run through one in-process writer queue per repo (one server owns the repo); projections refresh inside that queue from the committed SHA. On start the repo
    is reset to its last commit and the projections are rebuilt. No outbox.
12. **Deferred:** path rules (restricted folders), secrets, `mue sync`, private remotes, passkeys,
    push notifications, voice, transcripts and run summaries.
13. **Secrets, first build:** `env` delivery only. On the LAN dev build values travel over plain
    HTTP to the owning host (no sealed claim key yet) and an agent's values sit in a 0600 file in
    its claim directory: put real credentials behind HTTPS (for example Tailscale serve) and prefer
    script steps. Reveal and set need no fresh step-up until passkeys exist. Secrets are requested
    at launch (`process.secrets`) only.
14. **Path rules, first build:** workspace content only, `paths:` with `read`/`edit`. Tag grants,
    tag folders and path rules on configuration files come later; configuration source keeps its
    channel-based visibility. Partial readers get revision labels, never commit SHAs, and
    single-file history only.
15. **Run summaries** are the agent's last message plus provider, model and duration; the raw
    transcript is for the lineage owner and admins, never stored for sensitive trees, and claims
    in sensitive trees cannot write workspace content until confinement exists.
16. **Sign-in:** single-use login links plus passkeys (WebAuthn via `@simplewebauthn`). Passkeys need HTTPS. People's sessions
    slide: 30 days (browser) or 90 days (CLI) from last use.
