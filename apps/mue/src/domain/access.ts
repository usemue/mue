// can()/visible(). Pure: snapshot + live facts in.
import type { GrantKey } from "../schema/config.ts";
import { globMatch, PROJECT_LEAD, type Channel, type Member, type Snapshot } from "./config.ts";
import { Problem } from "./problem.ts";

export interface Actor {
  memberId: string;
  /** `connector`: a linked outside user's message, posted for them by a chat connector (ADR 0016). */
  sessionKind: "browser" | "cli" | "host" | "claim" | "system" | "connector";
  /** The chat connector a linked outside user's message came through (ADR 0016): recorded as its messages' `via`. */
  via?: string;
  claimId?: string;
  /**
   * The lead wake an agent's own session acts in (ADR 0009): its wrapper passes the wake's claim with the
   * session (`Mue-Lead-Wake`), and the server checked it is a live `lead` claim of this agent. Posts record it as
   * their `claim_id`, so a lead's own posts never wake it and its messages to other leads count as its wake's.
   */
  leadWake?: string;
  /** Claim scope on a fallback/resolver thread: verbs it may run on named threads. */
  scope?: { verbs: string[]; threads: string[] };
  untrusted?: boolean;
  /**
   * The channel of a claim's thread (claim tokens), or of a lead session's wake when current policy admits it (the
   * wake's thread's current channel). Such an actor acts with its member's owner or admin role only while this channel
   * is restricted in the snapshot a check reads; anywhere else, or with none, its role is capped to a member's (ADR
   * 0013): every input there may have been written by a non-admin. See `capped`.
   */
  claimChannel?: string;
  /**
   * The agent's own session its wrapper holds for its leads (`wrapper:leads`, ADR 0009). Capped like a claim (`capped`):
   * it acts with its agent's owner or admin role only in a wake that `Mue-Lead-Wake` names, current policy admits, and
   * whose channel is restricted (`claimChannel`).
   */
  leadSession?: boolean;
  /** The project whose lead wake admitted this lead session (`claimChannel` set): the only project it leads in this request. */
  leadProject?: string;
  /** Set on a session a sign-in provider began (ADR 0030): a session or ticket its member makes with it for themself ends when it does, and none is made once `session`, its own ID, ended. */
  signIn?: SignIn & { session: string };
}

/** The provider account a session came from, and when its member signs in there again, however much the session is used (null: no such limit). */
export interface SignIn {
  identity: string;
  until: Date | null;
  /** When they signed in there, which a cap set later counts from (null: not known). */
  at: Date | null;
}

/**
 * The claim whose admission a write rechecks in its own transaction (`active`'s `claimId`): a claim token's, or the
 * wake that elevates a lead session (`claimChannel` set), so a wake that loses admission mid-request writes nothing.
 */
export function admissionOf(actor: Actor): string | undefined {
  return actor.claimId ?? (actor.leadSession && actor.claimChannel ? actor.leadWake : undefined);
}

const ROLE_RANK = { member: 0, admin: 1, owner: 2 } as const;

export function member(snap: Snapshot, id: string): Member | undefined {
  return snap.members.get(id);
}

/**
 * Whether a member's role is admin or owner. About a *target* member (whom an offer, a lead or a change is about); an
 * actor's own rights go through `adminActor`, which applies the `untrusted` and `capped` limits.
 */
export function isAdmin(snap: Snapshot, id: string): boolean {
  const m = snap.members.get(id);
  return !!m && ROLE_RANK[m.role] >= 1;
}

/**
 * Whether a member is a worker class (ADR 0014): an agent with `fleet:`. It never leads, whatever a project names:
 * `leadAssignment` refuses naming it, and lead admission (`leadAdmits`) and the agent's lead session (`agentSession`)
 * refuse it when a class that already leads is converted, so its permanent wrapper gets no lead's wake either.
 */
export function isWorkerClass(snap: Snapshot, id: string): boolean {
  const m = snap.members.get(id);
  return !!m?.fleet && m.kind === "agent";
}

/**
 * Who may manage an agent's wrappers (ADR 0014): rotate and revoke its class token, kick an ephemeral one, or clear a
 * provider hold on any of them. An installation admin, or anyone above it in People (ADR 0004, 0005), a lead session
 * included; never a claim, so a prompt-injected run cannot mint or end machines. The one rule for the fleet verbs, hold
 * clearing and the People view's action facts. It does not ask for `fleet:`: a class whose `fleet:` was taken off can
 * still have its wrappers kicked.
 */
export function mayManageClass(snap: Snapshot, actor: Actor, agentId: string): boolean {
  return actor.sessionKind !== "claim" && actor.sessionKind !== "connector" && (adminActor(snap, actor) || manages(snap, actor.memberId, agentId));
}

/** The person whose own agent this member is (ADR 0027), as a member ID, or null. */
export function ownAgentPerson(snap: Snapshot, id: string | null | undefined): string | null {
  const h = id ? snap.members.get(id)?.own_agent_of : undefined;
  return h === undefined ? null : snap.byHandle.get(h) ?? null;
}

/** A person's own agent (ADR 0027), or undefined. */
export function ownAgentOf(snap: Snapshot, personId: string): Member | undefined {
  const h = snap.members.get(personId)?.handle;
  return h === undefined ? undefined : [...snap.members.values()].find((m) => m.own_agent_of === h);
}

/**
 * Whether what `memberId` writes directs the lead `leadId` (I4), beyond posting in its channel: always, but for a
 * person's own agent (ADR 0027). It runs on their machine, so only they direct it, itself, and the people who
 * administer the installation (they write its prompts and policies anyway). The same people stage work for it (`ownAgentSkips`).
 * `via`: the chat connector it came through, which carries no admin's rights (ADR 0016): there only its person directs it.
 */
