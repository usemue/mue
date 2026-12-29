// People: members are configuration (drafts on people/), credentials and
// suspension are live DB state. Invites, suspension, sessions and a member's audit history.
import { isMap, isScalar, isSeq, parse as parseYaml, parseDocument, stringify as toYaml, visit } from "yaml";
import { adminActor, admissionOf, can, ownAgentOf, ownerActor, ownSession, refuse, type Actor } from "../domain/access.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound } from "../domain/problem.ts";
import { endMemberWork } from "./work.ts";
import { issueTicketAs } from "./auth.ts";
import { cliOnboarding, hostOnboarding } from "./install.ts";
import { GRANT_KEYS } from "../schema/config.ts";
import { active, activeFor, applyChanges, stillActs, createDraft, mayApply, mergeDraft, snapshotFor, validateBundle, type Changes } from "./config.ts";
import type { Snapshot } from "../domain/config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { cappedLeads } from "./leadlane.ts";

/**
 * Add a member by draft, then return a person's login link or an agent's CLI and wrapper setup. Those are tickets, so
 * they come only from a member's own session (`ownSession`, decided before the member is added, as `issueTicketAs`
 * decides it): a claim or lead session's invite adds the member with none, and an admin issues them later.
 */
export async function invite(ctx: Ctx, actor: Actor, input: { handle: string; name: string; kind?: "human" | "agent"; role?: "member" | "admin" | "owner"; teams?: string[] }) {
  const snap = await activeFor(ctx, actor);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins invite people");
  if (actor.sessionKind === "claim" && (input.role ?? "member") !== "member") throw forbidden("a claim invites members only; admins and owners are invited by a person or an admin session");
  const role = input.role ?? "member";
  if (role === "owner" && !ownerActor(snap, actor)) throw refuse(snap, actor, "only owners invite owners");
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(input.handle)) throw invalid("bad_handle", "handles are lower-case letters, digits and dashes");
  if (snap.byHandle.has(input.handle)) throw conflict("handle_taken", `@${input.handle} already exists`);
  const id = newId("mb");
  const kind = input.kind ?? "human";
  const file = toYaml({ id, name: input.name || input.handle, kind, role, teams: input.teams ?? [kind === "agent" ? "agents" : "people"], ...(kind === "agent" ? { steward: snap.members.get(actor.memberId)!.handle } : {}) });
  const tickets = ownSession(actor);
  const d = await createDraft(ctx, actor, { [`people/members/${input.handle}.yaml`]: file }, `Invite @${input.handle}`);
  await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash);
  if (!tickets) return { member_id: id, handle: input.handle, kind, url: null, cli: null, host: null };
  if (kind === "agent") {
    // An agent is always a member plus its wrapper (ADR 0002): both tickets come together.
    const t = await issueTicketAs(ctx, actor, "cli-login", input.handle);
    const cli = { ...t, ...cliOnboarding(ctx.publicUrl, t.ticket) };
    const h = await issueTicketAs(ctx, actor, "host", input.handle);
    const host = { ...h, ...hostOnboarding(ctx.publicUrl, input.handle, h.ticket) };
    return { member_id: id, handle: input.handle, kind, url: cli.install_url, cli, host };
  }
  const t = await issueTicketAs(ctx, actor, "login", input.handle, "7 days");
  return { member_id: id, handle: input.handle, kind, url: `${ctx.publicUrl}/login?t=${t.ticket}`, cli: null, host: null };
}

/**
 * Suspension acts at once (live DB state): sessions revoked, live claims ended by the sweeper's fence. Its authority
 * and the last-owner check are decided in its transaction against the configuration read under the shared guard, so a
 * role change merged meanwhile (exclusive guard) is either seen here or sees this suspension.
 */
