// Rolodex (`/rolodex`, mue contacts, ADR 0024): a place to find people outside Mue. A question, filters, and a list of
// people, each with who they are and, once something is asked, why they match. Nothing else is on it, and every link in
// the list opens a person (rolodex-person.tsx). What's new (rolodex-changes.tsx) is behind its menu. The question, the filters and the view live in the URL, so links and Back
// carry them; the rules are the CLI's own (src/domain/rolodex.ts), run here as you type over the whole book.
import { A, useLocation, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, Show, type JSX } from "solid-js";
import { agoText, api, ApiError, changes, problemText } from "../api.ts";
import { facetGroups, groupLabel, groupOf, isUnset, selection } from "../../domain/doc-tags.ts";
import {
  COMPANY, filterTag, filterText, find, inView, labeller, lineOf, nameOf, noteLine, offers, SUMMARY_MAX, toldReasons, VIEWS, vocabulary, wordsOf, writtenTag, type Contact, type ContactGroup, type View,
} from "../../domain/rolodex.ts";
import { suppressedText } from "../email.ts";
import { Icon } from "../icons.tsx";
import { kept } from "../resource.ts";
import { ActionMenu } from "./common.tsx";
import { TagText } from "./docs-library.tsx";
import { createFilterSheet, FacetChips, FacetRail, FiltersButton } from "./facets.tsx";
import { createNewCount, WhatsNew } from "./rolodex-changes.tsx";
import { Face, Marked, people, TagBox } from "./rolodex-parts.tsx";

interface Book { contacts: Contact[]; groups: ContactGroup[]; can_edit: boolean }
/** The book as this tab last read it: Back shows the same list at once, and the fresh one when it comes. */
let lastBook: Book | undefined;

/** How many rows are drawn at first and per "Show more". */
const PAGE = 200;
/** Where the list was left, kept on its history entry when a row is opened. */
interface Place { y: number; row: string; limit: number }

const count = (n: number, view: View) => (view === "people" ? people(n) : `${n} ${n === 1 ? "address" : "addresses"}`);
const TITLE = { people: "Rolodex", all: "All addresses", ignored: "Ignored" } as const;
const ABOUT = { people: "", all: "Every address seen in mail, whether or not anyone has written about them.", ignored: "Left out of Rolodex and of the recipient picker." } as const;
const ASK = { people: "Who should we contact about", all: "Search all addresses", ignored: "Search ignored addresses" } as const;

/** Back to where a link inside Rolodex was followed from, when it was; else its address. */
export function BackLink(props: { href: string; children: JSX.Element }) {
  const loc = useLocation<{ from?: string }>();
  return <A class="rx-back small" href={props.href} on:click={(e: MouseEvent) => { if (loc.state?.from === undefined || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); history.back(); }}><Icon name="chevron" /><span>{props.children}</span></A>;
}

export function RolodexPage() {
  const [sp] = useSearchParams();
  return <Show when={sp["view"] === "new"} fallback={<People />}><WhatsNew /></Show>;
}