export function directsLead(snap: Snapshot, memberId: string, leadId: string | null | undefined, via: string | null = null): boolean {
  const person = ownAgentPerson(snap, leadId);
  if (person === null || memberId === person) return true;
  return via === null && (memberId === leadId || (snap.members.get(memberId)?.kind === "human" && isAdmin(snap, memberId)));
}

/** Whether `ch`'s `work` or `overflow` grant names this member or a team it is in: the only grants a person's own agent works by. */
function namedFor(snap: Snapshot, id: string, key: "work" | "overflow", ch: Channel): boolean {
  return matches(snap, id, ch.grants[key].filter((p) => p.startsWith("member:") || p.startsWith("team:")));
}

/** Whether an administrator's grant gives this person's own agent (ADR 0027) `ch`'s work: whoever may post there then directs it. */
export const grantNames = (snap: Snapshot, id: string, ch: Channel): boolean => namedFor(snap, id, "work", ch) || namedFor(snap, id, "overflow", ch);

/** Who wrote a text a run reads: the member (null: Mue itself), and the claim or the chat connector it came through. */
export interface Writer { author_id: string | null; claim_id: string | null; via: string | null }

/**
 * Whether a text with no author directs a run on someone's own machine: Mue's own words do, and its swarms' (which quote
 * what members wrote). What Mue says for a connector (`via`: a mail's failure, say) carries its senders' words: it does not.
 */
export const mueDirects = (m: Writer): boolean => !m.author_id && (m.via === null || m.via === "swarm");

/**
 * Whether a person's own post directs the run of a lineage `owner` owns in a `runs_on: owner` channel (ADR 0020, S1): the
 * owner, someone above them in People, an installation admin or an admin of the channel, each from their own session (no
 * claim, no chat connector).
 */
export function directsOwnerRun(snap: Snapshot, ch: Channel, owner: string | null, m: Writer): boolean {
  if (!m.author_id || m.claim_id || m.via) return false;
  if (m.author_id === owner || (!!owner && manages(snap, m.author_id, owner))) return true;
  return isChannelAdmin(snap, { memberId: m.author_id, sessionKind: "cli" }, ch);
}

/**
 * Whether what `m` wrote directs a run of a person's own agent (ADR 0027) in `ch`, on a lineage `owner` owns: who directs
 * the agent (`directsLead`), and where a grant names the agent (`grantNames`) also whoever may post there, or in a `runs_on: owner` channel
 * whoever directs its runs (`directsOwnerRun`). Mue's own posts direct (`mueDirects`). Judged where a text is read, on current state.
 */
export function directsOwnRun(snap: Snapshot, agentId: string, ch: Channel, owner: string | null, m: Writer): boolean {
  if (!m.author_id) return mueDirects(m);
  if (directsLead(snap, m.author_id, agentId, m.via)) return true;
  if (!grantNames(snap, agentId, ch)) return false;
  if (ch.ops.runs_on === "owner") return directsOwnerRun(snap, ch, owner, m);
  return can(snap, { memberId: m.author_id, sessionKind: m.via ? "connector" : m.claim_id ? "claim" : "system" }, "post", ch);
}

/**
 * Why a run `stagedBy` staged for this agent in `ch` does not reach it, or null: always null but for a person's own agent
 * (ADR 0027), whose compute and claim token are on their machine. Whoever staged it directs the agent (`directsLead`),
 * and the agent works there: its person may claim there themselves, or a `work` or `overflow` grant names it. So nobody
 * else runs work on that machine, and no one reaches through their agent what they may not do. The one rule for staged
 * work, judged on current state wherever it is staged, offered, activated or delivered to; work nobody staged reaches the
 * agent only by a grant that names it (`holds`). `stagedBy` left out: the agent itself, so only where it works counts.
 * Nor does it run there while the channel is rerouted on a prompt by someone who does not direct it (`directsOwnRun`).
 */
export function ownAgentSkips(snap: Snapshot, agentId: string, ch: Channel, stagedBy: string | null = agentId): string | null {
  const person = ownAgentPerson(snap, agentId);
  if (person === null) return null;
  const at = (id: string) => `@${snap.members.get(id)!.handle}`;
  if (stagedBy === null || !directsLead(snap, stagedBy, agentId)) return `${at(agentId)} is ${at(person)}'s own agent: only ${at(person)} and installation admins give it work`;
  const r = snap.reroutes?.get(ch.id);
  if (r && (r.fields.prompt !== undefined || r.fields.prompt_add !== undefined) && !directsOwnRun(snap, agentId, ch, null, { author_id: r.by, claim_id: null, via: null })) {
    return `${at(agentId)} is ${at(person)}'s own agent: ${ch.path} is rerouted on a prompt by @${snap.members.get(r.by)?.handle ?? r.by}, who does not direct it, so it runs there once that is lifted`;
  }
  if (can(snap, { memberId: person, sessionKind: "system" }, "claim", ch) || grantNames(snap, agentId, ch)) return null;
  return `${at(agentId)} is ${at(person)}'s own agent: it works in ${ch.path} only if ${at(person)} may claim there, or a work or overflow grant names it`;
}

/** Whether a member's role is owner; about a target member, as `isAdmin` (an actor: `ownerActor`). */
export function isOwner(snap: Snapshot, id: string): boolean {
  return snap.members.get(id)?.role === "owner";
}

/**
 * Whether a claim's or a lead session's role is capped to a member's (ADR 0013): its channel (`claimChannel`) is not
 * restricted in `snap`, the snapshot the check reads, so a channel that loses `restricted` caps the next check, and one
 * removed caps too. A lead session with no admitted wake has no channel and is capped. A person's sessions and an
 * agent's other CLI sessions are not.
 */
export function capped(snap: Snapshot, actor: Actor): boolean {
  return (actor.sessionKind === "claim" || !!actor.leadSession) && !snap.channels.get(actor.claimChannel ?? "")?.restricted;
}