export async function suspend(ctx: Ctx, actor: Actor, handle: string, on: boolean) {
  const snap = await activeFor(ctx, actor);
  const id = snap.byHandle.get(handle);
  if (!id) throw notFound("member");
  maySuspend(snap, actor, id); // an early refusal; the check in the transaction decides
  if (id === actor.memberId) throw invalid("self", "you cannot suspend yourself");
  await tx(ctx.sql, async (t) => {
    const cur = await active(ctx, t, true, admissionOf(actor));
    if (!cur.members.has(id)) throw notFound("member");
    maySuspend(cur, actor, id);
    // A person's own agent (ADR 0027) holds its login on their machine, so it goes with them.
    const own = ownAgentOf(cur, id)?.id ?? null;
    if (on) {
      await keepAnOwner(t, cur, id, "the last enabled owner cannot be suspended");
      await suspendIn(ctx, t, cur, actor.memberId, id);
      if (own) await suspendIn(ctx, t, cur, actor.memberId, own);
    } else {
      // Their own agent comes back with them only if it went with them (the same instant), not one suspended by itself.
      const back = await t<{ id: string }[]>`
        update members m set disabled_at = null from members p where p.id = ${id} and (m.id = p.id or (m.id = ${own} and m.disabled_at = p.disabled_at)) returning m.id`;
      for (const m of back) await emit(t, { kind: "member.restored", actor_id: actor.memberId, payload: { member_id: m.id } });
    }
  });
  return { member_id: id, suspended: on };
}

function maySuspend(snap: Snapshot, actor: Actor, id: string): void {
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins suspend members");
  if (snap.members.get(id)?.role === "owner" && !ownerActor(snap, actor)) throw refuse(snap, actor, "only owners suspend owners");
}

/**
 * In `t`: lock the enabled owner rows (by id, so owner-affecting changes take them in one order) and refuse if `id` is
 * an owner of `snap` and no other enabled owner remains. Suspension, removal and demotion all keep one. `snap` must be
 * read in `t` under the configuration guard (shared for a suspension, exclusive for a merge): the rows hold who is
 * enabled, the configuration holds who is an owner, and the guard keeps roles from moving until `t` commits.
 */
async function keepAnOwner(t: Tx, snap: Snapshot, id: string, why: string): Promise<void> {
  const owners = [...snap.members.values()].filter((m) => m.role === "owner").map((m) => m.id);
  const live = await t<{ id: string }[]>`select id from members where id = any(${owners}) and disabled_at is null order by id for update`;
  if (owners.includes(id) && !live.some((m) => m.id !== id)) throw conflict("last_owner", why);
}

/**
 * Suspend `id` in `t`: disabled, sessions and passkeys revoked (a passkey planted on a compromised account must not
 * sign in again once the member is restored: a restored person signs in with a new login link), and its work ended (`endMemberWork`): live claims end now (their
 * threads go back to the queue) and its ephemeral wrappers are pruned (ADR 0014): they never come back, while its
 * permanent wrapper serves it again once restored.
 */
export async function suspendIn(ctx: Ctx, t: Tx, snap: Snapshot, actorId: string | null, id: string): Promise<void> {
  await t`update members set disabled_at = now() where id = ${id} and disabled_at is null`;
  await t`update sessions set revoked_at = now() where member_id = ${id} and revoked_at is null`;
  await t`update passkeys set revoked_at = now() where member_id = ${id} and revoked_at is null`;
  await endMemberWork(ctx, t, snap, actorId, id, "suspended");
  await emit(t, { kind: "member.suspended", actor_id: actorId, payload: { member_id: id } });
}

/**
 * Remove a member for good: one applied draft deletes their people files, drops `member:<handle>`
 * from every grant and hands stewardship of their agents to the remover; their own agent (ADR 0027) is removed with them. In the merge's transaction, before
 * activation: the enabled owner rows are locked (as suspend does) and the last enabled owner is refused. Activation
 * then does what any draft removing a member does: disables them, revokes their sessions, ends their live claims and
 * prunes their ephemeral wrappers (`endMemberWork`); re-adding never revives them.
 * Nothing happens unless the merge applies: a refused remove (a lead's admission ended, ADR 0009; the last enabled
 * owner) changes nothing.
 */