function People() {
  const loc = useLocation<{ from?: string }>();
  const [sp, setSp] = useSearchParams();
  let search: HTMLInputElement | undefined;
  const text = (k: string) => { const v = sp[k]; return typeof v === "string" ? v : ""; };
  const view = (): View => VIEWS.find((v) => v === text("view")) ?? "people";
  // The question as typed; the URL follows it. A navigation (Back, a link) sets it, a slower URL never undoes typing.
  const [q, setQ] = createSignal(text("q"));
  /** The question and the filters change the list in place: one history entry, whatever is typed. */
  const ask = (next: { q?: string; tag?: string[] }) => { setSaid(null); if (next.q !== undefined) setQ(next.q); setSp({ ...("q" in next ? { q: next.q || undefined } : {}), ...(next.tag ? { tag: next.tag.length ? next.tag : undefined } : {}) }, { replace: true, state: loc.state ?? undefined }); };
  const setTags = (tag: string[]) => ask({ tag });
  createEffect(on([view, () => text("q")], ([v, url], was) => { if (v !== was?.[0] || document.activeElement !== search) setQ(url); }, { defer: true }));

  // Back from a person: the same rows, scroll position and row as when it was opened.
  const place = (history.state as { rolodex?: Place } | null)?.rolodex;
  const [limit, setLimit] = createSignal(place?.limit ?? PAGE);

  // Someone who did not change stays the same object, so their row (and the focus and scroll position on it) stays too.
  const [res, { refetch }] = createResource(() => api<Book>("email.contacts.list").then((b) => {
    const was = new Map(lastBook?.contacts.map((c) => [c.id, c]));
    return (lastBook = { ...b, contacts: b.contacts.map((c) => { const old = was.get(c.id); return old && JSON.stringify(old) === JSON.stringify(c) ? old : c; }) });
  }));
  const fresh = kept(res);
  createEffect(on(changes, (c) => { if (c.n && (c.content || c.config || c.all)) void refetch(); }, { defer: true }));
  const refused = () => res.error instanceof ApiError && res.error.status === 403;
  const book = () => (refused() ? undefined : fresh() ?? lastBook);
  const groups = () => book()?.groups ?? [];
  // A filter as anyone may have typed it (`company:Acme Corp`); one that is no filter finds nobody, and says so.
  const tags = createMemo(() => [...new Set([sp["tag"] ?? []].flat().filter(Boolean).map((t) => filterTag(t, groups()) ?? t))], [], { equals: (a, b) => a.join("\n") === b.join("\n") });
  const everyone = () => book()?.contacts ?? [];
  const base = createMemo(() => inView(everyone(), view()));
  const words = createMemo(() => wordsOf(q()));
  const sel = createMemo(() => selection(view() === "ignored" ? [] : tags(), groups()));
  const hits = createMemo(() => find(base(), q(), [...sel().values()].flat(), groups()));
  const shown = () => hits().shown;
  const rows = createMemo(() => shown().slice(0, limit()).map((m) => m.c));
  const why = createMemo(() => new Map(shown().map((m) => [m.c, m.why])));
  const label = createMemo(() => labeller(everyone(), groups()));
  const rail = createMemo(() => { const found = hits().found.map((m) => ({ tags: m.c.tags.map((t) => t.tag) })); return facetGroups(found, found, sel(), groups()); });
  const near = createMemo(() => (view() === "ignored" ? [] : offers(vocabulary(base(), groups()), q(), tags())));
  const filtering = () => sel().size > 0;
  const asked = () => filtering() || words().length > 0;
  const nobody = () => !!book() && !everyone().length;
  /** One company and nothing else asked: its people. */
  const company = () => { const v = sel().get(COMPANY); return v?.length === 1 && !isUnset(v[0]!) && sel().size === 1 && !words().length ? v[0]! : null; };
  /** People nobody has written about are not in People, and may still be who was meant. */
  const elsewhere = createMemo(() => (view() === "people" && words().length ? find(everyone().filter((c) => !c.ignored && !c.person), q(), tags(), groups()).shown.length : 0));
  const status = () => (company() ? `${people(shown().length)} at ${label()(company()!)}` : asked() ? `${shown().length} of ${count(base().length, view())}` : count(base().length, view()));
  const order = () => (shown().length < 2 ? "" : shown().some((m) => m.why.length !== shown()[0]!.why.length) ? " · most reasons first, then latest contact" : " · latest contact first");

  const sheet = createFilterSheet(), news = createNewCount();
  const [adding, setAdding] = createSignal(false);
  const [said, setSaid] = createSignal<{ before: string; c: Contact; after: string } | null>(null);
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal("");
  let addButton: HTMLButtonElement | undefined;

  createEffect(on([q, tags, view], () => setLimit(PAGE), { defer: true }));
  let restore = place;
  createEffect(() => {
    if (!book() || !restore) return;
    const p = restore;
    restore = undefined;
    // After the shell has moved focus to the page (its own frame).
    requestAnimationFrame(() => requestAnimationFrame(() => {
      scrollTo(0, p.y);
      document.getElementById(`person-${p.row}`)?.focus({ preventScroll: true });
    }));
  });
  const leave = (row: string) => history.replaceState({ ...(history.state as object | null), rolodex: { y: scrollY, row, limit: limit() } satisfies Place }, "");

  const unignore = async (c: Contact) => {
    setBusy(c.id);
    setErr("");
    try {
      const now = await api<Contact>("email.contacts.unignore", { id: c.id });
      await refetch();
      setSaid({ before: "", c: now, after: ` is back under ${now.person ? "People" : "All addresses"}.` });
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy("");
    }
  };

  const Row = (p: { c: Contact }) => {
    const c = p.c, line = lineOf(c);
    const reasons = () => why().get(c) ?? [];
    const told = createMemo(() => toldReasons(c, reasons(), words()));
    // Their address, when nothing else says who they are or when it is what matched.
    const address = () => c.name && (view() !== "people" || !(line.role || line.company) || reasons().some((r) => r.kind === "address"));
    return (
      <A id={`person-${c.id}`} class="file doc-row rx-row" href={`/rolodex/${c.id}`} state={{ from: loc.search }} on:click={() => leave(c.id)}>
        <Face c={c} />
        <span class="rx-row-who">
          <span class="rx-row-name"><Marked text={nameOf(c)} words={words()} /></span>
          <Show when={line.role || line.company}><span class="rx-row-role"><Show when={line.role}>{(r) => <Marked text={r().label} words={words()} starts />}</Show>{line.role && line.company ? " at " : ""}<Show when={line.company}>{(x) => <Marked text={x().label} words={words()} starts />}</Show></span></Show>
          <Show when={address()}><span class="small muted"><Marked text={c.address} words={words()} /></span></Show>
        </span>
        <span class="rx-row-what">
          <Show when={c.summary}>{(s) => <span><Marked text={s().text} words={words()} /></span>}</Show>
          <For each={told().slice(0, 3)}>{(r) => (r.kind === "note"
            ? <span class="rx-reason small" classList={{ "is-agent": r.note.agent }}><Icon name={r.note.agent ? "bot" : "chat"} /><span><span class="muted">Note: </span><Marked text={noteLine(r.note.body, words())} words={words()} /> <span class="muted rx-when">{agoText(String(r.note.at))}</span></span></span>
            : <span class="rx-reason small" classList={{ "is-agent": r.tag.agent }}><Icon name={r.tag.agent ? "bot" : "check"} /><span><span class="muted">{groupLabel(groupOf(r.tag.tag), groups())}: </span><strong>{r.tag.label}</strong><Show when={r.tag.evidence}><span class="muted"> · </span>{r.tag.evidence}</Show> <span class="muted rx-when">{agoText(String(r.tag.at))}</span></span></span>
          )}</For>
          <Show when={told().length > 3}><span class="small muted">and {told().length - 3} more {told().length === 4 ? "reason" : "reasons"}</span></Show>
          <Show when={c.ignored}>{(i) => <span class="small muted"><IgnoredBy by={i()} /></span>}</Show>
        </span>
        <span class="rx-row-side small muted">
          <span>{c.last_mail_at ? `Last contact ${agoText(String(c.last_mail_at))}` : "No contact yet"}</span>
          <Marks c={c} />
        </span>
      </A>
    );
  };

  return (
    <div class="page docs-page rolodex-page">
      <Show when={view() !== "people"}><BackLink href="/rolodex">Rolodex</BackLink></Show>
      <header class="page-head compact-head">
        <h1>{TITLE[view()]}</h1>
        <Show when={book() && view() === "people"}>
          <div class="actions">
            <Show when={book()!.can_edit}><button ref={addButton} class="btn" aria-expanded={adding()} onClick={() => { setSaid(null); setAdding(!adding()); }}><Icon name="plus" />Add person</button></Show>
            <Show when={!nobody()}>
              <ActionMenu label="More in Rolodex">
                <A class="link" href="/rolodex?view=new" state={{ from: "people" }}>What's new<Show when={news()}>{(n) => <span class="rx-n">{n()} new</span>}</Show></A>
                <A class="link" href="/rolodex?view=all" state={{ from: "people" }}>All addresses<span class="rx-n">{inView(everyone(), "all").length}</span></A>
                <A class="link" href="/rolodex?view=ignored" state={{ from: "people" }}>Ignored<span class="rx-n">{inView(everyone(), "ignored").length}</span></A>
              </ActionMenu>
            </Show>
          </div>
        </Show>
      </header>
      <Show when={ABOUT[view()]}><p class="muted rx-about">{ABOUT[view()]}</p></Show>
      <Show when={said()}>{(s) => <div class="ok rx-said" role="status">{s().before}<A href={`/rolodex/${s().c.id}`}>{nameOf(s().c)}</A>{s().after}</div>}</Show>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={refused()}><div class="empty muted"><h2 class="section-heading">Rolodex is not open to you</h2><p>It is for members who may reply on a channel with an email address, and for administrators. Ask an administrator for one of those channels.</p></div></Show>
      <Show when={!refused() && res.error}><div class="error" role="alert">Rolodex could not be {book() ? "refreshed" : "loaded"}: {problemText(res.error)}. <button class="link" onClick={() => void refetch()}>Try again</button></div></Show>
      <Show when={res.loading && !book()}><p class="muted library-note" role="status">Loading people…</p></Show>
      <Show when={adding() && view() === "people"}>
        <AddPerson groups={groups()} onClose={() => { setAdding(false); addButton?.focus(); }} onAdded={async (c) => { setAdding(false); await refetch(); setSaid({ before: "Added ", c, after: ". Nobody was mailed." }); addButton?.focus(); }} />
      </Show>
      <Show when={nobody()}>
        <div class="library is-empty"><div class="library-main"><div class="library-empty"><h2 class="section-heading">Nobody here yet</h2><p class="muted">People appear when they write to a channel with an email address, or when you add one by hand.</p><Show when={!adding() && book()!.can_edit}><button class="btn primary" onClick={() => setAdding(true)}><Icon name="plus" />Add person</button></Show></div></div></div>
      </Show>
      <Show when={book() && !nobody()}>
        <div class="rx-ask">
          <div class="document-search search-field" role="search">
            <Icon name="search" />
            <input ref={search} type="search" autocomplete="off" aria-label={ASK[view()]} placeholder={`${ASK[view()]}…`} value={q()} maxLength={200} onInput={(e) => ask({ q: e.currentTarget.value })} onKeyDown={(e) => { if (e.key === "Escape" && q()) { e.preventDefault(); ask({ q: "" }); } }} />
            <Show when={q()}><button class="search-clear" aria-label="Clear the search" onClick={() => { ask({ q: "" }); search?.focus(); }}><Icon name="close" /></button></Show>
          </div>
          <Show when={near().length}>
            <div class="rx-offers small" role="group" aria-label="Narrow to a tag that matches"><span class="muted">Narrow to</span>
              <For each={near()}>{(o) => <button type="button" class="chip facet-tag rx-offer" onClick={() => { ask({ tag: [...tags(), o.tag], q: o.rest }); search?.focus(); }}><Icon name="plus" /><span><span class="tag-key">{groupLabel(groupOf(o.tag), groups())}:</span> {o.label}</span><span class="muted">{count(o.people, view())}</span></button>}</For>
            </div>
          </Show>
        </div>
        <div class="library" classList={{ "is-empty": view() === "ignored", "filters-open": sheet.open() }}>
          <Show when={view() !== "ignored"}>
            <FacetRail sheet={sheet} name="Narrow people" navLabel="Narrow people" everything={view() === "all" ? "All addresses" : "Everyone"} total={hits().found.length} groups={rail()} filtering={filtering()} label={label()}
              onToggle={(t) => setTags(tags().includes(t) ? tags().filter((x) => x !== t) : [...tags(), t])} onClear={() => setTags([])} show={count(shown().length, view())} />
          </Show>
          <div class="library-main rx-main">
            <div class="rx-bar">
              <span class="muted small"><span role="status" aria-live="polite" aria-atomic="true">{status()}</span>{order()}</span>
              <Show when={view() !== "ignored"}><FiltersButton sheet={sheet} count={tags().length} /></Show>
            </div>
            <Show when={filtering()}><FacetChips sel={sel()} decls={groups()} label={label()} onRemove={(t) => { setTags(tags().filter((x) => x !== t)); search?.focus(); }} onClear={() => { setTags([]); search?.focus(); }} /></Show>
            <Show when={shown().length} fallback={
              <div class="library-empty">
                <Show when={asked()} fallback={<p class="muted">{view() === "ignored" ? "Nobody is ignored." : view() === "all" ? "Every address is ignored." : "Nobody has a tag, a note or a summary yet. Open an address to add one."}<Show when={view() === "people"}> <A class="link" href="/rolodex?view=all" state={{ from: "people" }}>All addresses</A></Show></p>}>
                  <p>Nobody matches {words().length ? `“${q().trim()}”` : filterText(sel(), groups(), label())}{words().length && filtering() ? ` with ${filterText(sel(), groups(), label())}` : ""}.</p>
                  <p class="muted small">
                    <Show when={words().length} fallback={<>Take one filter away, or <button class="link" onClick={() => setTags([])}>clear them all</button>.</>}>
                      Words are looked for in names, addresses, summaries, tags and the notes you may read. <Show when={elsewhere()}><InAll n={0} search={loc.search} />, or </Show><button class="link" onClick={() => { ask({ q: "" }); search?.focus(); }}>{elsewhere() ? "clear" : "Clear"} the search</button><Show when={filtering()}> or <button class="link" onClick={() => setTags([])}>the filters</button></Show>.
                    </Show>
                  </p>
                </Show>
              </div>
            }>
              <div class="doc-rows rx-rows">
                <For each={rows()}>{(c) => (
                  <Show when={c.ignored && book()?.can_edit} fallback={<Row c={c} />}>
                    <div class="rx-row-ignored"><Row c={c} /><button class="btn small" disabled={busy() === c.id} aria-label={`Un-ignore ${nameOf(c)}`} onClick={() => void unignore(c)}>Un-ignore</button></div>
                  </Show>
                )}</For>
              </div>
              <Show when={shown().length > limit()}><p class="small rx-others">{limit()} of {shown().length} shown. <button class="link" onClick={() => setLimit(limit() + PAGE)}>Show {Math.min(PAGE, shown().length - limit())} more</button></p></Show>
              <Show when={elsewhere()}><p class="small rx-others"><InAll n={elsewhere()} search={loc.search} /></p></Show>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  );
}

