# 0030 · Sign-in providers: company accounts, and noticing when one ends

Status: accepted. Built so far: signing in with Google, for people who were invited (`invite_only`) and for a company's own
(`domain_auto`, `domain_approve`), linked accounts, the check that an account still exists, and the way back. "Not built yet" lists the rest.

## Context

People sign in with a login link and then a passkey. A company wants its people to use the account it already manages, and
wants them out of Mue when that account ends. Google comes first; Entra, Okta, GitHub and plain OpenID Connect should follow
without another change to the tables.

## Decision

**Providers are configuration**, in `ops/installation.yaml`:

```yaml
auth:
  providers:
    google:                          # permanent: linked accounts are kept under this name
      type: google
      client_id: "….apps.googleusercontent.com"
      client_secret: google-oauth    # a secrets.yaml entry with delivery: server
      admission: invite_only         # for anyone of no tenant below; the only mode there, and the default
      refresh_check_interval: 15m    # the default
      reauth_after: 7d               # optional: sign in again after this long, however much a session is used
      tenants:                       # Google: the Workspace domain, verified as `hd`
        acme.example: { admission: domain_auto, teams: [people] }
        contractors.example: { admission: domain_approve }
```

- `invite_only` lets in people whose file has the address, or who hold an invite. `domain_auto` lets in anyone of the tenant, as
  a member in `teams`. `domain_approve` asks an administrator first.
- A type is text, in the file and in the tables, and code says which exist. So a new one needs no migration.
- Refused: an unknown type, secret or team, a client secret that a run could be given, and a domain mode for everyone or for a domain
  where anyone can have an address (`gmail.com`).

**An account is `(provider, subject)`, never an address** (`member_identities`). A company gives an address to somebody else one
day; Google never reuses a subject. An address in `emails:` on a person's file is only how an account is linked the first
time, and it is used up by that (`matched_email`, one per provider): another account with the same address is refused.
A login link or a join uses up the account's own address too, though it is on no file yet: put there later, it lets nobody else in.
An account also uses up the address it was last seen with, which it may have got after it was linked. Linking it again keeps the address it used first.
**Still open:** a row holds one used and one last-seen address, so an address an account had between two renames is free again. If it is
still on the member's file, another account with it signs in as them. Take old addresses off a person's file.

**The first link** takes an address in `emails:` that the provider answers for, or a login link. An invite is one ticket with
two forms: `/login?t=…` signs in with one click, as before, and `/auth/<provider>/start?t=…` signs in with the provider and links
the account. Whichever is opened first uses it up. Somebody signed in links another account from Settings, with an address in
their `emails:`. People unlink their own accounts, and administrators anyone's (an owner's only an owner), under the rules for
passkeys. That ends every session the account began.

**Joining without an invite** is for an account of a listed tenant that was never linked and whose address is on nobody's file.

- `domain_auto`: Mue adds the member itself, under the rule `people.sso_join` (`applyRule`), so history shows no actor and who
  joined. The account is linked in the same transaction, which is refused, and tried again, when the configuration moved since the tenant was read.
- `domain_approve`: the account asks, once for good (`signup_requests`). An administrator answers in Needs me, on People or with `mue
  signup-approve`, in their own session: it is their own configuration change, as an invite is, in the tenant's teams or others they
  choose. A denial holds until one of them reopens it, also when the tenant becomes `domain_auto`. An invite or an address on a file lets the person in all the same.
  So a request is nobody's to answer once its account was linked or its address is on a file, a suspended person's too: it is not shown, and
  answering or reopening it is refused. So is approving it when the tenant is no longer `domain_approve`, and reopening it when it is `invite_only` or gone.
- At most 200 requests of a tenant are open, and 100 are new in an hour.
- The handle is what comes before the @, cleaned, with `-2`, `-3` when it is taken. Mue writes no `emails:`: that stays with
  administrators (invariant 4). Whoever joins uses up their address all the same. A later holder of it joins as a member of their own,
  with no address recorded; once it is on the first person's file, they are refused instead, and need a login link.
- An account that was linked and is not now does not join again by itself: whoever was suspended, removed or unlinked would be back
  at once. An administrator sends a login link.

**A name keeps its issuer.** A subject is unique at one issuer only, so a merge that makes a name stand for another issuer is
refused once accounts are linked under it. The rows decide, revoked ones too, not the revision before: taking a provider out and
putting it back is no way around. A type fixes its issuer.