export async function remove(ctx: Ctx, actor: Actor, handle: string) {
  const snap = await activeFor(ctx, actor);
  const id = snap.byHandle.get(handle);
  if (!id) throw notFound("member");
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins remove members");
  if (snap.members.get(id)?.role === "owner" && !ownerActor(snap, actor)) throw refuse(snap, actor, "only owners remove owners");
  if (id === actor.memberId) throw invalid("self", "you cannot remove yourself");
  const me = snap.members.get(actor.memberId)!.handle;
  const own = ownAgentOf(snap, id);
  const gone = [handle, ...(own ? [own.handle] : [])];
  const changes: Changes = {};
  for (const h of gone) {
    changes[`people/members/${h}.yaml`] = null;
    if (snap.files[`people/attention/${h}.yaml`] !== undefined) changes[`people/attention/${h}.yaml`] = null;
  }
  for (const [path, text] of Object.entries(snap.files)) {
    if (!path.startsWith("channels/") || !path.endsWith(".yaml")) continue;
    const out = gone.reduce((x, h) => withoutGrant(x, `member:${h}`), text);
    if (out !== text) changes[path] = out;
  }
  // An agent that writes in Rolodex (ADR 0024) comes off that list.
  if (snap.contacts.agents.some((h) => gone.includes(h))) {
    const path = "taxonomy/tags.yaml", doc = parseDocument(snap.files[path]!);
    doc.setIn(["contacts", "agents"], snap.contacts.agents.filter((h) => !gone.includes(h)));
    changes[path] = doc.toString();
  }
  // Database roles, hidden-field reveals and reviewers (ADR 0012) drop them too.
  for (const [path, text] of Object.entries(snap.files)) {
    if (!path.startsWith("databases/")) continue;
    const out = gone.reduce((x, h) => withoutPrincipal(x, `member:${h}`), text);
    if (out !== text) changes[path] = out;
  }
  for (const m of snap.members.values()) {
    const path = `people/members/${m.handle}.yaml`;
    if (m.id === id || m.id === own?.id) continue;
    let text = snap.files[path]!;
    if (m.steward && gone.includes(m.steward)) text = text.replace(/^steward:.*$/m, `steward: ${me}`);
    // Their direct reports move up to their manager, or out of the tree.
    if (m.manager && gone.includes(m.manager)) {
      const up = snap.members.get(id)!.manager;
      const doc = parseDocument(text);
      if (up) doc.set("manager", up);
      else doc.delete("manager");
      text = doc.toString();
    }
    // A work filter's rules led by them go (ADR 0009); the others stay as they are. A filter left with no rule stays,
    // empty, so it matches nothing: removing a member never widens what an agent is offered.
    const led = (r: unknown) => typeof r === "object" && r !== null && gone.includes(String((r as { led_by?: unknown }).led_by ?? "").replace(/^@/, ""));
    if (m.work_filter?.some(led)) {
      const doc = parseDocument(text);
      doc.set("work_filter", (doc.toJS() as { work_filter: unknown[] }).work_filter.filter((r) => !led(r)));
      text = doc.toString();
    }
    if (text !== snap.files[path]) changes[path] = text;
  }
  // The teams they managed move up to their manager too, or lose their manager (ADR 0005).
  const teamsPath = "people/teams.yaml";
  if ([...snap.teams.values()].some((t) => t.manager === handle)) {
    const doc = parseDocument(snap.files[teamsPath]!);
    const up = snap.members.get(id)!.manager;
    for (const [name, t] of snap.teams) {
      if (t.manager !== handle) continue;
      if (up) doc.setIn(["teams", name, "manager"], up);
      else doc.deleteIn(["teams", name, "manager"]);
    }
    changes[teamsPath] = doc.toString();
  }
  // Refuse before drafting: the handover may move an owner, which needs an owner (ADR 0005).
  const auth = mayApply(snap, validateBundle(applyChanges(snap.files, changes), { prior: snap, reader: { snap, actor, changes } }), actor, changes);
  if (!auth.ok) throw forbidden(auth.why);
  // An owner goes only while another owner is still enabled, as a suspension requires. This early refusal saves a
  // draft; the locked check in the merge decides.
  const LAST = "the last enabled owner cannot be removed";
  const others = [...snap.members.values()].filter((m) => m.role === "owner" && m.id !== id).map((m) => m.id);
  if (snap.members.get(id)?.role === "owner" && !(await ctx.sql`select 1 from members where id = any(${others}) and disabled_at is null`).length) {
    throw conflict("last_owner", LAST);
  }
  const d = await createDraft(ctx, actor, changes, `Remove ${gone.map((h) => `@${h}`).join(" and ")}`);
  // Activation also takes off runs staged for them (ADR 0004). A suspension keeps them.
  const { rev } = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash, async (t, cur) => keepAnOwner(t, cur, id, LAST));
  return { member_id: id, handle, rev };
}