/** The same question over every address. `n`: how many more it finds, or 0 for the offer alone. */
const InAll = (props: { n: number; search: string }) => {
  const href = () => { const p = new URLSearchParams(props.search); p.set("view", "all"); return `/rolodex?${p}`; };
  return <A class="link" href={href()} state={{ from: "people" }}>{props.n ? `${props.n} more ${props.n === 1 ? "match" : "matches"} in All addresses` : "Look in All addresses"}</A>;
};

export const IgnoredBy = (props: { by: NonNullable<Contact["ignored"]> }) => <Show when={"pattern" in props.by && props.by} fallback={<>Ignored by @{(props.by as { by: string | null }).by} · {agoText(String((props.by as { at: string }).at))}</>}>{(p) => <>Ignored by the pattern <code>{p().pattern}</code></>}</Show>;

/** What to know before writing to them: a follow-up due, mail that bounces, or that they wrote in uninvited. */
export const Marks = (props: { c: Contact }) => (
  <>
    <Show when={props.c.follow_up_due}><span class="chip rx-follow st-failed"><Icon name="clock" />Follow-up due</span></Show>
    <Show when={props.c.suppressed}><span class="chip st-failed">{suppressedText(props.c.suppressed)}</span></Show>
    <Show when={props.c.flagged}><span class="chip st-waiting" title="Wrote to a thread's reply address without being on it">wrote in, not on a thread</span></Show>
  </>
);