/**
 * The actor a project's lead is judged as for a wake on its lead thread in channel `channelId` (ADR 0009, 0013): an
 * agent's lead session in an admitted wake there (`leadSession`, `claimChannel`), capped unless that channel is
 * restricted. What a wake is given, its feed, and whether it may lead there at all are judged with these rights, the
 * ones its wake acts with. A person leads through their own sessions, which are not capped: their member's rights.
 */
export function leadActor(snap: Snapshot, memberId: string, channelId: string): Actor {
  if (snap.members.get(memberId)?.kind !== "agent") return { memberId, sessionKind: "system" };
  return { memberId, sessionKind: "system", leadSession: true, claimChannel: channelId };
}

/**
 * The rank of the role an actor acts with: its member's, or a member's when it is untrusted, capped, or a chat connector
 * posting for a linked outside account (ADR 0016: a chat message never carries an admin's rights); -1 for no member.
 */
function actingRank(snap: Snapshot, actor: Actor): number {
  const m = snap.members.get(actor.memberId);
  if (!m) return -1;
  return actor.untrusted || actor.sessionKind === "connector" || capped(snap, actor) ? ROLE_RANK.member : ROLE_RANK[m.role];
}

/**
 * A member's own session: never a claim, a chat connector posting for a linked outside account (ADR 0016), a lead
 * session or an untrusted actor. Verbs on ownership, lifecycle, secrets and logins take only these.
 */
export function ownSession(actor: Actor): boolean {
  return !actor.untrusted && actor.sessionKind !== "claim" && actor.sessionKind !== "connector" && !actor.leadSession;
}

/** An admin from their own session (`ownSession`). */
export function adminInOwnSession(snap: Snapshot, actor: Actor): boolean {
  return ownSession(actor) && adminActor(snap, actor);
}

/** Whether this actor acts as an installation owner or admin: the one actor-side admin check (never `untrusted` or `capped`). */
export function adminActor(snap: Snapshot, actor: Actor): boolean {
  return actingRank(snap, actor) >= ROLE_RANK.admin;
}

/** Whether this actor acts as an owner (`adminActor`'s limits apply). */
export function ownerActor(snap: Snapshot, actor: Actor): boolean {
  return actingRank(snap, actor) >= ROLE_RANK.owner;
}

/** A capped claim or lead session of an owner or admin member (`capped`): its member's role, which it does not act with here, is what it lacks. */
export function cappedAdmin(snap: Snapshot, actor: Actor): boolean {
  return !actor.untrusted && capped(snap, actor) && isAdmin(snap, actor.memberId);
}

/** Why a lead session's request has no admitted wake (`capped` with no `claimChannel`), as `refuse` words it. */
export function unadmitted(actor: Actor): string {
  return actor.leadWake ? "this request's wake is not admitted" : "this request names no wake";
}

/**
 * The 403 for an actor refused an owner or admin verb. When its role, not its member, is what falls short (a capped
 * claim), it says why, so the agent can ask instead of retrying.
 */
export function refuse(snap: Snapshot, actor: Actor, why: string, ch?: Channel): Problem {
  if (cappedAdmin(snap, actor) && actor.leadSession && !actor.claimChannel) {
    return new Problem(403, "forbidden", `admin rights apply to a lead only in a wake admitted in a restricted channel; ${unadmitted(actor)}`, {
      hint: "This lead session acts as a member here. Act from a lead wake in a restricted lead channel, or ask an admin.",
    });
  }
  if (cappedAdmin(snap, actor)) {
    const ch = snap.channels.get(actor.claimChannel ?? "");
    const lead = !!actor.leadSession;
    return new Problem(403, "forbidden", `admin rights apply only in restricted channels; ${ch ? `#${ch.path}` : lead ? "this wake's channel" : "this claim's channel"} is not restricted`, {
      hint: lead
        ? "This lead wake acts as a member here. Act from a lead wake in a restricted lead channel, or ask an admin."
        : "This claim acts as a member here. Ask an admin, or move the work to a restricted channel.",
    });
  }
  const grant = unusedAdminGrant(snap, actor, ch);
  if (grant) {
    return new Problem(403, "forbidden", `${why}; #${grant.path}'s admin grant does not apply to ${actor.leadSession ? "this lead session" : "a worker claim"} here`, {
      hint: actor.leadSession
        ? "A lead session uses a channel's admin grant only from a wake whose lead channel lets no one but that channel's admins post. Ask a channel admin, or narrow who posts in the lead channel."
        : "A worker claim only runs the step it claimed: outside restricted channels it holds no channel's admin grant. Ask a channel admin.",
    });
  }
  return new Problem(403, "forbidden", why);
}

/**
 * `ch`, when its `admin` grant names this claim's or lead session's member but the cap keeps it from using it
 * (`isChannelAdmin`). For `refuse` to say why.
 */
function unusedAdminGrant(snap: Snapshot, actor: Actor, ch?: Channel): Channel | undefined {
  if (!ch || actor.untrusted || (actor.sessionKind !== "claim" && !actor.leadSession)) return undefined;
  return holds(snap, actor.memberId, "admin", ch) && !isChannelAdmin(snap, actor, ch) ? ch : undefined;
}

/**
 * Whether a member, or an actor, is one of these principals. An actor's `role:` principals count the role it acts with
 * (`adminActor`); a member ID (a target: whom an offer or a grant is about) counts its member's role. `kind:agent` is
 * never a person's own agent (ADR 0027): anyone may have one, and above it in People they would get what it holds.
 */
export function matches(snap: Snapshot, who: string | Actor, principals: readonly string[]): boolean {
  const m = snap.members.get(typeof who === "string" ? who : who.memberId);
  if (!m) return false;
  const rank = typeof who === "string" ? ROLE_RANK[m.role] : actingRank(snap, who);
  for (const p of principals) {
    if (p === "all") return true;
    const [kind, value] = p.split(":") as [string, string];
    if (kind === "member" && m.handle === value) return true;
    if (kind === "team" && (m.teams ?? []).includes(value)) return true;
    if (kind === "kind" && m.kind === value && m.own_agent_of === undefined) return true;
    if (kind === "role" && rank >= ROLE_RANK[value as keyof typeof ROLE_RANK]) return true;
  }
  return false;
}