/**
 * Set who a member reports to (ADR 0004): one applied draft on their people file, so the compiler's
 * unknown-handle and cycle checks decide. `null` takes the line out.
 */
export async function setManager(ctx: Ctx, actor: Actor, handle: string, manager: string | null) {
  const snap = await activeFor(ctx, actor);
  if (!snap.byHandle.has(handle)) throw notFound("member");
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins set the org structure");
  const target = manager?.replace(/^@/, "") ?? null;
  if (target !== null && !snap.byHandle.has(target)) throw invalid("unknown_manager", `no member @${target}`);
  const path = `people/members/${handle}.yaml`;
  const doc = parseDocument(snap.files[path]!);
  if (target === null) doc.delete("manager");
  else doc.set("manager", target);
  const text = doc.toString();
  if (text === snap.files[path]) return { handle, manager: target, rev: snap.rev };
  const d = await createDraft(ctx, actor, { [path]: text }, target ? `@${handle} reports to @${target}` : `@${handle} reports to nobody`);
  const { rev } = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash);
  return { handle, manager: target, rev };
}

/**
 * Set a team's manager (ADR 0005): everyone in the team counts as below them. One applied draft on
 * people/teams.yaml, so the compiler's unknown-handle and cycle checks decide. `null` takes it out.
 */
export async function setTeamManager(ctx: Ctx, actor: Actor, team: string, manager: string | null) {
  const snap = await activeFor(ctx, actor);
  if (!snap.teams.has(team)) throw notFound("team");
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins set the org structure");
  const target = manager?.replace(/^@/, "") ?? null;
  if (target !== null && !snap.byHandle.has(target)) throw invalid("unknown_manager", `no member @${target}`);
  const path = "people/teams.yaml";
  const doc = parseDocument(snap.files[path]!);
  if (target === null) doc.deleteIn(["teams", team, "manager"]);
  else doc.setIn(["teams", team, "manager"], target);
  const text = doc.toString();
  if (text === snap.files[path]) return { team, manager: target, rev: snap.rev };
  const d = await createDraft(ctx, actor, { [path]: text }, target ? `Team ${team} reports to @${target}` : `Team ${team} reports to nobody`);
  const { rev } = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash);
  return { team, manager: target, rev };
}

const LAST_ROLE = "the last enabled owner cannot stop being an owner";

/**
 * Change a member's role: one applied draft on their people file. Owner changes (to or from owner)
 * need an owner and the compiler keeps at least one owner (mayApply, compile); demoting an owner keeps one enabled,
 * checked in the merge with the configuration held exclusively and the owner rows locked. A suspension checks under
 * the shared guard, so the two serialize: whichever commits second sees the first. A claim never changes
 * roles: an agent at work does not promote or demote anyone.
 */
