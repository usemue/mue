# 0027 · Own agents

Status: accepted (Unified agent runners, step 7; "Approve by code" and `own_agents.policy` added in step 8, "Hosted
assistants" in step 9). Reworked from the remote leads prototype, which was never merged. Amends ADR 0004 and 0020 (who
stages a run), 0009 (who directs a lead, who may lead, what a lead may do), 0023 (the own agent's choice, who a reroute
brings in) and 0026 (the first system notice).

## Context

Every instance of a kind has the kind's one lead agent (ADR 0009), so every personal assistant ran as the same agent, on
one machine and one subscription. Each person should be able to bring their own: their machine, their subscription, set
up from a Slack DM with almost no work.

## Decision

### `own_agents:` and `people.own_agent`

- `own_agents: { kinds: [<kind>, …] }` in `ops/installation.yaml`. Instances of those kinds are led by their owner's own
  agent, and take everything else from the kind as before. The kind keeps its own lead for its own thread. Without the key
  nothing changes. It is in administrators' configuration, not in the kind's `project.yaml`, because it makes members.
- **One own agent per person**, for all their instances: `@<handle>-agent`, with the member role, and the person as its
  manager and steward. `own_agent_of: <handle>` on its member file says whose it is, and the compiler allows one per person.
- **Mue makes it itself**, under the named rule `people.own_agent`, when the person starts their first instance or sets it
  up on `/agent`. No administrator is impersonated: the revision has no actor, but the rule and who asked
  (`config_revisions.rule`, `requested_by`), which history shows. A rule can only add files, never change one.
- **It joins no team**, so a grant to `team:agents` never reaches every person's machine. For the same reason `kind:agent`
  does not match it, and it holds `work` and `overflow` only where a grant names it or a team an administrator put it in.
  Otherwise anyone could give themselves what every agent holds, since a manager has its reports' `read`, `post`, `reply`
  and `claim` (ADR 0004).
- **It goes with its person.** Its login is on their machine, so suspending or removing them does the same to it, and
  restoring them restores it, unless it had been suspended by itself. One an administrator suspended is not made again.

### Who directs it

ADR 0009 (I4) lets everyone who may post in a lead's channel direct it. Everyone with an assistant posts in the same channel,
so with own agents each could run commands on all the others' machines. For an own agent only these count (`directsLead`):

- its person, the agent itself, and the people who administer the installation (they write its prompts anyway). Through a
  chat connector, which carries no admin's rights (ADR 0016), only its person: an administrator's message there is kept as
  fenced context, as any other member's is;
- so another member's message to it is refused, and a `project.yaml` or `lead.md` one of them saved last is left out of its
  prompt until its person or an administrator saves it;
- it leads only projects its person owns, whoever assigns it, and such a project does not move to another owner: they
  conclude it and start their own;
- a kind in `own_agents:` starts instances only while a person who administers the installation saved its `project.yaml`
  last, since what it says runs on everyone's machine.

Who *reads* the conversations does not change: whoever may read the lead channel.

### What channel work it takes

A channel's work reaches it in two ways, and neither lets others use its machine, or its person do through it what they may
not do themselves:

- **A `work` or `overflow` grant that names it**, or a team an administrator put it in. Only an installation administrator
  merges such a grant (`mayApply`), a channel admin does not, also not by a sub-channel that inherits one. Whoever may post
  there then gives it work: that is what the administrator grants. A reroute never brings it in beyond those grants.
- **A run staged for it** (`mue run --for`, a swarm's agent seat and its briefs). Whoever stages it directs it (its person,
  the agent itself or an installation administrator; not a manager, a channel admin or an operator), and its person may
  `claim` in that channel, or a grant names it there.

`ownAgentSkips` is the one rule for a staged run, on current state: when it is staged, offered, activated, and when its
claim fetches secrets or files (`claims.staged_by` keeps who staged it). A channel admin may still take such a stage back.

**Its lead verbs are its person's.** Its lead session is on their machine. So it cancels, retries, releases, waives, renames,
settles, reprioritises or overrides the run of a thread, and reroutes a channel, only where its person may (`leadsThread`,
`mayReroute`). And a tag puts a thread under it only when everyone who vouches for the tag directs it (`tagVouched`).

### Whose words reach it

