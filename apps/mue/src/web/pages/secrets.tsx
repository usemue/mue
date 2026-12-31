// Secrets, on their own page (/secrets) and in the Configuration page's explorer (web parity: every secrets.* route a
// person uses). The page never keeps a value in reactive state, the URL, an attribute, storage or the console: a value
// being set is read from its box when it is sent and the box is cleared once it is saved; a revealed value is written
// into one node's text and wiped on Hide, on clearing the value, on leaving the secret, and when the browser puts the
// page away (pagehide, so a back/forward cache restores no value). Definitions are secrets.yaml, changed through a
// configuration draft that never holds a value: a new secret's first value is sent to secrets.set after the draft is
// merged. The server decides who may act: the list's `can` flags come from the same checks as the routes.
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { agoText, api, changes, problemText } from "../api.ts";
import { secretVar } from "../../domain/config.ts";
import { Icon } from "../icons.tsx";
import { kept } from "../resource.ts";
import { nameProblem, NEW_SECRET, readSecret, removeSecret, SECRETS_FILE, upsertSecret, varProblem, type SecretDefinition } from "../secrets-yaml.ts";
import { me } from "../store.ts";
import { saveDraft } from "../save-draft.ts";
import { protectDraft } from "../unsaved.ts";

export interface SecretRow {
  name: string;
  /** False: a value still stored under a name nothing defines any more, for an admin to clear. */
  defined: boolean;
  description: string;
  delivery: string;
  var: string;
  agent_visible: boolean;
  script_env: boolean;
  set: boolean;
  version: number | null;
  set_at: string | null;
  grants: { use?: string[]; reveal?: string[]; edit?: string[] };
  /** What in Mue itself uses it (databases, email, Slack, sign-in); null when the viewer is not told (not an admin). */
  connections: string[] | null;
  can: { set: boolean; reveal: boolean; audit: boolean };
}

const GRANTS = [
  ["use", "Use", "Runs in channels that allow this secret receive it, when their agent also holds Reveal."],
  ["reveal", "Reveal", "May read the value here or with mue secret-reveal."],
  ["edit", "Edit", "May set or rotate the value (admins always may)."],
] as const;
/** What may be held of a secret only Mue itself uses. */
const SERVER_GRANTS = GRANTS.filter(([g]) => g === "edit");

/** secrets.yaml is an installation administrator's to change, and only they may read it. */
export const mayDefineSecrets = () => ["owner", "admin"].includes(me()?.role ?? "");

/** One trailing newline is dropped, as `mue secret-set` drops it from stdin. */
const typedValue = (box: HTMLTextAreaElement | undefined) => (box?.value ?? "").replace(/\n$/, "");

const ValueBox = (props: { ref: (el: HTMLTextAreaElement) => void; readOnly: boolean; onTyped: (typed: boolean) => void }) => (
  <textarea ref={props.ref} class="secret-input" rows={3} spellcheck={false} autocomplete="off" autocapitalize="off" autocorrect="off" readOnly={props.readOnly} onInput={(e) => props.onTyped(!!e.currentTarget.value)} />
);

/** secrets.yaml as it is now ("" when there is none), and the revision it was read at. */
async function readDefinitions(): Promise<{ rev: string; source: string }> {
  const { rev, files } = await api<{ rev: string; files: string[] }>("config.get");
  return { rev, source: files.includes(SECRETS_FILE) ? (await api<{ text: string }>("config.file", {}, undefined, { path: SECRETS_FILE, rev })).text : "" };
}

type Mode = "merge" | "propose";
/** Saves secrets.yaml (null: without it) on the revision it was read at: a change made since is refused, not overwritten. */
const sendDefinitions = (rev: string, text: string | null, title: string, mode: Mode) => saveDraft({ [SECRETS_FILE]: text }, { title, merge: mode === "merge", base: rev });
const PROPOSED = "Proposed: admins see it in Needs me.";
const KEPT = "Runs were or may have been given it, so Mue keeps it encrypted for one use: to redact it from what they write.";
/** What clearing a value does to Mue's own connections: named when the viewer is told which they are. */
const breaks = (s: SecretRow) =>
  s.connections === null ? "If a database, email, Slack or sign-in connection uses it, that connection can stop working."
  : s.connections.length ? `Connections that use it can stop working: ${s.connections.join(", ")}.` : "";