**We notice that an account ended by its refresh token, not by reading the company's directory.** With each linked account Mue
keeps the refresh token the provider gave it, and tries it every `refresh_check_interval`. When a Workspace administrator
suspends or deletes someone, Google refuses it (`invalid_grant`), and Mue ends that person's sessions. It does not suspend the
member: a new password has the same effect, and whoever still has the account just signs in again.
The alternative was to poll the directory with a service account. It says why someone is gone, and it needs a key to every
customer's Workspace, a role there and a poller with rules for each way that can fail.

- The token is sealed with a key derived from the installation's (`derivedKey`), and cleared when the account is unlinked, revoked or refused.
- A session knows its account (`sessions.identity_id`), and may have an end that use does not move (`sessions.reauth_at`). With a
  token to check, it slides for 30 days as any browser session, a terminal's too, not the 90 days of others. Without one, it ends after 24 hours. `reauth_after` caps both.
- **`reauth_after` counts from the sign-in, also for who was signed in before it was set or shortened**: within about a minute their sessions, terminals, unused tickets
  and `mue login` codes get that end. Each keeps the time of the sign-in it came from (`signed_in_at`). Where that is not known, the time the account was linked counts, which
  is never later. A longer `reauth_after`, or none, counts from the next sign-in.
- **When** (`sso-check.ts`): before a session of the account is let in, once the last check is older than the interval, and every 15 seconds for
  accounts with a session used in the last day. Nothing else would look at an open preview. A request waits at most 3 seconds, then goes
  on, and the answer still counts when it comes.
- **One try at a time for each account**: requests on one server share it, and it is written down before Google is asked, so another server leaves
  it alone. What comes back is stored only while the token is still the one that was tried. So a sign-in meanwhile keeps its new token and session
  (it uses the stored token only when Google has just taken it: see the last point).
- **`invalid_grant` ends what the account began**: its sessions, terminals signed in from them included, and unused tickets, with their open sockets
  and previews (`identity.refused` in the events). The account stays linked. Sessions its member began with a passkey, a login link or another account stay.
- **Any other answer signs nobody out**, a wrong client secret included: `429`, `5xx`, none at all. The next try is 1 minute later, then twice as long each time, up
  to 15 minutes, a little different for each account. When checks have failed for 15 minutes, Operations and `mue doctor` say so, with the error's code.
  Both count from the first of the tries that failed in a row (`refresh_failing_since`), not from the last success: an account may have been idle, or the server down.
  Until somebody mends it, a person who left stays signed in: a fault at Google must not lock out a company.
- **A session that was to be checked and cannot be ends 24 hours after Google last answered for the account**: its provider was taken out of the configuration, its
  `client_id` was replaced, or the token was sealed with another installation's key.
- **A token works only for the client it was given to**, which Mue keeps with it (`refresh_client_id`) and compares before every try. Once the provider's `client_id` is replaced,
  the old tokens are not tried at all: Mue does not rely on how Google answers for them, as `invalid_grant` would sign everybody out at once. A sign-in counts such a token as none and gets a new one.
  A token stored before Mue kept its client counts as the current client's. A new secret for the same client changes nothing here.
- **What people make for themselves from such a session ends with it**: a ticket keeps the account and the end
  (`enrolment_tickets.identity_id`, `reauth_at`) and the session it makes gets both, or a terminal would outlive the account.
  A ticket for somebody else does not. Passkeys, and the sessions they begin, are as before: suspend whoever left.
- Google gives a refresh token with the first consent only. So Mue asks without `prompt=consent`, and once more with it when none came and
  the stored one does not work: an old token that is refused later would end the new sign-in with it. To know, such a sign-in tries the stored token then, due or not,
  before its own transaction, and waits at most 3 seconds. Refused, not answered in time, or tried without an answer in the last 30 seconds all mean consent.

**A terminal signs in from a browser** (`mue login`), on that computer or another, since an agent's terminal often has none. The terminal
keeps a random verifier and prints a link with its SHA-256. Somebody signed in, however they did, opens it and confirms, and gets a
code of 8 characters to bring back. It works once, for 10 minutes, and only with the verifier: whoever reads the link or the code
gets nothing. With a browser on the same computer, the page hands the code to the terminal at `127.0.0.1`. The page warns against confirming
for somebody else, which is the risk left. Only a person's browser session gives a code, never a CLI's, which may be in an agent's hands.