export async function setRole(ctx: Ctx, actor: Actor, handle: string, role: "member" | "admin" | "owner") {
  const snap = await activeFor(ctx, actor);
  const id = snap.byHandle.get(handle);
  if (!id) throw notFound("member");
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins change roles");
  if (actor.sessionKind === "claim") throw forbidden("roles are changed by a person or an admin session, not a claim");
  if (!["member", "admin", "owner"].includes(role)) throw invalid("bad_role", "a role is member, admin or owner");
  const before = snap.members.get(id)!.role;
  if (before === role) return { handle, role, rev: snap.rev };
  if (before === "owner") {
    if (!ownerActor(snap, actor)) throw refuse(snap, actor, "owner changes need an owner");
    // As suspend: keep at least one enabled owner. An early refusal; the locked check in the merge decides.
    const others = [...snap.members.values()].filter((m) => m.role === "owner" && m.id !== id).map((m) => m.id);
    const [live] = await ctx.sql<{ n: number }[]>`select count(*)::int n from members where id = any(${others}) and disabled_at is null`;
    if (!live?.n) throw conflict("last_owner", LAST_ROLE);
  }
  const path = `people/members/${handle}.yaml`;
  const doc = parseDocument(snap.files[path]!);
  doc.set("role", role);
  const d = await createDraft(ctx, actor, { [path]: doc.toString({ flowCollectionPadding: false }) }, `@${handle} is now ${role === "admin" ? "an admin" : `a ${role}`}`);
  const merged = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash,
    before === "owner" ? (t, cur) => keepAnOwner(t, cur, id, LAST_ROLE) : undefined);
  const rev = merged.rev;
  // The leads where this agent now acts as a member, said while it is true, and
  // the merge's own warnings. Against the revision this change made, not whatever is active by now, and only where the
  // actor may read (I1).
  const made = await snapshotFor(ctx, rev);
  const leads = (await cappedLeads(ctx.sql, made, id)).filter((w) => can(made, actor, "read", w.ch)).map((w) => w.text);
  const warnings = [...new Set([...(merged.warnings ?? []), ...leads])];
  return { handle, role, rev, ...(warnings.length ? { warnings } : {}) };
}

const TEAMS = "people/teams.yaml";

function teamsDoc(snap: { files: Record<string, string> }) {
  return parseDocument(snap.files[TEAMS] ?? "teams: {}\n");
}

/** Create a team (admins): one applied draft adding it to people/teams.yaml. */
export async function createTeam(ctx: Ctx, actor: Actor, name: string, title?: string) {
  const snap = await activeFor(ctx, actor);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins manage teams");
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw invalid("bad_team", "team names are lower-case letters, digits and dashes");
  if (snap.teams.has(name)) throw conflict("team_taken", `team ${name} already exists`);
  const doc = teamsDoc(snap);
  doc.setIn(["teams", name], doc.createNode({ title: title?.trim() || name }, { flow: true }));
  const d = await createDraft(ctx, actor, { [TEAMS]: doc.toString() }, `Create team ${name}`);
  const { rev } = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash);
  return { team: name, rev };
}

/** Rename a team's title (admins). Its name stays: grants and member files refer to it. */
export async function renameTeam(ctx: Ctx, actor: Actor, name: string, title: string) {
  const snap = await activeFor(ctx, actor);
  if (!snap.teams.has(name)) throw notFound("team");
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins manage teams");
  if (!title.trim()) throw invalid("bad_title", "a team needs a title");
  const doc = teamsDoc(snap);
  doc.setIn(["teams", name, "title"], title.trim());
  const text = doc.toString();
  if (text === snap.files[TEAMS]) return { team: name, rev: snap.rev };
  const d = await createDraft(ctx, actor, { [TEAMS]: text }, `Rename team ${name} to “${title.trim()}”`);
  const { rev } = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash);
  return { team: name, rev };
}

/** A member file's text with a team added to or taken out of its `teams:` list, the rest as written. */
function withTeam(text: string, team: string, on: boolean): string {
  const doc = parseDocument(text);
  const list = doc.get("teams", true);
  const named = (x: unknown) => isScalar(x) && x.value === team;
  if (!isSeq(list)) {
    if (!on) return text;
    doc.set("teams", doc.createNode([team], { flow: true }));
  } else if (on !== list.items.some(named)) {
    if (on) list.add(doc.createNode(team));
    else list.items = list.items.filter((x) => !named(x));
  } else return text;
  // Member files write lists as `[a, b]`.
  return doc.toString({ flowCollectionPadding: false });
}

/**
 * Add members to a team and take others out (admins): one applied draft on their people files.
 * Joining a team that has a manager puts the member below that manager (ADR 0005), so moving an
 * owner this way needs an owner (mayApply).
 */