const withWarnings = (text: string, warnings: string[]) => [text, ...warnings.map((w) => `Warning: ${w}`)].join(" ");

interface People { members: { handle: string; name: string; kind: string; disabled: boolean }[]; teams: { name: string; title?: string }[] }

/** Who holds one grant: removable chips, and a list of the roles, teams and members that exist to add. */
function GrantEditor(props: { label: string; help: string; held: string[]; people: People | undefined; disabled: boolean; onChange: (held: string[]) => void }) {
  const groups = createMemo(() => {
    const { teams, members } = props.people ?? { teams: [], members: [] };
    const all: { label: string; options: [value: string, label: string][] }[] = [
      { label: "Everyone and roles", options: [["role:admin", "Admins"], ["role:owner", "Owners"], ["kind:agent", "Any agent"], ["kind:human", "Any person"], ["all", "Everyone"]] },
      { label: "Teams", options: teams.map((t) => [`team:${t.name}`, t.title ?? t.name]) },
      { label: "Members", options: members.filter((m) => !m.disabled).map((m) => [`member:${m.handle}`, `@${m.handle}${m.kind === "agent" ? " (agent)" : ""}`]) },
    ];
    return all.map((g) => ({ ...g, options: g.options.filter(([value]) => !props.held.includes(value)) })).filter((g) => g.options.length);
  });
  return (
    <div class="secret-grant" role="group" aria-label={props.label}>
      <div><span class="strong">{props.label}</span><div class="muted small">{props.help}</div></div>
      <div class="chips">
        <For each={props.held} fallback={<span class="muted small">Nobody</span>}>{(p) => <span class="chip">{p}<button type="button" class="chip-x" aria-label={`Remove ${p} from ${props.label}`} disabled={props.disabled} onClick={() => props.onChange(props.held.filter((x) => x !== p))}><Icon name="close" /></button></span>}</For>
        <select class="fi-add" aria-label={`Add to ${props.label}`} disabled={props.disabled} onChange={(e) => { const v = e.currentTarget.value; e.currentTarget.value = ""; if (v) props.onChange([...props.held, v]); }}>
          <option value="">+ Add</option>
          <For each={groups()}>{(g) => <optgroup label={g.label}><For each={g.options}>{([value, label]) => <option value={value}>{label}</option>}</For></optgroup>}</For>
        </select>
      </div>
    </div>
  );
}

