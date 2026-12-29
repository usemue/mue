// One person (`/rolodex/<id or address>`, mue contacts show, ADR 0024): who they are (rolodex-who.tsx), the team's notes with
// their colleagues beside them, then their timeline and the documents about their company.
import { A, useLocation, useNavigate, useParams } from "@solidjs/router";
import { createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { agoText, api, problemText } from "../api.ts";
import { selection } from "../../domain/doc-tags.ts";
import { filterTag, nameOf, ROLE, tagLabel, VIEWS, type Contact } from "../../domain/rolodex.ts";
import { ActionMenu } from "./common.tsx";
import { BackLink, IgnoredBy, Marks } from "./rolodex.tsx";
import { Notes } from "./rolodex-notes.tsx";
import { Face } from "./rolodex-parts.tsx";
import { ProposedBanner, SuggestForm } from "./rolodex-proposals.tsx";
import { Timeline } from "./rolodex-timeline.tsx";
import { createPerson, LineForm, RoleLine, Summary, Tags, type Colleague } from "./rolodex-who.tsx";

/** The ID or address in the URL, which the router hands over as it is written there (`%40`). */
const refOf = (param: string) => { try { return decodeURIComponent(param); } catch { return param; } };

/** Each person gets a page of their own: what was open, typed or still being saved on one never reaches the next. */
export function PersonPage() {
  const params = useParams<{ id: string }>();
  return <Show when={params.id} keyed>{(id) => <OnePerson id={refOf(id)} />}</Show>;
}

function OnePerson(props: { id: string }) {
  const loc = useLocation<{ from?: string }>();
  const nav = useNavigate();
  let left = false;
  onCleanup(() => { left = true; });
  const who = createPerson(props.id);
  const { res, data, c, missing, refused, editing, edits, busy, setErr, line } = who;
  const [deleting, setDeleting] = createSignal(false);
  const [suggesting, setSuggesting] = createSignal(false);
  const ignore = (on: boolean) => who.write(() => api<Contact>(on ? "email.contacts.ignore" : "email.contacts.unignore", { id: c()!.id }), on ? "Ignored: out of People, All addresses and the recipient picker." : "Taken back.");
  const destroy = async () => {
    who.setBusy(true);
    setErr("");
    try {
      await api("email.contacts.remove", { id: c()!.id });
      if (!left) nav("/rolodex", { replace: true });
    } catch (e) {
      setErr(problemText(e));
      who.setBusy(false);
    }
  };

  const company = () => line().company?.label ?? "their company";
  /** The list this person was opened from, in words: "SSO, “self-host”". */
  const cameFrom = () => {
    const p = new URLSearchParams(loc.state?.from ?? ""), view = VIEWS.find((v) => v === p.get("view"));
    const picked = [...selection(p.getAll("tag").map((t) => filterTag(t, data()?.groups) ?? t), data()?.groups).values()].flat().map((t) => c()?.tags.find((x) => x.tag === t)?.label ?? tagLabel(t, data()?.groups ?? []));
    return [view === "all" ? "All addresses" : view === "ignored" ? "Ignored" : "", p.get("q") ? `“${p.get("q")}”` : "", ...picked].filter(Boolean).join(", ");
  };

  return (
    <div class="page docs-page rolodex-page">
      <div class="rx-person">
        <BackLink href={`/rolodex${loc.state?.from ?? ""}`}>Rolodex<Show when={cameFrom()}><span class="muted"> · {cameFrom()}</span></Show></BackLink>
        <Show when={missing()}><div class="empty muted"><h1 class="section-heading">Person not found</h1><p>They were deleted, or were only seen in a channel you cannot read.</p></div></Show>
        <Show when={refused()}><div class="empty muted"><h1 class="section-heading">Rolodex is not open to you</h1><p>It is for members who may reply on a channel with an email address, and for administrators.</p></div></Show>
        <Show when={res.error && !missing() && !refused()}><div class="error" role="alert">This person could not be {c() ? "refreshed" : "loaded"}: {problemText(res.error)}. <button class="link" onClick={() => void who.refetch()}>Try again</button></div></Show>
        <Show when={res.loading && !c()}><p class="muted library-note" role="status">Loading…</p></Show>
        <Show when={!missing() && !refused() && c()} keyed={false}>{(p) => (
          <>
            <header class="page-head compact-head rx-who-head">
              <Face c={p()} large />
              <div>
                <Show when={editing() === "name"} fallback={<h1>{nameOf(p())}</h1>}>
                  <LineForm label="Name" fields={[{ key: "name", label: "Name", value: p().name, max: 120 }]} busy={busy()} onSave={(f) => (f["name"] === undefined ? who.setEditing(null) : f["name"] ? void who.save(f, "Name saved.") : setErr("A name is needed."))} onCancel={() => edits(null)} />
                </Show>
                <RoleLine who={who} />
              </div>
              <Show when={data()!.can_edit}>
                <div class="actions"><ActionMenu label={`Actions for ${nameOf(p())}`}>
                  <button class="link" onClick={() => edits("name")}>Edit name</button>
                  <Show when={!p().ignored}><button class="link" onClick={() => { who.setSaid(""); setSuggesting(true); }}>Suggest an update…</button></Show>
                  <button class="link" onClick={() => void ignore(!p().ignored)}>{p().ignored ? "Un-ignore" : "Ignore"}</button>
                  <Show when={data()!.can_delete}><button class="link danger" onClick={() => setDeleting(true)}>Delete person…</button></Show>
                </ActionMenu></div>
              </Show>
            </header>
            <Show when={who.said()}><div class="ok rx-said" role="status">{who.said()}</div></Show>
            <Show when={who.err()}><div class="error" role="alert">{who.err()}</div></Show>
            <Show when={deleting()}>
              <div class="card rx-confirm" role="alertdialog" aria-label={`Delete ${nameOf(p())}?`} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setDeleting(false); } }}>
                <p><strong>Delete {nameOf(p())}?</strong> Their tags, their summary and every note about them go with them, and this cannot be undone. Their mail stays on its threads, and a new one adds the address back. To only stop seeing them, ignore them instead.</p>
                <div class="rx-form-foot"><button class="btn danger" disabled={busy()} ref={(el) => queueMicrotask(() => el.focus())} onClick={() => void destroy()}>Delete person</button><button class="btn" disabled={busy()} onClick={() => setDeleting(false)}>Cancel</button></div>
              </div>
            </Show>
            <Show when={suggesting()}><SuggestForm c={p()} groups={data()!.groups} waiting={data()!.proposals} threads={data()!.mail} onClose={() => setSuggesting(false)} onDone={() => { setSuggesting(false); who.setSaid("Suggested. It waits in Needs me until someone accepts it."); void who.refetch(); }} /></Show>
            <Show when={p().ignored}>{(i) => <p class="rx-banner small"><span><IgnoredBy by={i()} />. Left out of People, All addresses and the recipient picker.</span><Show when={data()!.can_edit}><button class="link" disabled={busy()} onClick={() => void ignore(false)}>Un-ignore</button></Show></p>}</Show>
            <p class="rx-person-meta muted">
              <Show when={p().name}><span class="rx-person-address">{p().address}</span></Show>
              <span>{p().last_mail_at ? `Last contact ${agoText(String(p().last_mail_at))}` : "No contact yet"}</span>
              <Marks c={p()} />
              <span>{p().source === "hand" ? `Added by @${p().added_by} ${agoText(String(p().created_at))}` : "Seen in mail"}</span>
            </p>
            <Show when={p().suppressed}><p class="muted small rx-aside">No mail goes to this address. An administrator can lift that in <A href="/ops#ops-email">Operations</A>.</p></Show>
            <Show when={p().flagged}><p class="muted small rx-aside">They wrote to a thread's reply address without being on it. They are never a draft's default recipient, and mailing them still needs an explicit yes on each thread.</p></Show>

            <Summary who={who} />
            <Tags who={who} />
            <ProposedBanner proposals={data()!.proposals} />

            <div class="rx-columns" classList={{ "is-single": !data()!.team.length }}>
              <Notes c={p()} threads={data()!.mail} can_edit={data()!.can_edit} can_delete={data()!.can_delete} busy={busy()} save={who.saveNote} read={who.read} />
              <Show when={data()!.team.length}><aside><Few title={`Also at ${company()}`} id="person-team" all={data()!.team}>{(list) => <ul class="rx-mates"><For each={list()}>{(x) => <li><Mate c={x} /></li>}</For></ul>}</Few></aside></Show>
              <div class="rx-rest">
                <Timeline id={p().id} name={nameOf(p())} onChange={who.refetch} />
                <Show when={data()!.documents.length}>
                  <Few title={`Documents about ${company()}`} id="person-docs" all={data()!.documents} more={<A class="small" href={`/docs?${new URLSearchParams([...new Set(data()!.documents.flatMap((d) => d.tags))].map((t) => ["tag", t]))}`}>All in Docs</A>}>
                    {(list) => <div class="rx-lines"><For each={list()}>{(d) => <A class="rx-line" href={`/docs?path=${encodeURIComponent(d.path)}`}><span class="rx-line-main">{d.title}</span><span class="small muted">Updated {agoText(d.updated_at)}{d.author ? ` by @${d.author}` : ""}</span></A>}</For></div>}
                  </Few>
                </Show>
              </div>
            </div>
          </>
        )}</Show>
      </div>
    </div>
  );
}

/** A section that lists the first five, and the rest when asked. */
function Few<T>(props: { title: string; id: string; all: readonly T[]; more?: JSX.Element; children: (list: () => readonly T[]) => JSX.Element }) {
  const [every, setEvery] = createSignal(false);
  return (
    <section class="rx-section" aria-labelledby={props.id}>
      <div class="rx-section-head"><h2 class="section-heading" id={props.id}>{props.title}</h2>{props.more}</div>
      {props.children(() => (every() ? props.all : props.all.slice(0, 5)))}
      <Show when={!every() && props.all.length > 5}><button type="button" class="link small" onClick={() => setEvery(true)}>Show all {props.all.length}</button></Show>
    </section>
  );
}

const Mate = (props: { c: Colleague }) => (
  <A class="rx-mate" href={`/rolodex/${props.c.id}`}><Face c={props.c} /><span class="rx-mate-who"><span class="rx-mate-name">{nameOf(props.c)}</span><span class="small muted">{props.c.tags.find((t) => t.tag.startsWith(`${ROLE}:`))?.label ?? props.c.summary?.text ?? props.c.address}</span></span></A>
);