/**
 * Explicit grant holding, without the admin bypass (used for queues: admins are never offered work unless named). A
 * reroute's agents (ADR 0023) hold `work` in place of the agents its grant names; the people it names keep it. A person's
 * own agent (ADR 0027) takes work only where a grant names it or a team it was put in, never as one of all members, and a
 * reroute brings it in only where its `work` or `overflow` grant does.
 */
export function holds(snap: Snapshot, who: string | Actor, key: GrantKey, ch: Channel): boolean {
  const id = typeof who === "string" ? who : who.memberId;
  const own = (key === "work" || key === "overflow") && ownAgentPerson(snap, id) !== null;
  if (key === "work" && ch.workAgents && snap.members.get(id)?.kind === "agent") {
    return ch.workAgents.includes(id) && (!own || grantNames(snap, id, ch));
  }
  return own ? namedFor(snap, id, key, ch) : matches(snap, who, ch.grants[key]);
}

/** Org structure (ADR 0004): whether `reportId` is anywhere below `managerId`. */
export function manages(snap: Snapshot, managerId: string, reportId: string): boolean {
  return (snap.reports.get(managerId) ?? []).includes(reportId);
}

/**
 * A grant held by the member or by anyone below them (ADR 0004). A manager acts where its reports
 * act, but never inherits `admin` (the elevated path), `work` or `overflow` (offers stay the reports').
 */
function holdsOrManages(snap: Snapshot, actor: Actor, key: Exclude<GrantKey, "admin" | "work" | "overflow">, ch: Channel): boolean {
  return holds(snap, actor, key, ch) || (snap.reports.get(actor.memberId) ?? []).some((r) => holds(snap, r, key, ch));
}

/**
 * An actor administers this channel: as an installation admin (`adminActor`), or by the channel's `admin` grant. A worker
 * claim outside a restricted channel (`capped`) does neither: it only runs the step it claimed (ADR 0013). A lead
 * session uses an admin grant only when everyone who may talk to its wake administers this channel (`leadTrustAdministers`).
 */
export function isChannelAdmin(snap: Snapshot, actor: Actor, ch: Channel): boolean {
  if (adminActor(snap, actor)) return true;
  if (actor.sessionKind === "claim" && capped(snap, actor)) return false;
  if (!holds(snap, actor, "admin", ch)) return false;
  return !actor.leadSession || leadTrustAdministers(snap, actor, ch);
}

/**
 * Whether a lead session's input comes only from admins of `ch` (ADR 0013): its admitted wake's channel lets no one post
 * but installation admins, members `ch`'s admin grant names, and the lead agent itself. A lead channel where every member
 * (`all`, `role:member`) may post never does, whoever the members are. No admitted wake: never.
 */
export function leadTrustAdministers(snap: Snapshot, actor: Actor, ch: Channel): boolean {
  const lc = snap.channels.get(actor.claimChannel ?? "");
  if (!actor.leadSession || !lc) return false;
  if (lc.grants.post.some((p) => p === "all" || p === "role:member")) return false;
  return [...snap.members.values()].every((m) =>
    m.id === actor.memberId || isAdmin(snap, m.id) || holds(snap, m.id, "admin", ch) || !can(snap, { memberId: m.id, sessionKind: "system" }, "post", lc));
}

/**
 * Permission check. Owners and admins hold every key; channel admins every key in their subtree.
 * Managers also hold their reports' read, post, reply and claim (ADR 0004); restricted channels
 * stay admin-only. An untrusted claim never acts as an admin of any kind; a capped claim acts as a
 * member, with the grants that name it (ADR 0013).
 */
export function can(snap: Snapshot, actor: Actor, key: GrantKey, ch: Channel): boolean {
  const m = snap.members.get(actor.memberId);
  if (!m) return false;
  const elevated = !actor.untrusted && isChannelAdmin(snap, actor, ch);
  if (elevated) return true;
  if (ch.restricted) return false;
  // The admin key is `isChannelAdmin`'s, which already answered: a capped claim's grant does not count.
  if (key === "admin") return false;
  if (key === "work" || key === "overflow") return holds(snap, actor, key, ch);
  if (key === "claim") {
    return holdsOrManages(snap, actor, "claim", ch) || holds(snap, actor, "work", ch) || (snap.reports.get(actor.memberId) ?? []).some((id) => holds(snap, id, "work", ch));
  }
  return holdsOrManages(snap, actor, key, ch);
}

export function visible(snap: Snapshot, actor: Actor, ch: Channel): boolean {
  return can(snap, actor, "read", ch);
}

/**
 * Channels a member's queue draws from: explicit `work` holders. An owner or admin agent too (ADR 0013, revising
 * 0013): its claims act as a member's outside restricted channels (`capped`).
 */
export function workChannels(snap: Snapshot, memberId: string): Channel[] {
  return [...snap.channels.values()].filter((ch) => holds(snap, memberId, "work", ch));
}

/**
 * Whether a run override (ADR 0023) may send this channel's work to an agent: it holds `work` or `overflow` there.
 * `overflow` alone never feeds its queue (`workChannels`).
 */
export function overrideReaches(snap: Snapshot, agentId: string, ch: Channel): boolean {
  return snap.members.get(agentId)?.kind === "agent" && (holds(snap, agentId, "work", ch) || holds(snap, agentId, "overflow", ch));
}

/** Rules that apply to a content path: its folders' rules and its own, most general first. */
function rulesFor(snap: Snapshot, repo: string, path: string) {
  return snap.pathRules.filter((r) => r.repo === repo && (r.path.endsWith("/") ? path.startsWith(r.path) : path === r.path));
}

/**
 * R(path): every narrowing rule on the way down must admit the reader;
 * installation admins read everything. Untrusted and capped claims get no admin bypass.
 */