/** A definition's form: a new secret (`name` absent), with an optional first value, or an existing one's definition. */
export function SecretForm(props: { name?: string; onDone: (name: string, text: string, mode: Mode) => void; onCancel: () => void }) {
  const editing = props.name;
  let box: HTMLTextAreaElement | undefined;
  const [people] = createResource(() => api<People>("members"));
  const known = kept(people);
  const [name, setName] = createSignal(editing ?? "");
  const [def, setDef] = createSignal<SecretDefinition>(NEW_SECRET);
  const [typed, setTyped] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  // A new secret whose definition is merged and whose value was then refused: only the value is left to send.
  const [defined, setDefined] = createSignal("");
  // What the form started from: an edit compares with it, so a definition someone else changed meanwhile is not overwritten.
  const [start] = createResource(async () => {
    const source = editing ? (await readDefinitions()).source : "";
    const def = editing ? readSecret(source, editing) : NEW_SECRET;
    if (!def) throw new Error(`${editing} is no longer defined in ${SECRETS_FILE}.`);
    setDef(def);
    return def;
  });
  // The value already stored under the new secret's name, and what the admin chose to do with it: nothing is created before that.
  const [stored, setStored] = createSignal<SecretRow | null>(null);
  const [choice, setChoice] = createSignal<"" | "keep" | "clear">("");
  const patch = (p: Partial<SecretDefinition>) => setDef({ ...def(), ...p });
  // Until it is typed, the variable follows the name.
  const variable = () => def().var || (editing ? "" : secretVar(name()));
  const same = (a: SecretDefinition | undefined, b: SecretDefinition | null) => JSON.stringify(a) === JSON.stringify(b);
  // Nothing is typed before the definition is there to type over.
  const ready = () => !start.loading && !start.error;
  const changed = () => ready() && (!same(def(), start()!) || (!editing && !!name()) || typed());
  let left = false;
  protectDraft(() => !left && changed(), (to, from) => to.pathname !== from.pathname || to.search !== from.search);

  const save = async (mode: Mode) => {
    if (busy()) return;
    const n = name().trim(), value = typedValue(box), next = { ...def(), var: variable(), description: def().description.trim() };
    const wrong = (editing ? "" : nameProblem(n)) || varProblem(next.var);
    if (wrong) return setErr(wrong);
    if (mode === "propose" && value) return setErr("A value can be set only once the secret is defined. Save and apply it, or empty the value and set it after the proposal is merged.");
    setBusy(true); setErr("");
    let old = "", how = mode;
    try {
      let said = editing ? "Definition saved." : `Created ${n}.`;
      if (!defined()) {
        const { rev, source } = await readDefinitions();
        const now = readSecret(source, n);
        if (editing ? !same(start(), now) : now) throw new Error(editing ? `${n}'s definition changed while you were editing it. Cancel, then edit it again.` : `${n} is already defined.`);
        if (!editing) {
          const left = (await api<SecretRow[]>("secrets.list")).find((s) => s.name === n && !s.defined);
          if (left && (!choice() || stored()?.name !== n || stored()?.version !== left.version)) {
            setStored(left); setChoice("");
            return setErr(`A value is still stored under ${n}. Choose what happens to it: nothing is created until you do.`);
          }
          if (left && choice() === "clear") {
            const { kept } = await api<{ kept: number }>("secrets.delete", { name: n });
            old = `The value stored before is cleared.${kept ? ` ${KEPT}` : ""} `;
          } else if (left && !value) said += " It has the value stored before.";
          setStored(null); setChoice("");
        }
        const sent = await sendDefinitions(rev, upsertSecret(source, n, next), `${editing ? "Edit" : "New"} secret ${n}`, mode);
        // Also when it was to be merged and the server only let it be proposed.
        if (sent.status === "proposed") { how = "propose"; said = PROPOSED; }
        said = withWarnings(`${old}${said}`, sent.warnings);
      }
      if (value && how === "propose") said += " No value was set: set it once the proposal is merged.";
      else if (value) {
        setDefined(n);
        const r = await api<{ version: number }>("secrets.set", { name: n }, { value });
        said += ` Its value is saved as v${r.version}.`;
      }
      if (box) box.value = "";
      left = true;
      props.onDone(n, said, how);
    } catch (x) {
      setErr(`${old}${defined() ? `${defined()} is defined, but its value was not saved. ` : ""}${problemText(x)}`);
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => {
    if (busy() || (changed() && !defined() && !confirm("Discard your unsaved changes?"))) return;
    if (box) box.value = "";
    left = true;
    defined() ? props.onDone(defined(), "No value was set.", "merge") : props.onCancel();
  };
  const locked = () => busy() || !!defined();

  return (
    <form class="secret-form" aria-label={editing ? `Edit ${editing}` : "New secret"} onSubmit={(e) => { e.preventDefault(); void save("merge"); }}>
      <Show when={ready()} fallback={<Show when={start.error} fallback={<p class="muted">Loading…</p>}><div class="error" role="alert">{problemText(start.error)}</div></Show>}>
        <Show when={!editing}>
          <label>Name<input required autocomplete="off" autocapitalize="off" spellcheck={false} placeholder="factory-api-key" readOnly={locked()} value={name()} onInput={(e) => { setName(e.currentTarget.value); setStored(null); setChoice(""); }} /></label>
        </Show>
        <label>Description <span class="muted small">(optional)</span><input placeholder="What it opens, and where to get a new one" readOnly={locked()} value={def().description} onInput={(e) => patch({ description: e.currentTarget.value })} /></label>
        <fieldset class="secret-delivery" disabled={locked()}>
          <legend>Used by</legend>
          <label class="check"><input type="checkbox" checked={def().server} onChange={(e) => patch(e.currentTarget.checked
            ? { server: true, agent_visible: false, script_env: false, grants: { ...def().grants, use: [], reveal: [] } } : { server: false })} /> Only Mue itself</label>
          <p class="muted small">For what Mue alone needs, such as a sign-in provider's client secret: while this is on, no run gets it and nobody can reveal it (<code>delivery: server</code>). An administrator can turn it off.</p>
        </fieldset>
        <Show when={!def().server}>
        <label>Environment variable<input class="mono" autocomplete="off" autocapitalize="off" spellcheck={false} placeholder="FACTORY_API_KEY" readOnly={locked()} value={variable()} onInput={(e) => patch({ var: e.currentTarget.value })} /></label>
        <fieldset class="secret-delivery" disabled={locked()}>
          <legend>Delivered in the environment (<code>env</code>) to</legend>
          <label class="check"><input type="checkbox" checked={def().agent_visible} onChange={(e) => patch({ agent_visible: e.currentTarget.checked })} /> Agents' runs</label>
          <label class="check"><input type="checkbox" checked={def().script_env} onChange={(e) => patch({ script_env: e.currentTarget.checked })} /> Code steps</label>
          <p class="muted small">A run also needs its agent to hold Use and Reveal below, and its channel to name the secret in <code>access.secrets</code> and <code>process.secrets</code>.</p>
        </fieldset>
        </Show>
        <h3 class="section-heading">Who holds it</h3>
        <div class="secret-grants">
          <For each={def().server ? SERVER_GRANTS : GRANTS}>{([g, label, help]) => <GrantEditor label={label} help={help} held={def().grants[g]} people={known()} disabled={locked()} onChange={(held) => patch({ grants: { ...def().grants, [g]: held } })} />}</For>
        </div>
        <Show when={known.error()}><p class="error small" role="alert">Teams and members did not load: {problemText(known.error())}</p></Show>
        <Show when={!editing}>
          <label class="secret-first-value">Initial value <span class="muted small">(optional, write-only: it never goes into {SECRETS_FILE} or a draft)</span>
            <ValueBox ref={(el) => (box = el)} readOnly={busy()} onTyped={setTyped} />
          </label>
        </Show>
        <Show when={stored()}>{(s) => (
          <fieldset class="secret-delivery" disabled={busy()}>
            <legend>A value is already stored under {s().name} (v{s().version})</legend>
            <label class="check"><input type="radio" name="stored-value" checked={choice() === "clear"} onChange={() => setChoice("clear")} /> Clear it</label>
            <label class="check"><input type="radio" name="stored-value" checked={choice() === "keep"} onChange={() => setChoice("keep")} /> Keep it</label>
            <p class="muted small">It is left from an earlier definition. Kept, whoever holds this one gets it. Cleared, nobody can get it any more: that happens at once, even if you only propose the definition.</p>
          </fieldset>
        )}</Show>
        <div class="actions">
          <button class="btn primary" type="submit" disabled={busy() || !changed()}>{busy() ? "Saving…" : defined() ? "Save the value" : editing ? "Save and apply" : "Create and apply"}</button>
          <Show when={!defined()}><button class="btn" type="button" disabled={busy() || !changed()} onClick={() => void save("propose")}>Propose</button></Show>
          <button class="btn ghost" type="button" disabled={busy()} onClick={cancel}>{defined() ? "Set it later" : "Cancel"}</button>
        </div>
      </Show>
      <Show when={start.error}><div class="actions"><button class="btn ghost" type="button" onClick={cancel}>Close</button></div></Show>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
    </form>
  );
}

interface SecretEvent { id: number; at: string; kind: string; actor: string | null; via: string | null; version: number | null; host: string | null; reason: string | null }

/** One recorded event in words; never a value (the record holds none). */
function eventText(e: SecretEvent): string {
  const who = e.actor ? `@${e.actor}` : e.via ? `Mue (${e.via})` : "Mue", v = e.version ? `v${e.version}` : "the value";
  switch (e.kind) {
    case "secret.set": return `${who} set ${v}`;
    case "secret.revealed": return `${who} revealed the value`;
    case "secret.deleted": return `${who} cleared ${v}`;
    case "secret.delivered": return `${v} delivered to ${who}${e.host ? ` on ${e.host}` : ""}`;
    case "secret.refused": return `Not delivered to ${who}: ${e.reason ?? "refused"}`;
    default: return `${e.kind} by ${who}`;
  }
}

/** Who set, revealed, cleared and received the secret, newest first. `at`: bumped when this pane did something. */
function SecretActivity(props: { name: string; at: unknown }) {
  const [limit, setLimit] = createSignal(20);
  const [events, { refetch }] = createResource(limit, (n) => api<SecretEvent[]>("secrets.events", { name: props.name }, undefined, { limit: String(n) }));
  const rows = kept(events);
  createEffect(on(() => props.at, () => void refetch(), { defer: true }));
  createEffect(on(changes, (c) => c.n && c.config && void refetch(), { defer: true }));
  return (
    <section class="secret-activity" aria-label={`Activity of ${props.name}`}>
      <h3 class="section-heading">Activity</h3>
      <p class="muted small">Every set, reveal, clear and delivery is recorded with who and when, never the value. <button type="button" class="link-btn" disabled={events.loading} onClick={() => void refetch()}>Refresh</button></p>
      <Show when={rows.error()}><div class="error small" role="alert">{problemText(rows.error())}</div></Show>
      <ul class="secret-events">
        <For each={rows() ?? []} fallback={<li class="muted small">{events.loading ? "Loading…" : "Nothing recorded yet."}</li>}>{(e) => (
          <li class="small"><span class={e.kind === "secret.refused" ? "error" : ""}>{eventText(e)}</span><time class="muted" dateTime={e.at} title={new Date(e.at).toLocaleString()}>{agoText(e.at)}</time></li>
        )}</For>
      </ul>
      <Show when={limit() < 100 && (rows()?.length ?? 0) >= limit()}><button type="button" class="link-btn small" disabled={events.loading} onClick={() => setLimit(100)}>Show more</button></Show>
    </section>
  );
}

export function SecretPanel(props: { secret: SecretRow; onChanged: () => void; onRemoved: (text: string) => void; onOpen?: () => void; onEditSource?: (() => void) | undefined }) {
  let input: HTMLTextAreaElement | undefined;
  let valueEl: HTMLPreElement | undefined;
  const [typed, setTyped] = createSignal(false);
  const [shown, setShown] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [msg, setMsg] = createSignal("");
  const [err, setErr] = createSignal("");
  const [mode, setMode] = createSignal<"view" | "edit" | "remove">("view");
  const [clearToo, setClearToo] = createSignal(true);
  const [acted, setActed] = createSignal(0);
  // Bumped by every hide: a reveal that answers after a hide, after leaving or after losing the grant writes nothing.
  let generation = 0;
  const hide = () => {
    generation++;
    if (valueEl) valueEl.textContent = "";
    setShown(false);
  };
  // Losing reveal (a config change) unmounts the value's node: wipe it and its state before that happens.
  createEffect(on(() => props.secret.can.reveal && props.secret.set, (ok) => !ok && hide(), { defer: true }));
  window.addEventListener("pagehide", hide);
  onCleanup(() => {
    window.removeEventListener("pagehide", hide);
    hide();
  });

  const save = async (e: Event) => {
    e.preventDefault();
    const value = typedValue(input);
    if (busy() || !value) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      // Ask against the server's state, not this pane's: someone else may have set it since the list was loaded.
      const live = (await api<SecretRow[]>("secrets.list")).find((s) => s.name === props.secret.name);
      if (live?.set !== props.secret.set || live?.version !== props.secret.version) props.onChanged();
      if ((live?.set || props.secret.set) && !confirm(`Rotate ${props.secret.name}? New runs get the new value; the previous one stays usable for a day by runs that already hold it.`)) return;
      const r = await api<{ name: string; version: number }>("secrets.set", { name: props.secret.name }, { value });
      if (input) input.value = "";
      setTyped(false);
      hide();
      setMsg(`Saved ${r.name} v${r.version}.`);
      props.onChanged();
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setBusy(false);
    }
  };

  const reveal = async () => {
    if (busy() || !confirm(`Reveal the value of ${props.secret.name}? The server records that you revealed it.`)) return;
    setBusy(true); setErr(""); setMsg("");
    const asked = generation;
    try {
      const r = await api<{ value: string }>("secrets.reveal", { name: props.secret.name });
      if (asked !== generation) return;
      if (valueEl) valueEl.textContent = r.value;
      setShown(true);
      setActed(acted() + 1);
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    // Clearing a value with no definition takes the row off the list, and this pane with it: what is needed after is read now.
    const { name, defined } = props.secret, gone = props.onRemoved;
    if (busy() || !confirm(defined
      ? [`Clear the value of ${name}? Runs stop receiving it and nobody can reveal it.`, breaks(props.secret), "This cannot be undone. The definition stays."].filter(Boolean).join(" ")
      : `Clear the value of ${name}? Nothing defines it, so nobody can use it now. This cannot be undone.`)) return;
    setBusy(true); setErr(""); setMsg("");
    hide();
    try {
      const r = await api<{ kept: number }>("secrets.delete", { name });
      const said = `Cleared the value of ${name}.${r.kept ? ` ${KEPT}` : ""}`;
      if (!defined) return gone(said);
      setMsg(said);
      props.onChanged();
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setBusy(false);
    }
  };

  const open = (m: "view" | "edit" | "remove") => { hide(); setTyped(false); setErr(""); setMsg(""); setClearToo(true); setMode(m); if (m !== "view") props.onOpen?.(); };
  const remove = async (how: Mode) => {
    if (busy()) return;
    // The merge takes the secret off the list, and this pane with it: what is needed after it is read now.
    const { name, set } = props.secret, alsoClear = clearToo() && set, done = props.onRemoved;
    setBusy(true); setErr("");
    try {
      const { rev, source } = await readDefinitions();
      if (!readSecret(source, name)) throw new Error(`${name} is no longer defined in ${SECRETS_FILE}.`);
      const { status, warnings } = await sendDefinitions(rev, removeSecret(source, name), `Remove secret ${name}`, how);
      if (status === "proposed") {
        setMode("view");
        return void setMsg(PROPOSED);
      }
      let said = `Removed ${name}.`;
      if (alsoClear) {
        const cleared = await api<{ kept: number }>("secrets.delete", { name }).then((r) => (r.kept ? ` Its value is cleared. ${KEPT}` : " Its value is cleared."), (x) => ` Its value was not cleared (${problemText(x)}): it is still stored, listed as not defined.`);
        said += cleared;
      } else if (set) said += " Its value is still stored, listed as not defined.";
      done(withWarnings(said, warnings));
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(valueEl?.textContent ?? "");
      setMsg("Copied.");
    } catch {
      setMsg("Select the value and copy it.");
    }
  };

  return (
    <div class="secret-panel">
      <div class="editor-tabbar">
        <h2 class="editor-crumbs configuration-file-heading"><span class="muted">secrets</span><span class="crumb-sep" aria-hidden="true">›</span><span class="strong">{props.secret.name}</span></h2>
        <Show when={mode() === "view" && props.secret.defined && mayDefineSecrets()}>
          <div class="secret-actions">
            <button type="button" class="btn small" disabled={busy()} onClick={() => open("edit")}>Edit definition</button>
            <button type="button" class="btn small ghost danger" disabled={busy()} onClick={() => open("remove")}>Remove definition</button>
            <Show when={props.onEditSource}><button type="button" class="link-btn small" onClick={() => props.onEditSource?.()}>Edit in secrets.yaml</button></Show>
          </div>
        </Show>
      </div>
      <Show when={mode() !== "edit"} fallback={<SecretForm name={props.secret.name} onCancel={() => open("view")} onDone={(_n, text) => { open("view"); setMsg(text); props.onChanged(); }} />}>
      <Show when={mode() === "remove"}>
        <section class="secret-remove" role="group" aria-label={`Remove ${props.secret.name}`}>
          <p>Remove <strong>{props.secret.name}</strong> from {SECRETS_FILE}? Nobody can use, set or reveal it after that. It is refused while a channel or another file still names it.</p>
          <Show when={props.secret.set}><label class="check"><input type="checkbox" checked={clearToo()} disabled={busy()} onChange={(e) => setClearToo(e.currentTarget.checked)} /> Also clear its stored value (when applied now; a proposal leaves it stored)</label>
            <Show when={clearToo() && breaks(props.secret)}>{(text) => <p class="muted small">{text()}</p>}</Show></Show>
          <div class="actions">
            <button type="button" class="btn danger" disabled={busy()} onClick={() => void remove("merge")}>{busy() ? "Removing…" : "Remove and apply"}</button>
            <button type="button" class="btn" disabled={busy()} onClick={() => void remove("propose")}>Propose removal</button>
            <button type="button" class="btn ghost" disabled={busy()} onClick={() => open("view")}>Cancel</button>
          </div>
        </section>
      </Show>
      <Show when={props.secret.defined} fallback={
        <section class="secret-remove" role="group" aria-label={`Stored value of ${props.secret.name}`}>
          <p><strong>{props.secret.name}</strong> is not defined in {SECRETS_FILE}, but its value (v{props.secret.version}) is still stored. Nobody can use or reveal it now; defining the name again gives it to whoever that definition names.</p>
          <div class="actions"><button type="button" class="btn danger" disabled={busy()} onClick={() => void clear()}>Clear value</button></div>
        </section>
      }>
      <Show when={props.secret.description}><p>{props.secret.description}</p></Show>
      <dl class="secret-facts">
        <div><dt class="muted small">Value</dt><dd>{props.secret.set ? <>v{props.secret.version}<Show when={props.secret.set_at}>{(at) => <> · set <time dateTime={at()} title={new Date(at()).toLocaleString()}>{agoText(at())}</time></>}</Show></> : <span class="pill warn">Not set</span>}</dd></div>
        <Show when={props.secret.delivery !== "server"} fallback={<div><dt class="muted small">Delivered to</dt><dd>no run: only Mue itself uses it <span class="muted small">(server)</span></dd></div>}>
        <div><dt class="muted small">Delivered as</dt><dd><code>${props.secret.var}</code> <span class="muted small">({props.secret.delivery})</span></dd></div>
        <div><dt class="muted small">Delivered to</dt><dd>{[props.secret.agent_visible && "agents' runs", props.secret.script_env && "code steps"].filter(Boolean).join(" and ") || "no run"}</dd></div>
        </Show>
      </dl>

      <h3 class="section-heading">Who holds it</h3>
      <div class="secret-grants" role="table" aria-label={`Grants on ${props.secret.name}`}>
        <For each={props.secret.delivery === "server" ? SERVER_GRANTS : GRANTS}>{([g, label, help]) => (
          <div class="secret-grant" role="row">
            <div role="rowheader"><span class="strong">{label}</span><div class="muted small">{help}</div></div>
            <div role="cell" class="chips">
              <For each={props.secret.grants[g] ?? []} fallback={<span class="muted small">Nobody</span>}>{(p) => <span class="chip">{p}</span>}</For>
            </div>
          </div>
        )}</For>
      </div>

      <Show when={props.secret.can.set}>
        <form class="secret-set" aria-label={`Set ${props.secret.name}`} onSubmit={save}>
          <h3 class="section-heading">{props.secret.set ? "Rotate the value" : "Set the value"}</h3>
          <label>New value <span class="muted small">(write-only: it is never shown back)</span>
            <ValueBox ref={(el) => (input = el)} readOnly={busy()} onTyped={setTyped} />
          </label>
          <div class="actions"><button class="btn primary" type="submit" disabled={busy() || !typed()}>{busy() ? "Saving…" : props.secret.set ? "Rotate" : "Set value"}</button>
            <Show when={props.secret.set}><button class="btn danger" type="button" disabled={busy()} onClick={() => void clear()}>Clear value</button></Show></div>
        </form>
      </Show>

      <Show when={props.secret.can.reveal && props.secret.set}>
        <section class="secret-reveal" aria-label={`Reveal ${props.secret.name}`}>
          <h3 class="section-heading">Reveal</h3>
          <p class="muted small">Each reveal is recorded as a <code>secret.revealed</code> event with your handle and the time, never the value.</p>
          <pre ref={valueEl} class="code secret-value" hidden={!shown()} aria-label={`Value of ${props.secret.name}`} />
          <div class="actions">
            <Show when={shown()} fallback={<button class="btn" type="button" disabled={busy()} onClick={reveal}>Reveal value</button>}>
              <button class="btn" type="button" onClick={copy}>Copy</button>
              <button class="btn ghost" type="button" onClick={() => { hide(); setMsg(""); }}>Hide</button>
            </Show>
          </div>
        </section>
      </Show>

      <Show when={!props.secret.can.set && !(props.secret.can.reveal && props.secret.set)}>
        <p class="muted small secret-none">{props.secret.can.reveal ? "No value is set yet: someone who holds edit sets it." : "You may not set or reveal this secret."}</p>
      </Show>
      </Show>
      <Show when={msg()}><div class="ok" role="status">{msg()}</div></Show>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={props.secret.can.audit}><SecretActivity name={props.secret.name} at={`${props.secret.version} ${acted()}`} /></Show>
      </Show>
    </div>
  );
}

/** The Secrets page: what secrets the viewer holds a grant on (an admin: all of them), one secret's pane, and a new one's form. */
export function SecretsPage() {
  const [sp] = useSearchParams();
  const go = useNavigate();
  const selected = () => (typeof sp["secret"] === "string" ? sp["secret"] : "");
  const creating = () => sp["new"] !== undefined && mayDefineSecrets();
  // Metadata only: secrets.list never carries a value.
  const [list, { refetch }] = createResource(() => api<SecretRow[]>("secrets.list"));
  const secrets = kept(list);
  const row = () => secrets()?.find((s) => s.name === selected());
  createEffect(on(changes, (c) => c.n && c.config && void refetch(), { defer: true }));
  // What the last action did, shown until the viewer goes on to something else.
  const [notice, setNotice] = createSignal<{ text: string; at: string } | null>(null);
  const here = () => (creating() ? "new" : selected());
  const show = async (name: string, text: string) => {
    await refetch();
    setNotice({ text, at: name });
    go(name ? `/secrets?secret=${encodeURIComponent(name)}` : "/secrets");
  };
  let pane: HTMLDivElement | undefined;
  createEffect(on(here, (h) => {
    if (notice() && notice()!.at !== h) setNotice(null);
    if (h) requestAnimationFrame(() => pane?.focus());
  }));
  return (
    <div class="page config secrets-page" classList={{ "has-selection": !!here() }}>
      <header class="page-head">
        <div><h1>Secrets</h1><p class="page-intro">Keys and passwords that runs and connections use. Values are stored encrypted; who holds them is configuration.</p></div>
        <Show when={mayDefineSecrets()}><div class="actions"><A class="btn primary" href="/secrets?new=1"><Icon name="plus" />New secret</A></div></Show>
      </header>
      <div class="split">
        <nav class="secret-list" aria-label="Secrets">
          <Show when={secrets.error()}><div class="error small" role="alert">{problemText(secrets.error())}</div></Show>
          <For each={secrets() ?? []} fallback={<p class="muted small">{list.loading ? "Loading secrets…" : mayDefineSecrets() ? "No secrets yet." : "No secrets you hold a grant on."}</p>}>{(s) => (
            <A class="secret-link" href={`/secrets?secret=${encodeURIComponent(s.name)}`} classList={{ on: selected() === s.name }} aria-current={selected() === s.name ? "page" : undefined}>
              <Icon name="lock" /><span class="secret-link-name">{s.name}</span><Show when={!s.defined}><span class="pill warn">Not defined</span></Show><Show when={s.set} fallback={<span class="pill warn">Not set</span>}><span class="muted small">v{s.version}</span></Show>
            </A>
          )}</For>
        </nav>
        <div ref={pane} class="editor" tabIndex={-1} role="region" aria-label={creating() ? "New secret" : selected() ? `Secret: ${selected()}` : "Secret"}>
          <A class="secret-back small" href="/secrets"><Icon name="chevron" />All secrets</A>
          <Show when={notice()}>{(n) => <div class="ok" role="status">{n().text}</div>}</Show>
          <Show when={!creating()} fallback={<><h2>New secret</h2><SecretForm onCancel={() => go("/secrets")} onDone={(name, text, mode) => void show(mode === "merge" ? name : "", text)} /></>}>
            <Show when={selected()} fallback={<div class="editor-empty"><Icon name="lock" /><p class="strong">{secrets()?.length ? "Pick a secret" : "No secrets yet"}</p><p class="muted small"><Show when={mayDefineSecrets()} fallback="An admin defines secrets and says who holds them.">Set its value, change who holds it and see who used it, or <A href="/secrets?new=1">add a new one</A>.</Show></p></div>}>
              {/* Keyed by name, not by row: a refetch after a set keeps the pane (and its status line); another secret starts fresh. */}
              <Show when={row() ? selected() : ""} keyed fallback={<p class="muted">{list.loading ? "Loading secret…" : `No secret named ${selected()} that you hold a grant on.`}</p>}>
                {(_name: string) => <SecretPanel secret={row()!} onChanged={() => { setNotice(null); void refetch(); }} onRemoved={(text) => void show("", text)} onOpen={() => setNotice(null)} onEditSource={() => go(`/config?path=${SECRETS_FILE}`)} />}
              </Show>
            </Show>
          </Show>
        </div>
      </div>
    </div>
  );
}