export async function setTeamMembers(ctx: Ctx, actor: Actor, team: string, change: { add?: string[]; remove?: string[] }) {
  const snap = await activeFor(ctx, actor);
  if (!snap.teams.has(team)) throw notFound("team");
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins manage teams");
  const changes: Changes = {};
  for (const [list, on] of [[change.add ?? [], true], [change.remove ?? [], false]] as const) {
    for (const raw of list) {
      const handle = raw.replace(/^@/, "");
      if (!snap.byHandle.has(handle)) throw invalid("unknown_member", `no member @${handle}`);
      const path = `people/members/${handle}.yaml`;
      const text = withTeam(changes[path] ?? snap.files[path]!, team, on);
      if (text !== snap.files[path]) changes[path] = text;
      else delete changes[path];
    }
  }
  if (!Object.keys(changes).length) return { team, rev: snap.rev };
  const d = await createDraft(ctx, actor, changes, `Change who is in team ${team}`);
  const { rev } = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash);
  return { team, rev };
}

/**
 * Delete a team (admins): one applied draft that drops it from people/teams.yaml, from every member's
 * `teams:` and every channel grant naming `team:<name>`. Refused while secrets.yaml or
 * taxonomy/tags.yaml names it: a team made later under the same name would inherit that access.
 */
export async function deleteTeam(ctx: Ctx, actor: Actor, team: string) {
  const snap = await activeFor(ctx, actor);
  if (!snap.teams.has(team)) throw notFound("team");
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins manage teams");
  for (const path of ["secrets.yaml", "taxonomy/tags.yaml", ...Object.keys(snap.files).filter((p) => p.startsWith("databases/"))]) {
    if (new RegExp(`team:${team}(?![a-z0-9-])`).test(snap.files[path] ?? "")) throw conflict("team_in_use", `${path} grants team:${team}; take it out there first`);
  }
  const doc = teamsDoc(snap);
  doc.deleteIn(["teams", team]);
  const changes: Changes = { [TEAMS]: doc.toString() };
  for (const m of snap.members.values()) {
    const path = `people/members/${m.handle}.yaml`;
    if (!(m.teams ?? []).includes(team)) continue;
    changes[path] = withTeam(snap.files[path]!, team, false);
  }
  for (const [path, text] of Object.entries(snap.files)) {
    if (!path.startsWith("channels/") || !path.endsWith(".yaml")) continue;
    const out = withoutGrant(text, `team:${team}`);
    if (out !== text) changes[path] = out;
  }
  const d = await createDraft(ctx, actor, changes, `Delete team ${team}`);
  const { rev } = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash);
  return { team, rev };
}

/** A channel file's text without one grant principal, cut out of the source so the rest stays as written. */
/** Every list item equal to `principal`, anywhere in the file (a database file's members, reveal and review lists). */
export function withoutPrincipal(text: string, principal: string): string {
  const doc = parseDocument(text);
  let changed = false;
  visit(doc, {
    Seq(_key, node) {
      const before = node.items.length;
      node.items = node.items.filter((x) => !(isScalar(x) && x.value === principal));
      if (node.items.length !== before) changed = true;
    },
  });
  return changed ? doc.toString() : text;
}