export function canReadPath(snap: Snapshot, actor: Actor, repo: string, path: string): boolean {
  if (!snap.members.has(actor.memberId)) return false;
  if (adminActor(snap, actor)) return true;
  return rulesFor(snap, repo, path).every((r) => !r.read || matches(snap, actor, r.read));
}

/** A project is readable when both of its plan files are (path rules). A lead thread's access is this (ADR 0009). */
export const planReadable = (snap: Snapshot, actor: Actor, slug: string) =>
  canReadPath(snap, actor, "workspace", `projects/${slug}/project.yaml`) && canReadPath(snap, actor, "workspace", `projects/${slug}/tasks.yaml`);

/** Edit: readable, and the most specific rule that sets `edit` admits the writer (default: every member). */
export function canEditPath(snap: Snapshot, actor: Actor, repo: string, path: string): boolean {
  if (!canReadPath(snap, actor, repo, path) || actor.untrusted) return false;
  if (adminActor(snap, actor)) return true;
  const rule = [...rulesFor(snap, repo, path)].reverse().find((r) => r.edit);
  return rule ? matches(snap, actor, rule.edit!) : true;
}

/**
 * A lead's inputs (ADR 0009): `projects/<slug>/project.yaml` and `lead.md`. A lead trusts them by their last
 * writer (I4), so a capped owner's or admin's claim or lead session (`cappedAdmin`), which does not act with its role
 * and whose input may be anyone's who posts in its channel (ADR 0013), never writes them.
 */
export const vouched = (path: string) => /^projects\/[^/]+\/(project\.yaml|lead\.md)$/.test(path);

/** Whether this actor may write a `vouched` file at all, wherever it is (a new project's project.yaml included). */
export const mayVouch = (snap: Snapshot, actor: Actor) => !cappedAdmin(snap, actor);

/**
 * Whether this actor may write workspace document `path`: its edit right (`canEditPath`), and not a vouched file from a
 * capped owner or admin (`mayVouch`). Every write checks exactly this, and whatever offers a write (a lead's notes,
 * `can.edit`) asks it, so the two never disagree. `path` is normalized as a write normalizes it (`safePath`).
 */
export function canWriteDoc(snap: Snapshot, actor: Actor, path: string): boolean {
  return canEditPath(snap, actor, "workspace", path) && (!vouched(path) || mayVouch(snap, actor));
}

/**
 * Whether this actor may write a new file in `folder` (ending in "/") whose name is made at write time (a learning's).
 * `canWriteDoc` for a direct child that no exact-file rule names, so only the rules on its folders count, as they do for
 * the generated name: an exact-file rule on some other name in the folder never changes the answer.
 */
export function canCreateDocIn(snap: Snapshot, actor: Actor, folder: string): boolean {
  let name = "new.md";
  while (snap.pathRules.some((r) => r.repo === "workspace" && r.path === folder + name)) name = `_${name}`;
  return canWriteDoc(snap, actor, folder + name);
}

/** Folder prefixes and files this reader may not read, for filtering inside SQL before any limit. */
export function hiddenPaths(snap: Snapshot, actor: Actor, repo: string): { prefixes: string[]; files: string[] } {
  if (adminActor(snap, actor)) return { prefixes: [], files: [] };
  const denied = snap.pathRules.filter((r) => r.repo === repo && r.read && !matches(snap, actor, r.read));
  return { prefixes: denied.filter((r) => r.path.endsWith("/")).map((r) => r.path), files: denied.filter((r) => !r.path.endsWith("/")).map((r) => r.path) };
}

/** A full reader sees every path (no narrowing rule hides anything from them). */
export function fullReader(snap: Snapshot, actor: Actor, repo: string): boolean {
  const h = hiddenPaths(snap, actor, repo);
  return !h.prefixes.length && !h.files.length;
}

/** Whether any rule narrows read: then repo-wide history (which names paths) is for admins only. */
export function hasNarrowing(snap: Snapshot, repo: string): boolean {
  return snap.pathRules.some((r) => r.repo === repo && r.read);
}

export function hasCapability(snap: Snapshot, actor: Actor, cap: string): boolean {
  const m = snap.members.get(actor.memberId);
  if (!m || actor.untrusted) return false;
  return adminActor(snap, actor) || (m.capabilities ?? []).includes(cap);
}

/** Why a lead has nowhere to live: neither its project nor the installation names a lead channel. */
export const LEAD_CHANNEL_NEEDED = "a lead needs a lead channel: set lead_channel: in this project.yaml, or leads: in ops/installation.yaml";
/** The same, for the project editor: by role, naming no file. */
export const LEAD_CHANNEL_NEEDED_UI = "A lead needs a lead channel: choose one, or ask an administrator to set the installation's leads channel.";

/**
 * A refused lead assignment: a stable `code`, the CLI's `text` (it may name files and keys to fix) and the project
 * editor's `ui` (by role, naming no file).
 */
export interface LeadRefusal { code: string; text: string; ui: string }

/**
 * Who may make a member a project's lead (ADR 0009), as a refusal or null. Checked when a write creates a project
 * or changes its projected lead or lead channel (who may post there talks to the lead), with the writer and the
 * project's owner as the server holds it (`ownerId`: the stored owner, or on creation the creator or the checked
 * `--owner`); `lead-options` asks it for every member, so the editor offers exactly what the write accepts. `ch` is the
 * project's lead channel (`leadChannel`: its `lead_channel:`, else the installation's `leads:`).
 * - An owner or admin may name any agent. Anyone else names only an agent below them in People (`manager:` lines and
 *   team managers, at any depth; being its steward does not count), and the owner is then they or someone above them.
 * - Only an owner or admin names an owner or admin agent. In any lead channel: its lead session acts with its role only
 *   in a wake admitted in a restricted one, and as a member elsewhere (`capped`), so an unrestricted one needs no rule.
 * - A person's own agent (ADR 0027) leads only that person's projects, whoever writes it.
 * - Every lead, person or agent, may read and post in the lead's channel (a plan reading), an agent as its wakes act
 *   there (`leadActor`): otherwise a person never sees its inbox and an agent never answers. A person lead has no org-chart condition: nothing runs for them.
 */