The two rules above settle who starts work on a person's machine. This one settles what their agent is then told: **a text
reaches it as direction only if its author directs it**. Anyone else's is information: fenced, with its author named, or left
out. `directsOwnRun` is the one rule (it extends ADR 0020's S1), asked where a text is read and on current state, so no writing
verb is gated. For work staged for it, who directs the agent directs the run. Where a grant names it, so does whoever may post there; in a `runs_on: owner` channel, whoever
directs that channel's runs. Another agent's claim on the same lineage counts as that agent, never as the pipeline.

- **A run's prompt and continuation** (`offerConversation`): replies, edited messages, an ask's question, its answer and the
  asking run's summary. The thread as it stood when it was staged, its opening message and title, is the task that was staged,
  whoever wrote it; an edit or a rename since is judged by who made it.
- **What arrives while it runs** (heartbeat follow-ups): the wrapper fences it and names the author.
- **What Mue writes itself** directs a run (`mueDirects`; ADR 0020's too), so where it repeats what a wrapper or a sender said,
  that is fenced and cut short: the `error` of a run that ended, in the thread's event and in the question after three. What it
  posts for a connector (a mail that could not be sent) names people outside, so it is information.
- **Files** cannot be fenced: those on such a message are not handed over, the message names them.
- **The channel's prompt** is the one pinned when the thread was posted. While a reroute's prompt or note was set by someone who
  does not direct the agent, a stage is refused and one made before waits (`ownAgentSkips`). A thread such a person re-pinned
  after the stage waits to be staged again (`repinnedSkip`). `mue why` says so for both.
- **Its lead's feed**, which also wakes it (`ownFeed`): a tagged thread only on a vouched tag, and a project below its own, or
  following it, only when that project's owner directs it, whoever leads it. Lead threads it wrote to itself stay.

### What it runs

- Its person chooses one whole run and one workspace, from what its machine offers. That is kept on the agent's own record
  (`own_agents`), not on a project, so it outlives `/mue new`. It is the third layer of ADR 0023: above the project's
  `lead_run`, the template and a reroute, for everything the agent leads. Changing it needs no administrator.
- **Until they choose, it does not start** (`run_not_chosen`). There is no fallback to the channel's run and no guess: it is
  their subscription and their files. If the machine stops offering it, the lead says so and waits.
- When the channel asks for more `runtime_mode` than the machine allows, it runs at the machine's. Work is refused there
  instead (ADR 0020), as another agent can take it; nobody else can take this.

### Setting it up

- `/agent`, `mue agent`, `mue agent-setup` and `mue agent-run`. Setup gives a ticket for the agent's **wrapper** only, to the
  person's own session (ADR 0013), never through a chat. A CLI ticket is not needed, since a lead uses its wrapper's session
  (ADR 0009), and using one would sign the person's own `mue` in as the agent.
- One machine at a time: connecting another signs the last one out, its wrapper's and its leads' session.
- In Slack the first message says what is left to do, with the setup prompt and the link.

### Approve by code

A ticket is a secret, so it cannot be in a prompt people copy or in a public guide. This way of doing without one was
chosen (2026-12-25) over a link that carries the machine's key, a hand-over to a browser on the same computer, and
signing the person's own `mue` in first.

- **The prompt and the guide.** Slack's first message, `/agent` and `mue agent` give one prompt for a coding agent on the
  machine. It names `/install/agent.md`: public, versioned (`AGENT_GUIDE_VERSION`), the same for everyone. That agent installs
  what is missing, without `sudo`, and asks to connect.
- **The machine asks** (`mue host connect`, `POST /v1/host/connect`), signed in as nobody. It says its name and what it
  offers, and gets a link and a check code to show, and a secret it keeps. The server stores hashes of the code and the secret.
- **The person approves** at `/agent/connect`, and only in their own browser session: a CLI session may be an agent's hands.
  They see the machine's name, where it asked from, its access level and the check code, and choose the run and workspace.
  What the agent there proposed is preselected, or the only one there is; nothing else is.
- **The machine collects**, once, through `host.enrol`: the same wrapper session a host ticket gives, for that person's own
  agent, and nothing more. The person's choice, and signing out the machine before, take effect in that transaction. So an
  approval nobody collects changes nothing. Who approved, and the agent, are judged again then.
- **Asking is open to anyone, so it is bounded.** A request is at most 64 KB, lives 15 minutes, and there are at most 20 live
  ones from one address and 500 in all. Where own agents are off and nobody has one, it is refused and nothing is kept.
  Someone who fills them stops new machines from connecting for that long, and nothing else.
- **What is left:** a person can be talked into approving a machine that is not theirs. It would then hold their agent and read
  what they write to it. The page names the machine and says so, and the check code gives them something to compare. It does
  not prevent it. **The other way round,** nothing ties a request to the person who started it: whoever opens the link first and
  approves gets that machine for *their* agent, which then runs commands on someone else's computer at the access level it
  offered. It takes the link, a random code nobody guesses, so it happens when the link is passed on. The text
  `mue host connect` prints and the guide say it is for that person only. That does not prevent it either.
- **`mue host connect` returns at once** and `--wait` collects, since a coding agent shows its person a command's output only
  when the command ends.
- **It keeps running by itself:** `mue host service` is a systemd user unit or a launchd agent, both without `sudo`. The
  wrapper renews its T3 Code sign-in after 60 days; it lasts 90, and nobody is there to do it.
- **Windows** works through WSL only: `mue` has no Windows build, and the wrapper relies on Unix shells and process groups.

### `own_agents.policy` and `setup_guidance`

- `policy: local_only` (the default) or `local_first`: both run on people's own machines, and `local_first` also tells who has
  none to ask an administrator, or for a hosted one. `cloud` needs `hosted`, below.
- `setup_guidance` is an administrator's own text at the end of the guide. The guide is public, so this is too.

### Hosted assistants

Chosen on 2026-12-27: one shared cloud account, with who is hosted kept in Mue. The alternatives were a line in each
member file (Mue would have to change files, and an approval could fail on somebody's merge), an account for each team
(this can grow into it), and each person's own account (Mue would hold their credentials, and nobody would start with a
first message).

- **`own_agents.hosted`** names one runner of ADR 0028 and each person's monthly budget. That runner is for people's own agents
  alone, and lists none itself: every droid of an account can read all of its secrets, so leads belong in another. Both limits
  have to be said, as a number or as `unlimited`, so nobody goes without one by leaving it out.
- **How it came there is on its own record** (`own_agents.hosting`): `policy` (by `cloud`), `approved` (by an administrator), or
  `ended` (an administrator took it back, so `cloud` does not give it again). `stillHosted` judges it against the
  configuration as it is now, wherever a run is chosen. So a changed policy holds at once: from `cloud` to `local_first` only the
  approved stay, and `local_only` stops all. The runners' loop then takes the others off, and says so in their conversation.
- **The run says where it is.** A cloud run on the record puts it on the runner, a machine's takes it off, and its wake there ends
  and its computer is deleted. So connecting a machine moves it, and `mue agent-host` moves it back while it may be there.
- **No choice is needed to start**, unlike on a machine: an administrator listed what there is, on the organization's account. It
  starts on the first of the runner's list, and also goes on with that when what was chosen is no longer listed.
- **`cloud`** gives it to an agent with a conversation, no machine that ever connected and no run. Nobody's machine is taken over.
- **`local_first`: one card**, in the administrators' Needs me (`action: own_agent.host`). Answered from their own session, and
  judged then. A card that nobody could approve any more (its person suspended or gone, hosting off) closes, and so does
  one whose person connects a new machine, through the browser or with a ticket: when its wrapper enrols. Choosing
  a run for the first time on the machine they have closes it too: that is the last step of connecting one. After that the
  machine closes nothing, when it is back or gets another model: they may ask in order to leave it.
- **The budget is the person's**, not the conversation's: `/mue new` would else start it at nothing. What a session spends is on
  record with its agent (`runner_spend.member_id`). It takes the place of the lead channel's `budget`. The person is told in the
  conversation, which their chat relays. The leads above are not: whose assistant spent how much is not theirs to hear.
- **Who directs it, whose words reach it and what it may do** are as on a machine. It runs at the runner's `runtime_mode` when the
  channel asks for more. It takes no channel work there, as no lead on a runner does.

### When its machine is gone

Messages wait. When the machine has been gone for 24 hours and a message from its person has waited as long, Mue says so once
in that conversation, with the link: a system notice (ADR 0026). It says so again only after the machine came back and went
again. An agent never connected counts from when it was made.

## Consequences

- The migration only adds: a table and three nullable columns. A server from before runs on it, but refuses both keys, and
  would treat an own agent as any agent. `mue-server admin drop-own-agents` suspends them and takes the keys out
  ([Own agents](../agents.md#own-agents)).
- A lead channel for such a kind must let `role:member` read and post; else starting an instance is refused, saying so.
- A department lead's message to someone's assistant is refused too. What it posts for its followers still arrives as the
  feed's digests (ADR 0025).
- A server from before `policy` and `setup_guidance` refuses both: `mue-server admin drop-own-agent-setup` takes them out. One from
  before hosted assistants refuses `hosted`, `policy: cloud` and `unlimited`: `mue-server admin drop-hosted-assistants` does.