**`delivery: server` in `secrets.yaml`** is for a value only Mue uses. It takes no `use` or `reveal` grant, `agent_visible` or `script_env`,
no channel may name it, and a run pinned to an older definition does not get it. Who may set it, and its history, are as for any secret.
This holds while the definition says `server`: a person who administers Mue can take that out, grant `reveal`, and read the value stored before.
Databases, email, Slack and runners may use one too. A sign-in provider must.

## Security invariants

1. An account is found by `(provider_id, subject)` alone.
2. A domain mode needs the provider's own verified claim (`hd`), equal to a listed tenant. An address's ending proves nothing.
3. An address links an account only where the provider answers for it: `@gmail.com`, or a verified address with `hd`. Any other needs an invite link.
   It links once per provider, and an account linked by a link or a join uses up its own address too, on a file or not.
   A person's second account needs its address in their `emails:`. So does one linked by a login link that its own member made. An account whose address is on somebody else's file is not linked to anyone but them.
4. **Only a member's own session changes `emails:`** (`mayApply`), as it alone issues tickets (ADR 0013): an address there is a login that
   outlives the claim or wake that wrote it. No claim, lead session or chat message does, whatever its role. An owner's needs an owner,
   as all of an owner's file does. Only administrators read these files, and only they are told
   that an address is on two of them, at validate and on a draft. Anyone else's draft is taken, and no merge activates a duplicate:
   a refusal, whatever it says, would tell a member whose an address is.
5. Suspending or removing a member revokes their accounts and clears the tokens (`cutOff`), as it does passkeys: one could have been
   planted. A restore brings none back, and the same person may link the same account again. An account that an administrator linked or
   approved for somebody else stays when that administrator goes.
6. Who joins without an invite is a member, never more, and never takes the place of someone who exists or is suspended. **Mue knows a
   member by a linked account or an address in `emails:` only.** One with neither, suspended ones too, joins a `domain_auto` tenant as a second member.
7. Every ID token's signature is checked, though it comes over TLS from the provider itself.
8. The callback address comes from `MUE_PUBLIC_URL`, never from a request.
9. **A change to `auth.providers` or a `delivery: server` secret's definition is taken only from a person who administers Mue, in their own
   session** (`mayApply`), also to make it an ordinary one or to take it out. It is refused from a claim, a lead session, a chat message and
   an agent's own session: another client or tenant is a door that outlives the change, and a definition that is no longer `server` hands the
   stored value to a run. **This does not hold against an agent that administers Mue.** From its own session it can make itself a person
   (`kind: human` in its member file), or sign in as one who administers Mue, with a login ticket it issues for them or an address of its
   own in their `emails:`. So an admin agent is trusted with this too.
10. A trip to the provider belongs to one browser: its state, nonce and PKCE verifier are in a sealed, HttpOnly cookie for 10 minutes.

## Not built yet

- SCIM, for which `directory_key`, `directory_state` and `directory_checked_at` are kept free.

## Consequences

- **Deploy order:** the server first, then the configuration. The migrations add two tables and nullable columns, and the
  release before runs on them.
- **Going back:** that release refuses `auth:`, `emails:` and `delivery: server`, also in a revision a thread is pinned to. It
  would keep a session past `reauth_at`, and leave the accounts of whoever it suspends linked. So once any of the three was merged,
  `mue-server admin drop-sso`, from the newer server, takes them out of every stored revision, ends those sessions, voids
  the tickets and `mue login` codes only the newer server understands, unlinks every account, and deletes the open requests to join; denied ones stay ([Sign-in providers](../self-hosting.md#sign-in-providers)). A secret that was the server's own has no grant
  that would hand it to a run there.
- **Going back to a server that signs people in and does not check** (from before the check) needs no command, but sessions made since then slide there for 30 days
  with nothing to end them when the account does. It would also make a session tied to no account
  from an unused ticket or `mue login` code of theirs. So stop the server and end both first; whoever signed in with a provider signs in again:

  ```sql
  update sessions set revoked_at = now() where identity_id is not null and revoked_at is null;
  update enrolment_tickets set expires_at = created_at where identity_id is not null and used_at is null and expires_at > now();
  ```
- After the next upgrade the providers and addresses have to be merged again. Then everyone links their account again; it is still
  theirs alone. Who joined without an invite has no address on their file, so they need one there or a login link.