export function leadAssignment(snap: Snapshot, writer: Actor, decl: { lead: string; ownerId?: string | null | undefined }, ch: Channel | undefined): LeadRefusal | null {
  const leadId = snap.byHandle.get(decl.lead.replace(/^@/, ""));
  const lead = leadId ? snap.members.get(leadId) : undefined;
  if (!leadId || !lead) return { code: "lead_not_member", text: `lead '${decl.lead}' is not a member`, ui: `${decl.lead} is not a member.` };
  if (!ch) return { code: "lead_channel_needed", text: LEAD_CHANNEL_NEEDED, ui: LEAD_CHANNEL_NEEDED_UI };
  const privilegedWriter = adminActor(snap, writer);
  const where = `the lead channel ${ch.path}`;
  if (lead.kind === "agent") {
    if (isWorkerClass(snap, leadId)) return { code: "lead_fleet", text: `@${lead.handle} is a worker class (fleet:): its ephemeral wrappers never run a lead`, ui: `@${lead.handle} is a worker class: its wrappers never run a lead. Choose another agent.` };
    const person = ownAgentPerson(snap, leadId);
    if (person !== null && person !== (decl.ownerId ?? null)) {
      const whose = `@${snap.members.get(person)!.handle}`;
      return { code: "lead_own_agent", text: `@${lead.handle} is ${whose}'s own agent, on their machine: it leads only projects ${whose} owns`, ui: `@${lead.handle} is ${whose}'s own agent: it leads only their projects. Choose another agent.` };
    }
    if (isAdmin(snap, leadId)) {
      if (!privilegedWriter) {
        return { code: "lead_privileged", text: `@${lead.handle} is an owner or admin agent: only an owner or admin makes it a lead`, ui: `@${lead.handle} is an owner or admin agent: only an owner or admin can make it a lead.` };
      }
    } else if (!privilegedWriter) {
      if (!manages(snap, writer.memberId, leadId)) {
        return {
          code: "lead_not_managed", text: `@${lead.handle} is not below you in People (a manager: line or a team you manage): you may make only an agent below you a lead; being its steward does not count`,
          ui: `@${lead.handle} is not below you in People: you can make only an agent you manage a lead. Its manager, an owner or an admin can.`,
        };
      }
      // The owner is the server's (never the file's): a lead you choose carries your will, so it is you or above you.
      const ownerId = decl.ownerId ?? null;
      if (!ownerId || (ownerId !== writer.memberId && !manages(snap, ownerId, writer.memberId))) {
        const named = ownerId ? `@${snap.members.get(ownerId)?.handle ?? ownerId}` : "nobody";
        return {
          code: "lead_owner_not_above", text: `this project's owner (${named}) is neither you nor above you in People: a lead you choose carries your will, so its owner must be you or someone above you (mue project-transfer moves it)`,
          ui: `A lead you choose carries your will, so the project's owner must be you or someone above you in People, not ${named}.`,
        };
      }
    }
  }
  // Judged as its wake acts there (`leadActor`): an owner or admin agent acts as a member in an unrestricted one.
  const self = leadActor(snap, leadId, ch.id);
  if (!can(snap, self, "read", ch) || !can(snap, self, "post", ch)) {
    const asMember = cappedAdmin(snap, self) ? `; its lead acts there as a member (the channel is not restricted), so a \`role:\` grant to admins does not count` : "";
    return {
      code: "lead_cannot_post", text: `@${lead.handle} may not read and post in ${where}${asMember}: a lead talks there (grant it read and post on that channel, or choose another lead)`,
      ui: `@${lead.handle} may not read and post in #${ch.path}, where its lead talks. An admin of that channel can grant it, or choose another lead or channel.`,
    };
  }
  return null;
}

/**
 * Whom an actor may name as a project's owner (ADR 0009, I-3), as a refusal or null: a member, and, unless the actor
 * is an owner or admin (who names anyone), the actor or someone above them in People. `project-new --owner` and
 * `project-transfer` check it; `lead-options` offers exactly these owners.
 */
export function ownerAssignment(snap: Snapshot, writer: Actor, owner: string): LeadRefusal | null {
  const h = owner.replace(/^@/, "");
  const id = snap.byHandle.get(h);
  if (!id) return { code: "owner_not_member", text: `owner '${h}' is not a member`, ui: `@${h} is not a member: choose another owner.` };
  if (adminActor(snap, writer) || id === writer.memberId || manages(snap, id, writer.memberId)) return null;
  const me = snap.members.get(writer.memberId)?.handle ?? writer.memberId;
  return {
    code: "owner_not_above", text: `owner '${h}' is neither you nor above you in People: name yourself (@${me}) or someone above you (an owner or admin names anyone)`,
    ui: `You can name only yourself or someone above you in People as the owner, not @${h}. An administrator can name anyone.`,
  };
}

/** The rule as the CLI and the write path word it (see `leadAssignment`). */
export function leadAssignmentProblem(snap: Snapshot, writer: Actor, decl: { lead: string; ownerId?: string | null | undefined }, ch: Channel | undefined): string | null {
  return leadAssignment(snap, writer, decl, ch)?.text ?? null;
}

/**
 * A thread's live project tags (ADR 0009), as `leadsThread`, `ledBy` and the work filter judge them. Each tag carries
 * its project's lead, the lead thread's current channel and who vouches for the tag: the thread's lineage root author
 * and everyone who tagged the project on this thread or one it came from (`added_by`; inherited and channel-default tags
 * name no one). `trusted` is the thread's own trust; `suspended` lists vouchers suspended now.
 */