export function withoutGrant(text: string, principal: string): string {
  const doc = parseDocument(text);
  const cuts: [number, number, string?][] = [];
  const grants = doc.getIn(["access", "grants"], true);
  for (const key of GRANT_KEYS) {
    const list = doc.getIn(["access", "grants", key], true);
    if (!isSeq(list)) continue;
    const keyNode = isMap(grants) ? grants.items.find((p) => isScalar(p.key) && p.key.value === key)?.key : undefined;
    const last = list.items.at(-1);
    if (!list.flow && isScalar(keyNode) && keyNode.range && isScalar(last) && last.range && list.items.every((x) => isScalar(x) && x.value === principal)) {
      // Every line goes: leave `key: []`, as a bare `key:` is null, which the schema refuses.
      const end = text.indexOf("\n", last.range[1]);
      cuts.push([keyNode.range[1], end < 0 ? text.length : end, ": []"]);
      continue;
    }
    list.items.forEach((x, i) => {
      if (!isScalar(x) || x.value !== principal || !x.range) return;
      if (list.flow) {
        // The item and one separating comma: up to the next item, or back from the previous one.
        const next = list.items[i + 1], prev = list.items[i - 1];
        if (isScalar(next) && next.range) cuts.push([x.range[0], next.range[0]]);
        else if (isScalar(prev) && prev.range) cuts.push([prev.range[1], x.range[1]]);
        else cuts.push([x.range[0], x.range[1]]);
      } else {
        // The whole `- principal` line.
        const start = text.lastIndexOf("\n", x.range[0]) + 1;
        const end = text.indexOf("\n", x.range[1]);
        cuts.push([start, end < 0 ? text.length : end + 1]);
      }
    });
  }
  return cuts.sort((p, q) => q[0] - p[0]).reduce((t, [a, b, put = ""]) => t.slice(0, a) + put + t.slice(b), text);
}

export async function sessions(ctx: Ctx, actor: Actor) {
  return ctx.sql`select id, kind, device, created_at, last_seen_at, expires_at from sessions
                 where member_id = ${actor.memberId} and revoked_at is null and expires_at > now() and kind <> 'claim'
                 order by coalesce(last_seen_at, created_at) desc limit 50`;
}

export async function revokeSession(ctx: Ctx, actor: Actor, id: string) {
  const snap = await activeFor(ctx, actor);
  const [s] = await ctx.sql<{ member_id: string }[]>`select member_id from sessions where id = ${id} and revoked_at is null`;
  if (!s) throw notFound("session");
  if (s.member_id !== actor.memberId) {
    if (!adminActor(snap, actor)) throw notFound("session");
    if (snap.members.get(s.member_id)?.role === "owner" && !ownerActor(snap, actor)) throw refuse(snap, actor, "only owners revoke owners' sessions");
  }
  await tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    await t`update sessions set revoked_at = now() where id = ${id}`;
    await emit(t, { kind: "session.revoked", actor_id: actor.memberId, payload: { session_id: id, member_id: s.member_id } });
  });
}

/** The `id` of a people file's YAML (any valid spelling: quoted key, flow mapping), or "" when it has none. */
function idIn(text: string): string {
  try {
    const id = (parseYaml(text) as { id?: unknown } | null)?.id;
    return typeof id === "string" ? id : "";
  } catch {
    return "";
  }
}

/** A member's history: every configuration revision that changed their people file. */
export async function auditMember(ctx: Ctx, actor: Actor, handle: string) {
  const snap = await active(ctx);
  if (handle !== snap.members.get(actor.memberId)?.handle && !adminActor(snap, actor)) throw refuse(snap, actor, "admins see other members' history");
  const path = `people/members/${handle}.yaml`;
  const rows = await ctx.sql<{ number: string; id: string; actor_id: string | null; requested_by: string | null; created_at: Date; text: string | null; prev: string | null }[]>`
    select number, id, actor_id, requested_by, created_at, text, prev from (
      select number, id, actor_id, requested_by, created_at, files->>${path} text, lag(files->>${path}) over (order by number) prev from config_revisions) x
    where text is distinct from prev order by number`;
  // A removed member is not in the snapshot: their ID is in the last revision that had their file.
  const lastText = rows.findLast((r) => r.text !== null)?.text ?? "";
  const memberId = snap.byHandle.get(handle) ?? idIn(lastText);
  const suspension = await ctx.sql`select kind, created_at, actor_id from events
    where kind in ('member.suspended','member.restored') and payload->>'member_id' = ${memberId} order by id`;
  return {
    path,
    changes: rows.map((r) => ({ rev: `r${r.number}`, id: r.id, by: r.actor_id ? snap.members.get(r.actor_id)?.handle ?? r.actor_id : r.requested_by ? "mue" : "setup", for: r.requested_by && (snap.members.get(r.requested_by)?.handle ?? r.requested_by), at: r.created_at, change: r.prev === null ? "added" : r.text === null ? "removed" : "changed", text: r.text })),
    suspensions: suspension,
  };
}
