// Project tags (ADR 0009): a thread carries any number of projects. New threads take their parent's tags and
// their channel's `project:` default (createThread); a task's thread is tagged with its project (startTask).
// Tagging needs read on the thread and on the project's plan files, and never comes from an untrusted claim.
import { admissionOf, planReadable, visible, type Actor, type ThreadTags } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { conflict, forbidden, notFound } from "../domain/problem.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { channelOf, getThread, notTaggable } from "./work.ts";

/** Add (or, with `remove`, take off) a project tag. Idempotent; an event only when something changed. */
export async function tagThread(ctx: Ctx, actor: Actor, threadId: string, slug: string, remove = false): Promise<{ projects: string[] }> {
  if (actor.untrusted) throw forbidden("an untrusted claim cannot tag threads");
  return tx(ctx.sql, async (t) => {
    // The shared config guard before the row lock, as on every guarded write: a revoke that commits first is seen here.
    const snap = await active(ctx, t, true, admissionOf(actor));
    const th = await getThread(t, threadId, true);
    channelOf(snap, actor, th);
    // A lead thread is the project's own (ADR 0009), never one of its tagged threads.
    if (th.lead_of) throw conflict("lead_thread", "a lead thread is not tagged: it belongs to its project");
    const [p] = planReadable(snap, actor, slug)
      ? await t<{ id: string; paused: boolean; concluded_at: Date | null }[]>`select id, paused, concluded_at from projects where repo = 'workspace' and slug = ${slug}`
      : [];
    if (!p) throw notFound("project");
    if (remove) {
      const gone = await t`delete from thread_projects where thread_id = ${th.id} and project_id = ${p.id} returning 1`;
      if (gone.length) await emit(t, { kind: "thread.untagged", thread_id: th.id, lineage_id: th.lineage_id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { project_id: p.id } });
    } else {
      if (p.paused) throw notTaggable(slug, p);
      const added = await t`insert into thread_projects (thread_id, project_id, added_by) values (${th.id}, ${p.id}, ${actor.memberId})
                            on conflict do nothing returning 1`;
      if (added.length) await emit(t, { kind: "thread.tagged", thread_id: th.id, lineage_id: th.lineage_id, channel_id: th.channel_id, actor_id: actor.memberId, payload: { project_id: p.id } });
    }
    return { projects: (await threadProjects(t, snap, actor, th.id)).map((x) => x.slug) };
  });
}

/**
 * A thread's live project tags with who vouches for each (`ThreadTags`, ADR 0009): what `leadsThread` and the work filter
 * judge. The vouchers are the lineage root's author and every member who tagged that project on this thread or on one
 * it came from (its parents, across new lineages), since an inherited tag names no one.
 */
export async function threadTags(q: Tx | Sql, threadId: string): Promise<ThreadTags> {
  const rows = await q<{ slug: string; lead_id: string | null; lead_channel_id: string | null; trust: string; root_author: string | null; taggers: string[] }[]>`
    with recursive up(id, parent_id) as (
      select id, parent_id from threads where id = ${threadId}
      union select t.id, t.parent_id from threads t join up on t.id = up.parent_id)
    select p.slug, p.lead_id, lt.channel_id lead_channel_id, th.trust, r.author_id root_author,
           array(select distinct x.added_by from thread_projects x where x.project_id = p.id and x.added_by is not null
                 and x.thread_id in (select id from up)) taggers
    from threads th join threads r on r.id = th.lineage_id
    join thread_projects tp on tp.thread_id = th.id join projects p on p.id = tp.project_id and not p.paused
    left join threads lt on lt.id = p.lead_thread_id
    where th.id = ${threadId} order by p.slug`;
  const [th] = rows.length ? [rows[0]!] : await q<{ trust: string }[]>`select trust from threads where id = ${threadId}`;
  const projects = rows.map((r) => ({
    slug: r.slug, leadId: r.lead_id, leadChannelId: r.lead_channel_id, vouchers: [...new Set([...(r.root_author ? [r.root_author] : []), ...r.taggers])],
  }));
  const ids = [...new Set(projects.flatMap((p) => p.vouchers))];
  const suspended = ids.length ? (await q<{ id: string }[]>`select id from members where id = any(${ids}) and disabled_at is not null`).map((r) => r.id) : [];
  return { trusted: th?.trust === "trusted", projects, suspended };
}

/** A thread's tags the viewer can read (a hidden project is missing, not forbidden). */
export async function threadProjects(q: Tx | Sql, snap: Snapshot, actor: Actor, threadId: string): Promise<{ slug: string; title: string; paused: boolean; concluded: boolean; retired: boolean }[]> {
  // `concluded` and `retired` say why a paused tag is paused (ADR 0009): the thread shows which.
  const rows = await q<{ slug: string; title: string; paused: boolean; concluded: boolean; retired: boolean }[]>`
    select p.slug, p.title, p.paused, p.concluded_at is not null concluded, p.retired from thread_projects tp join projects p on p.id = tp.project_id
    where tp.thread_id = ${threadId} order by p.slug`;
  return rows.filter((r) => planReadable(snap, actor, r.slug));
}

/** The project's tagged threads in channels the viewer can read: open ones first, then the latest. Visibility is
 *  applied before the limit, so hidden threads never use it up; `truncated` says there were more than `limit`. */
export async function projectThreads(q: Sql, snap: Snapshot, actor: Actor, projectId: string, limit = 200) {
  const readable = [...snap.channels.values()].filter((ch) => visible(snap, actor, ch)).map((ch) => ch.id);
  const rows = await q<{ id: string; title: string; state: string; channel_id: string; claim_member: string | null; claim_status: string | null; updated_at: Date }[]>`
    select t.id, t.title, t.state, t.channel_id, c.member_id claim_member, c.status claim_status, t.updated_at
    from thread_projects tp join threads t on t.id = tp.thread_id left join claims c on c.id = t.claim_id
    where tp.project_id = ${projectId} and t.channel_id = any(${readable})
    order by (t.state in ('blocked','ready','claimed','waiting')) desc, t.updated_at desc limit ${limit + 1}`;
  const threads = rows.slice(0, limit).flatMap((r) => {
    const ch = snap.channels.get(r.channel_id);
    if (!ch || !visible(snap, actor, ch)) return [];
    const m = r.claim_member ? snap.members.get(r.claim_member) : undefined;
    return [{
      id: r.id, title: r.title, state: r.state, channel_path: ch.path, updated_at: r.updated_at,
      claim: r.claim_member ? { handle: m?.handle ?? r.claim_member, status: r.claim_status } : null,
    }];
  });
  return { threads, truncated: rows.length > limit };
}