export interface ThreadTags {
  trusted: boolean;
  projects: { slug: string; leadId: string | null; leadChannelId: string | null; vouchers: string[] }[];
  suspended: string[];
}

/**
 * Whether a tag is vouched (I4, against tag spoofing): the thread is trusted and every voucher may post in the
 * project's lead channel now, and directs its lead (`directsLead`), so whoever put the work under this project may already
 * talk to its lead. A member who may only read the project cannot tag a thread onto its lead's work.
 */
export function tagVouched(snap: Snapshot, tags: ThreadTags, p: ThreadTags["projects"][number]): boolean {
  const lc = snap.channels.get(p.leadChannelId ?? "");
  return tags.trusted && !!lc && p.vouchers.every((id) => !tags.suspended.includes(id) && directsLead(snap, id, p.leadId) && can(snap, { memberId: id, sessionKind: "system" }, "post", lc));
}

/**
 * The project a thread is led under (ADR 0009): its only live project, with a live lead, on a vouched tag (I12). Null
 * when there is none: no project, several, no live lead, or a tag someone who may not talk to the lead put there. The one
 * rule for who leads a thread (`leadsThread`) and whom its `to: lead` asks reach (`addressee`, `mayAnswer`).
 */
export function ledProject(snap: Snapshot, tags: ThreadTags | undefined): ThreadTags["projects"][number] | null {
  const [p, ...more] = tags?.projects ?? [];
  return p && !more.length && !!p.leadId && snap.members.has(p.leadId) && tagVouched(snap, tags!, p) ? p : null;
}

/**
 * Whether this actor leads thread `th` in channel `ch` (ADR 0009): an agent's lead session in a wake admitted for the
 * thread's led project P (`ledProject`, `leadProject`; never a worker claim, never untrusted), as P's lead, reading the
 * channel and P's plan. Such a lead operates on the thread (cancel, retry, release, waive, rename, priority, and settling
 * where the claim grant names `project:lead`) and overrides its run (`mayOverrideRun`) without the channel's admin grant; nothing else: no repin (not even
 * through retry), configuration, pause, kill switch or other project.
 * A person's own agent (ADR 0027) does to the thread only what its person may: its session is on their machine, so it is
 * theirs. `personMay` judges the verb asked about for that person, by its own rule.
 */
export function leadsThread(snap: Snapshot, actor: Actor, ch: Channel, tags: ThreadTags | undefined, personMay: (person: Actor) => boolean): boolean {
  if (!actor.leadSession || !actor.claimChannel || actor.untrusted || actor.sessionKind === "claim") return false;
  const p = ledProject(snap, tags);
  if (!p || p.slug !== actor.leadProject || p.leadId !== actor.memberId || !can(snap, actor, "read", ch) || !planReadable(snap, actor, p.slug)) return false;
  const person = ownAgentPerson(snap, actor.memberId);
  return person === null || personMay({ memberId: person, sessionKind: "system" });
}

/**
 * Who may override the run of a thread of `ownerId`'s lineage in `ch` (ADR 0023): a channel admin, an operator, the lead
 * of the thread's project (`leadsThread`), or in a `runs_on: owner` channel the lineage's owner in their own session,
 * since it is their agents' compute. Judged when it is set, and for a lineage's again in each successor's channel, with
 * the session it was set from. Never an untrusted actor or a chat connector.
 */
export function mayOverrideRun(snap: Snapshot, actor: Actor, ch: Channel, ownerId: string | null, tags: ThreadTags | undefined): boolean {
  if (actor.untrusted || actor.sessionKind === "connector" || !can(snap, actor, "read", ch)) return false;
  return isChannelAdmin(snap, actor, ch) || hasCapability(snap, actor, "operator") || leadsThread(snap, actor, ch, tags, (p) => mayOverrideRun(snap, p, ch, ownerId, undefined))
    || (ch.ops.runs_on === "owner" && ownerId === actor.memberId && ownSession(actor));
}

/**
 * Who may reroute `ch`, or lift its reroute (ADR 0023), and as what: its admins, and where `ops.reroute: lead` opens it,
 * a project's lead in an admitted wake (of the channel's own `project:`, when it names one). Neither may from a claim or
 * a wake in that same channel, so a run never moves the work it is part of; nor an untrusted actor or a chat connector.
 * Nor a person's own agent (ADR 0027) where its person may not: anyone may have one.
 */
export function mayReroute(snap: Snapshot, actor: Actor, ch: Channel): "admin" | "lead" | null {
  if (actor.untrusted || actor.sessionKind === "connector" || actor.claimChannel === ch.id || !can(snap, actor, "read", ch)) return null;
  if (isChannelAdmin(snap, actor, ch)) return "admin";
  const person = ownAgentPerson(snap, actor.memberId);
  if (person !== null && !isChannelAdmin(snap, { memberId: person, sessionKind: "system" }, ch)) return null;
  return !!actor.leadSession && !!actor.leadProject && opensToLead(ch, actor.leadProject)
    && planReadable(snap, actor, actor.leadProject) ? "lead" : null;
}

/** Whether `ch` lets the lead of `project` reroute it (`ops.reroute: lead`): any project's, unless it names its own. */
export const opensToLead = (ch: Channel, project: string): boolean => ch.ops.reroute === "lead" && (!ch.project || ch.project === project);

/** Whether a channel's claim grant lets a thread's project lead settle there (`project:lead`, `leadsThread`). */
export const leadSettles = (ch: Channel) => ch.grants.claim.includes(PROJECT_LEAD);

/** A work filter rule, normalized: a channel glob, and the lead's member ID when it is lead-scoped. */
function rules(snap: Snapshot, m: Member): { channel: string; leadId?: string }[] | null {
  if (!m.work_filter) return null;
  return m.work_filter.map((r) => {
    if (typeof r === "string") return { channel: r };
    const leadId = r.led_by === undefined ? undefined : snap.byHandle.get(r.led_by.replace(/^@/, "")) ?? "";
    return { channel: r.channel, ...(leadId === undefined ? {} : { leadId }) };
  });
}