function AddPerson(props: { groups: ContactGroup[]; onClose: () => void; onAdded: (c: Contact) => Promise<void> }) {
  const [f, setF] = createSignal({ name: "", address: "", summary: "", tags: [] as string[] });
  const [tagging, setTagging] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<{ text: string; id?: string } | null>(null);
  let first!: HTMLInputElement;
  queueMicrotask(() => first.focus());
  const slugs = () => f().tags.flatMap((t) => writtenTag(t, props.groups) ?? []);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy()) return;
    if (!f().name.trim()) return setErr({ text: "A name is needed." });
    if (!f().address.trim()) return setErr({ text: "An email address is needed." });
    setBusy(true);
    setErr(null);
    try {
      await props.onAdded(await api<Contact>("email.contacts.add", {}, f()));
    } catch (x) {
      const had = x instanceof ApiError ? (x.problem["contact"] as { id: string; name: string } | undefined) : undefined;
      setErr(had ? { text: `${had.name || f().address.trim()} already has this address.`, id: had.id } : { text: problemText(x) });
      setBusy(false);
    }
  };
  return (
    <form class="card rx-add-form" aria-label="Add a person" noValidate onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape" && !busy()) { e.preventDefault(); props.onClose(); } }}>
      <h2 class="section-heading">Add a person</h2>
      <div class="rx-add-grid">
        <label>Name<input ref={first} type="text" required autocomplete="off" maxLength={120} value={f().name} onInput={(e) => setF({ ...f(), name: e.currentTarget.value })} /></label>
        <label>Email address<input type="email" required autocomplete="off" value={f().address} aria-invalid={!!err()} aria-describedby={err() ? "rx-add-err" : undefined} onInput={(e) => { setErr(null); setF({ ...f(), address: e.currentTarget.value }); }} /></label>
      </div>
      <Show when={err()}>{(x) => <p class="error" id="rx-add-err" role="alert">{x().text}<Show when={x().id}> <A href={`/rolodex/${x().id}`}>Open the record</A></Show></p>}</Show>
      <label>Summary, one line<input type="text" maxLength={SUMMARY_MAX} placeholder="What you would want to know before a call" value={f().summary} onInput={(e) => setF({ ...f(), summary: e.currentTarget.value })} /></label>
      <div class="rx-add-tags"><span class="small muted">Tags</span>
        <div class="rx-chips">
          <For each={f().tags}>{(t) => <span class="chip rx-tag"><span class="rx-tag-name"><TagText tag={writtenTag(t, props.groups) ?? t} /></span><button type="button" class="chip-x" aria-label={`Remove ${writtenTag(t, props.groups) ?? t}`} onClick={() => setF({ ...f(), tags: f().tags.filter((x) => x !== t) })}><Icon name="close" /></button></span>}</For>
          <Show when={!tagging()}><button type="button" class="chip add-tag rx-add" onClick={() => setTagging(true)}><Icon name="plus" />Add tag</button></Show>
        </div>
        <Show when={tagging()}><TagBox has={slugs()} groups={props.groups} onPick={(t) => { setF({ ...f(), tags: [...f().tags, t] }); }} onClose={() => setTagging(false)} /></Show>
      </div>
      <div class="rx-form-foot"><button class="btn primary" disabled={busy()}>{busy() ? "Adding…" : "Add person"}</button><button type="button" class="btn" disabled={busy()} onClick={() => props.onClose()}>Cancel</button></div>
    </form>
  );
}