/**
 * What an agent's work filter (`work_filter`) admits in a channel: `null` when it has none (everything); else `open`
 * when a plain rule matches the channel's path, and the lead of each lead-scoped rule that matches it (one per rule:
 * each takes threads of its own lead only, `workFilterSkips`).
 */
export function workScope(snap: Snapshot, memberId: string, ch: Channel): { open: boolean; leads: string[] } | null {
  const m = snap.members.get(memberId);
  const rs = m ? rules(snap, m) : null;
  if (!rs) return null;
  const hits = rs.filter((r) => globMatch(r.channel, ch.path));
  return { open: hits.some((r) => r.leadId === undefined), leads: [...new Set(hits.flatMap((r) => (r.leadId ? [r.leadId] : [])))] };
}

/** Whether a work filter can admit any thread of this channel (the channel-level part, for queues and staged runs). */
export const workScopeReaches = (snap: Snapshot, memberId: string, ch: Channel) => {
  const s = workScope(snap, memberId, ch);
  return !s || s.open || s.leads.length > 0;
};

/**
 * Why an agent's work filter skips thread `tags` in `ch`, or null when it admits it. Its rules are taken whole: a
 * lead-scoped rule admits a thread tagged with at least one live project where every such project is led by that rule's
 * `led_by` lead and every tag is vouched (`tagVouched`), so a cross-tagged thread of two leads, another lead's thread or
 * one tagged by someone who may not talk to the lead never reaches a lead's personal worker. Whether it skips never
 * depends on `viewer`; what it says does: a project's slug and lead are named only to a viewer who reads its plan
 * (`planReadable`; none for `null`, when no one reads the text).
 */
export function workFilterSkips(snap: Snapshot, memberId: string, ch: Channel, tags: ThreadTags, viewer: Actor | null): string | null {
  const s = workScope(snap, memberId, ch);
  if (!s || s.open) return null;
  const handle = (id: string | null) => (id ? `@${snap.members.get(id)?.handle ?? id}` : "no lead");
  const shown = (p: ThreadTags["projects"][number]) => !!viewer && planReadable(snap, viewer, p.slug);
  const named = (p: ThreadTags["projects"][number]) => (shown(p) ? `${p.slug} (led by ${handle(p.leadId)})` : "a project you cannot read");
  if (!s.leads.length) return `#${ch.path} matches none of its work_filter rules`;
  const want = s.leads.map(handle).join(" or ");
  if (!tags.projects.length) return `its work_filter takes #${ch.path} threads only for projects led by ${want}, and this thread has no project`;
  if (!s.leads.some((lead) => tags.projects.every((p) => p.leadId === lead))) {
    const off = tags.projects.find((p) => !p.leadId || !s.leads.includes(p.leadId));
    const why = off ? (shown(off) ? named(off) : "with a project led by someone else") : `with projects of different leads: ${tags.projects.map(named).join(", ")}`;
    return `its work_filter takes #${ch.path} threads only for projects led by ${want}, one lead per rule; this one is tagged ${why}`;
  }
  const bad = tags.projects.find((p) => !tagVouched(snap, tags, p));
  if (!bad) return null;
  const which = shown(bad) ? bad.slug : "a project you cannot read";
  return `its tag on ${which} is not vouched: the thread is untrusted, or its root author or a tagger may not talk to ${shown(bad) ? `${bad.slug}'s` : "that project's"} lead`;
}

/**
 * The member an agent's own `manager:` line names (ADR 0020), or null: never a team's manager, never anyone higher up.
 * An agent whose line names no person is a pooled agent (`personalManager` null).
 */
export function directManager(snap: Snapshot, agentId: string): string | null {
  const h = snap.members.get(agentId)?.manager;
  return h ? snap.byHandle.get(h) ?? null : null;
}

/** The person an agent's own `manager:` line names (ADR 0020): its compute and subscription are theirs. Null: a pooled agent. */
export function personalManager(snap: Snapshot, agentId: string): string | null {
  const id = directManager(snap, agentId);
  return id && snap.members.get(id)?.kind === "human" ? id : null;
}

/**
 * Why a `runs_on: owner` channel (ADR 0020) keeps a thread whose lineage `ownerId` owns from this agent, or null when it
 * may take it (and always in a `pool` channel). It takes it when its own `manager:` line names the owner, or it is the
 * owner; a lineage with no owner goes only to pooled agents. Never anyone further below the owner in People: that would
 * spend a report's subscription on its manager's work. Staged runs (`run_for`) are exempt: callers skip them.
 */
export function runsOnSkips(snap: Snapshot, agentId: string, ch: Channel, ownerId: string | null): string | null {
  if (ch.ops.runs_on !== "owner") return null;
  const at = (id: string) => `@${snap.members.get(id)?.handle ?? id}`;
  if (ownerId === null) {
    const mine = personalManager(snap, agentId);
    return mine ? `#${ch.path} runs on the lineage owner's agents; this lineage has no owner, so only pooled agents take it, and ${at(agentId)} is ${at(mine)}'s` : null;
  }
  if (agentId === ownerId || directManager(snap, agentId) === ownerId) return null;
  return `#${ch.path} runs on the lineage owner's agents; this lineage is ${at(ownerId)}'s`;
}

/** The agents a `runs_on: owner` channel offers a lineage of `ownerId` (ADR 0020), among the channel's `work` holders, and for a thread with a run override (`overridden`, ADR 0023) its `overflow` ones. */
export function ownerAgents(snap: Snapshot, ch: Channel, ownerId: string | null, overridden: boolean): string[] {
  return [...snap.members.values()].filter((m) => m.kind === "agent" && (holds(snap, m.id, "work", ch) || (overridden && overrideReaches(snap, m.id, ch))) && !runsOnSkips(snap, m.id, ch, ownerId)).map((m) => m.id);
}
