// Databases (ADR 0012): a phpMyAdmin-style window on the databases Mue manages. Everything here runs as the member's
// own database user on the server; hidden fields arrive as **** and every statement lands in the query log.
import { A, useParams } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js";
import { ago, api, ApiError } from "../api.ts";
import { Icon } from "../icons.tsx";
import { loaded } from "../resource.ts";
import { accept, complete, type Completion, type SchemaTable } from "../sql-complete.ts";
import { me } from "../store.ts";
import { Empty } from "./common.tsx";

interface DbRow {
  name: string; title: string; description: string; engine: string; mode: string; degraded: boolean; runs_as?: string | null; access: string | null; masked: boolean | null; hidden_columns: number; review: boolean;
  roles: { name: string; access: string; schemas: string[]; tables: string[] | null }[];
  target?: string; all_roles?: { name: string; access: string; login: string | null; members: string[]; schemas: string[]; tables: string[] | null }[];
  mask?: { columns: string[]; reveal: string[] }; last_sync?: { status: string; degraded: boolean; finished_at: string | null; error: string | null } | null;
}
interface Result { columns: string[]; rows: unknown[][]; affected: number | null; truncated: boolean; masked?: boolean; duration_ms?: number; query_id?: string }

const problem = (e: unknown) => (e instanceof ApiError ? `${e.problem["title"] ?? e.message}${e.problem["hint"] ? ` (${e.problem["hint"]})` : ""}` : String(e));
const MODES: Record<string, string> = { provision: "each member has their own database user", proxy: "members run as shared logins", auto: "own users where Mue could create them" };
const accessText = (a: string | null) => (a === "read" ? "read" : a === "write" ? "read and write" : a === "admin" ? "administer" : a === "login" ? "use the login's own rights on" : "review");
const since = (d: string | null | undefined) => (ago(d) === "now" ? "just now" : `${ago(d)} ago`);
const show = (v: unknown) => (v === null || v === undefined ? "NULL" : typeof v === "object" ? JSON.stringify(v) : String(v));

export function DatabasesPage() {
  const [list] = createResource(() => api<DbRow[]>("databases.list"));
  return (
    <div class="page">
      <div class="page-head"><div><h1>Databases</h1><p class="page-intro">Your queries run as your own database user, or as the login an administrator mapped your role to. Mue holds every password, hidden fields read ****, and every statement is logged under your name.</p></div></div>
      <Show when={loaded(list)} fallback={<Show when={list.error}><p class="error">{problem(list.error)}</p></Show>}>{(rows) => (
        <Show when={rows().length} fallback={<Empty text="No databases for you yet" detail="An administrator adds one as databases/<name>.yaml in Configuration and gives you a role in it." />}>
          <div class="db-cards">
            <For each={rows()}>{(d) => (
              <A href={`/db/${d.name}`} class="card db-card">
                <div class="card-head"><Icon name="database" /><strong>{d.title}</strong><span class="pill">{d.engine}</span><Show when={d.mode !== "provision"}><span class="pill">{d.mode}</span></Show><Show when={d.degraded}><span class="pill warn">needs attention</span></Show></div>
                <Show when={d.description}><p class="muted small">{d.description}</p></Show>
                <p class="small">{d.access === "login" ? `You run as ${d.runs_as}, with its own rights` : d.access ? `You ${accessText(d.access)} it` : "You review its log"}
                  {d.masked ? " · hidden fields masked" : d.hidden_columns && d.access ? " · hidden fields shown to you" : ""}</p>
              </A>
            )}</For>
          </div>
        </Show>
      )}</Show>
    </div>
  );
}

type Tab = "browse" | "sql" | "log" | "access";

export function DatabasePage() {
  const params = useParams();
  const name = () => params["name"]!;
  const [list, { refetch: refetchList }] = createResource(() => api<DbRow[]>("databases.list"));
  const db = createMemo(() => loaded(list)?.find((d) => d.name === name()));
  const [schema] = createResource(() => (db()?.access ? name() : null), (n) => api<{ engine: string; access: string; masked: boolean; tables: SchemaTable[] }>("databases.schema", { name: n }));
  const [tab, setTab] = createSignal<Tab>("browse");
  const current = () => (db()?.access ? tab() : tab() === "browse" || tab() === "sql" ? "log" : tab());
  const tabs = (): [Tab, string][] => [...(db()?.access ? [["browse", "Browse"], ["sql", "SQL"]] as [Tab, string][] : []), ["log", "Query log"], ["access", "Access"]];
  return (
    <div class="page db-page">
      <Show when={loaded(list)} fallback={<Show when={list.error}><p class="error">{problem(list.error)}</p></Show>}>
        <Show when={db()} fallback={<Empty text="This database isn't available to you" detail="You hold no role on it and don't review it." />}>{(d) => (
          <>
            <p class="muted small db-crumb"><A href="/db">Databases</A></p>
            <div class="page-head compact-head"><div>
              <h1>{d().title}</h1>
              <p class="page-intro">{d().engine} · {MODES[d().mode] ?? d().mode}{d().access ? ` · your access: ${d().access === "login" ? `${d().runs_as}'s rights` : d().access}` : " · reviewer"}{d().masked ? " · hidden fields read ****" : ""}</p>
              <Show when={d().degraded}><p class="db-warn small" role="status"><Icon name="alert" /> The last provisioning pass did not finish everything. {d().mode === "auto" ? "Members without a login of their own, and anyone with hidden fields, are refused until it does." : ""} See Access.</p></Show>
            </div></div>
            <div class="tabs" role="tablist">
              <For each={tabs()}>{([k, label]) => <button class="tab" classList={{ on: current() === k }} role="tab" aria-selected={current() === k} onClick={() => setTab(k)}>{label}</button>}</For>
            </div>
            <Show when={schema.error}><p class="error">{problem(schema.error)}</p></Show>
            <Show when={current() === "browse"}><Browse name={name()} tables={loaded(schema)?.tables ?? []} access={d().access ?? "read"} /></Show>
            <Show when={current() === "sql"}><SqlConsole name={name()} tables={loaded(schema)?.tables ?? []} engine={d().engine} /></Show>
            <Show when={current() === "log"}><QueryLog name={name()} review={d().review} /></Show>
            <Show when={current() === "access"}><Access db={d()} onSynced={() => void refetchList()} /></Show>
          </>
        )}</Show>
      </Show>
    </div>
  );
}

/** A result grid. `edit` makes non-key, visible cells editable with a double click (Enter saves, Escape cancels). */
function Grid(props: { r: Result; masked?: Set<string>; edit?: (row: unknown[], column: number, value: string) => Promise<void> }) {
  const [editing, setEditing] = createSignal<{ row: number; col: number } | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [err, setErr] = createSignal("");
  const save = async (row: unknown[], col: number, value: string) => {
    setSaving(true);
    setErr("");
    try {
      await props.edit!(row, col, value);
      setEditing(null);
    } catch (e) {
      setErr(problem(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
      <div class="db-grid-wrap">
        <table class="db-grid">
          <thead><tr><For each={props.r.columns}>{(c) => <th scope="col">{c}<Show when={props.masked?.has(c)}> <Icon name="lock" /></Show></th>}</For></tr></thead>
          <tbody>
            <For each={props.r.rows}>{(row, i) => (
              <tr>
                <For each={row}>{(v, j) => {
                  const col = () => props.r.columns[j()]!;
                  const hidden = () => v === "****" && !!props.masked?.has(col());
                  const editable = () => !!props.edit && !hidden() && !props.masked?.has(col());
                  return (
                    <td classList={{ null: v === null, masked: hidden(), editable: editable() }} title={editable() ? "Double-click to edit" : undefined}
                      onDblClick={() => editable() && setEditing({ row: i(), col: j() })}>
                      <Show when={editing()?.row === i() && editing()?.col === j()} fallback={show(v)}>
                        <input class="db-cell-input" value={v === null ? "" : show(v)} disabled={saving()} aria-label={`New value for ${col()}`} ref={(el) => queueMicrotask(() => el.focus())}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") setEditing(null);
                            if (e.key === "Enter") void save(row, j(), e.currentTarget.value);
                          }} />
                      </Show>
                    </td>
                  );
                }}</For>
              </tr>
            )}</For>
          </tbody>
        </table>
      </div>
    </>
  );
}

function Browse(props: { name: string; tables: SchemaTable[]; access: string }) {
  const [filter, setFilter] = createSignal("");
  const [table, setTable] = createSignal<SchemaTable | null>(null);
  const [offset, setOffset] = createSignal(0);
  const [order, setOrder] = createSignal<{ column: string; desc: boolean } | null>(null);
  const limit = 50;
  const key = () => (table() ? { t: `${table()!.schema}.${table()!.name}`, o: offset(), ord: order() } : null);
  const [page, { refetch }] = createResource(key, (k) => api<Result & { table: SchemaTable; masked: boolean }>("databases.rows", { name: props.name }, undefined, { table: k.t, limit: String(limit), offset: String(k.o), order: k.ord?.column, dir: k.ord?.desc ? "desc" : undefined }));
  const shown = () => props.tables.filter((t) => `${t.schema}.${t.name}`.toLowerCase().includes(filter().toLowerCase()));
  const masked = () => new Set((table()?.columns ?? []).filter((c) => c.masked).map((c) => c.name));
  const keys = () => (table()?.columns ?? []).filter((c) => c.pk).map((c) => c.name);
  const canEdit = () => props.access !== "read" && keys().length > 0 && table()?.kind !== "view";
  const edit = async (row: unknown[], col: number, value: string) => {
    const r = loaded(page)!;
    const column = r.columns[col]!;
    if (keys().includes(column)) throw new Error("Key columns are not edited here: use the SQL tab");
    const key = Object.fromEntries(keys().map((k) => [k, row[r.columns.indexOf(k)]]));
    const old = row[col];
    // Keep numbers numbers; an empty cell that was NULL stays NULL.
    const v = typeof old === "number" && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : value === "" && old === null ? null : value;
    await api("databases.edit", { name: props.name }, { table: `${table()!.schema}.${table()!.name}`, key, set: { [column]: v } });
    await refetch();
  };
  const sortBy = (c: string) => {
    setOrder((o) => (o?.column === c ? { column: c, desc: !o.desc } : { column: c, desc: false }));
    setOffset(0);
  };
  return (
    <div class="db-layout">
      <aside class="db-tables" aria-label="Tables">
        <input type="search" placeholder="Filter tables" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} aria-label="Filter tables" />
        <Show when={props.tables.length} fallback={<p class="muted small">No tables you can reach.</p>}>
          <ul>
            <For each={shown()}>{(t) => (
              <li><button class="db-table-btn" aria-current={table() === t ? "true" : undefined} onClick={() => { setTable(t); setOffset(0); setOrder(null); }}>
                <span>{t.schema === "public" || t.schema === "main" ? t.name : `${t.schema}.${t.name}`}</span>
                <Show when={t.kind === "view"}><span class="pill">view</span></Show>
                <Show when={t.columns.some((c) => c.masked)}><Icon name="lock" /></Show>
              </button></li>
            )}</For>
          </ul>
        </Show>
      </aside>
      <section class="db-main">
        <Show when={table()} fallback={<p class="muted">Choose a table to browse it.</p>}>{(t) => (
          <>
            <div class="db-toolbar">
              <strong>{t().name}</strong>
              <span class="muted small">{t().columns.length} columns{canEdit() ? " · double-click a cell to edit it" : props.access === "read" ? " · read only" : ""}</span>
              <span class="db-sort">
                <label class="small">Sort by <select value={order()?.column ?? ""} onChange={(e) => (e.currentTarget.value ? sortBy(e.currentTarget.value) : setOrder(null))}>
                  <option value="">(none)</option>
                  <For each={t().columns}>{(c) => <option value={c.name}>{c.name}</option>}</For>
                </select></label>
                <Show when={order()}><button class="btn small ghost" onClick={() => setOrder((o) => o && { ...o, desc: !o.desc })}>{order()!.desc ? "Descending" : "Ascending"}</button></Show>
              </span>
            </div>
            <Show when={page.error}><p class="error">{problem(page.error)}</p></Show>
            <Show when={loaded(page)}>{(r) => (
              <>
                <Grid r={r()} masked={masked()} {...(canEdit() ? { edit } : {})} />
                <div class="db-pager">
                  <button class="btn small" disabled={offset() === 0} onClick={() => setOffset(Math.max(0, offset() - limit))}>Previous</button>
                  <span class="muted small">Rows {r().rows.length ? offset() + 1 : 0}–{offset() + r().rows.length}{r().duration_ms !== undefined ? ` · ${r().duration_ms} ms` : ""}</span>
                  <button class="btn small" disabled={r().rows.length < limit} onClick={() => setOffset(offset() + limit)}>Next</button>
                </div>
              </>
            )}</Show>
            <details class="db-columns"><summary class="small">Columns</summary>
              <ul class="small"><For each={t().columns}>{(c) => <li><code>{c.name}</code> <span class="muted">{c.type}{c.pk ? " · key" : ""}{c.masked ? " · hidden from you" : ""}</span></li>}</For></ul>
            </details>
          </>
        )}</Show>
      </section>
    </div>
  );
}

/** Where the caret sits inside a textarea, by measuring a mirror of its text up to the caret. */
function caretPoint(el: HTMLTextAreaElement, pos: number): { left: number; top: number } {
  const style = getComputedStyle(el);
  const mirror = document.createElement("div");
  for (const p of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "paddingTop", "paddingLeft", "paddingRight", "paddingBottom", "borderTopWidth", "borderLeftWidth", "boxSizing", "tabSize"] as const) mirror.style[p] = style[p];
  Object.assign(mirror.style, { position: "absolute", visibility: "hidden", whiteSpace: "pre-wrap", wordWrap: "break-word", width: `${el.clientWidth}px`, top: "0", left: "0" });
  mirror.textContent = el.value.slice(0, pos);
  const mark = document.createElement("span");
  mark.textContent = "​";
  mirror.appendChild(mark);
  document.body.appendChild(mirror);
  const point = { left: mark.offsetLeft - el.scrollLeft, top: mark.offsetTop - el.scrollTop + parseFloat(style.lineHeight || "20") };
  mirror.remove();
  return point;
}

function SqlConsole(props: { name: string; tables: SchemaTable[]; engine: string }) {
  let input: HTMLTextAreaElement | undefined;
  const [sql, setSql] = createSignal("");
  const [result, setResult] = createSignal<Result | null>(null);
  const [err, setErr] = createSignal("");
  const [running, setRunning] = createSignal(false);
  const [ac, setAc] = createSignal<(Completion & { at: { left: number; top: number } }) | null>(null);
  const [active, setActive] = createSignal(0);
  const defaultSchema = () => (props.engine === "postgres" ? "public" : props.engine === "sqlite" ? "main" : props.tables[0]?.schema ?? "");
  const masked = () => new Set(props.tables.flatMap((t) => t.columns.filter((c) => c.masked).map((c) => c.name)));

  const suggest = (explicit: boolean) => {
    if (!input) return;
    const pos = input.selectionStart;
    if (pos !== input.selectionEnd) return setAc(null);
    const c = complete(input.value, pos, props.tables, defaultSchema(), explicit);
    setActive(0);
    setAc(c ? { ...c, at: caretPoint(input, c.from) } : null);
  };
  const choose = (i: number) => {
    const c = ac();
    if (!c || !input) return;
    const r = accept(input.value, c, c.items[i]!);
    setSql(r.text);
    input.value = r.text;
    input.setSelectionRange(r.caret, r.caret);
    input.focus();
    setAc(null);
  };
  const run = async () => {
    if (!input) return;
    // A selection runs on its own, as in most SQL tools.
    const text = input.selectionStart !== input.selectionEnd ? input.value.slice(input.selectionStart, input.selectionEnd) : input.value;
    if (!text.trim()) return;
    setRunning(true);
    setErr("");
    setAc(null);
    try {
      setResult(await api<Result>("databases.query", { name: props.name }, { sql: text }));
    } catch (e) {
      setResult(null);
      setErr(problem(e));
    } finally {
      setRunning(false);
    }
  };
  const onKey: JSX.EventHandler<HTMLTextAreaElement, KeyboardEvent> = (e) => {
    const c = ac();
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void run();
      return;
    }
    if (e.ctrlKey && (e.key === " " || e.code === "Space")) {
      e.preventDefault();
      suggest(true);
      return;
    }
    if (!c) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = c.items.length;
      setActive((i) => (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      choose(active());
    } else if (e.key === "Escape") {
      e.preventDefault();
      setAc(null);
    }
  };
  return (
    <div class="db-sql">
      <div class="sql-editor">
        <textarea ref={input} class="sql-input" spellcheck={false} rows={8} value={sql()} placeholder={`SELECT * FROM ${props.tables[0]?.name ?? "table"} LIMIT 10`}
          role="combobox" aria-label="SQL" aria-autocomplete="list" aria-expanded={!!ac()} aria-controls="sql-suggestions" aria-activedescendant={ac() ? `sql-s-${active()}` : undefined}
          onInput={(e) => { setSql(e.currentTarget.value); suggest(false); }} onKeyDown={onKey} onBlur={() => setTimeout(() => setAc(null), 120)} onClick={() => setAc(null)} />
        <Show when={ac()}>{(c) => (
          <ul id="sql-suggestions" class="ac-popup" role="listbox" aria-label="Suggestions" style={{ left: `${Math.max(0, Math.min(c().at.left, (input?.clientWidth ?? 400) - 344))}px`, top: `${c().at.top + 4}px` }}>
            <For each={c().items}>{(s, i) => (
              <li id={`sql-s-${i()}`} role="option" aria-selected={active() === i()} class="ac-item" classList={{ on: active() === i() }}
                onMouseDown={(e) => { e.preventDefault(); choose(i()); }} onMouseMove={() => setActive(i())}
                ref={(el) => { if (active() === i()) queueMicrotask(() => el.scrollIntoView({ block: "nearest" })); }}>
                <span class={`ac-kind ac-${s.kind}`} aria-hidden="true">{s.kind === "keyword" ? "K" : s.kind === "table" ? "T" : s.kind === "column" ? "C" : "ƒ"}</span>
                <span class="ac-label">{s.label}</span><span class="ac-detail">{s.detail}</span>
              </li>
            )}</For>
          </ul>
        )}</Show>
      </div>
      <div class="db-toolbar">
        <button class="btn primary small" onClick={() => void run()} disabled={running()}><Icon name="play" />{running() ? "Running…" : "Run"}</button>
        <span class="muted small">Ctrl+Enter runs (a selection runs alone) · Ctrl+Space suggests · runs as your own database user and is logged</span>
      </div>
      <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
      <Show when={result()}>{(r) => (
        <>
          <p class="muted small" role="status">{r().columns.length ? `${r().rows.length} row${r().rows.length === 1 ? "" : "s"}${r().truncated ? " (cut at the row limit)" : ""}` : `${r().affected ?? 0} row${r().affected === 1 ? "" : "s"} affected`}{r().duration_ms !== undefined ? ` · ${r().duration_ms} ms` : ""}{r().masked ? " · hidden fields read ****" : ""}</p>
          <Show when={r().columns.length}><Grid r={r()} masked={masked()} /></Show>
        </>
      )}</Show>
    </div>
  );
}

interface LogRow { id: string; member: string | null; username: string | null; proxied: boolean; via: string; statement: string; kind: string; status: string; error: string | null; rows_returned: number | null; rows_affected: number | null; duration_ms: number | null; masked: boolean; started_at: string; claim_id: string | null; session_kind: string }

function QueryLog(props: { name: string; review: boolean }) {
  const [since, setSince] = createSignal("24h");
  const [member, setMember] = createSignal("");
  const [status, setStatus] = createSignal("");
  const [rows, { refetch }] = createResource(() => ({ s: since(), m: member(), st: status() }), (f) => api<LogRow[]>("databases.logs", {}, undefined, { database: props.name, since: f.s || undefined, member: f.m || undefined, status: f.st || undefined, limit: "200" }));
  return (
    <>
      <p class="muted small">{props.review ? "Every statement run on this database through Mue, by member." : "Your own statements on this database."}</p>
      <div class="db-toolbar">
        <label class="small">Since <select value={since()} onChange={(e) => setSince(e.currentTarget.value)}><option value="1h">1 hour</option><option value="24h">24 hours</option><option value="7d">7 days</option><option value="">All</option></select></label>
        <Show when={props.review}><label class="small">Member <input value={member()} placeholder="handle" onChange={(e) => setMember(e.currentTarget.value.trim())} /></label></Show>
        <label class="small">Status <select value={status()} onChange={(e) => setStatus(e.currentTarget.value)}><option value="">Any</option><option value="ok">OK</option><option value="error">Error</option></select></label>
        <button class="btn small ghost" onClick={() => void refetch()}>Refresh</button>
      </div>
      <Show when={rows.error}><p class="error">{problem(rows.error)}</p></Show>
      <Show when={loaded(rows)}>{(list) => (
        <Show when={list().length} fallback={<Empty text="No statements in this window" />}>
          <div class="db-grid-wrap">
            <table class="db-grid db-log">
              <thead><tr><th scope="col">When</th><th scope="col">Member</th><th scope="col">Via</th><th scope="col">Kind</th><th scope="col">Status</th><th scope="col">ms</th><th scope="col">Rows</th><th scope="col">Statement</th></tr></thead>
              <tbody><For each={list()}>{(x) => (
                <tr classList={{ bad: x.status !== "ok" }}>
                  <td title={x.started_at}>{ago(x.started_at)}</td>
                  <td>@{x.member ?? "?"}{x.session_kind === "claim" ? " (agent run)" : ""}<Show when={x.proxied}><div class="muted">as {x.username}</div></Show></td>
                  <td>{x.via}</td><td>{x.kind}</td><td>{x.status}</td><td>{x.duration_ms ?? ""}</td><td>{x.rows_returned ?? x.rows_affected ?? ""}</td>
                  <td class="db-stmt"><code>{x.statement}</code><Show when={x.error}><div class="error">{x.error}</div></Show></td>
                </tr>
              )}</For></tbody>
            </table>
          </div>
        </Show>
      )}</Show>
    </>
  );
}

function Access(props: { db: DbRow; onSynced: () => void }) {
  const admin = () => ["owner", "admin"].includes(me()?.role ?? "");
  const [out, setOut] = createSignal<{ dry_run: boolean; degraded: boolean; actions: string[] } | null>(null);
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [history, { refetch }] = createResource(() => (props.db.review ? props.db.name : null), (n) => api<{ started_at: string; status: string; dry_run: boolean; degraded: boolean; actions: { summary: string; error?: string }[]; error: string | null }[]>("databases.syncs", { name: n }));
  const sync = async (dry: boolean) => {
    setBusy(true);
    setErr("");
    try {
      setOut(await api("databases.sync", { name: props.db.name }, { dry_run: dry }));
      if (!dry) props.onSynced();
      await refetch();
    } catch (e) {
      setErr(problem(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <h2 class="section-heading">Your access</h2>
      <Show when={props.db.roles.length} fallback={<p class="muted">You hold no role here; you review its log.</p>}>
        <ul><For each={props.db.roles}>{(r) => <li><strong>{r.name}</strong>: {r.access === "login" ? "whatever its login may do" : `${r.access} on ${r.tables?.join(", ") ?? `every table of ${r.schemas.join(", ")}`}`}</li>}</For></ul>
        <Show when={props.db.runs_as}><p class="muted small">You run as the database login <code>{props.db.runs_as}</code>: its own grants decide what you can do. Mue logs each statement under your name.</p></Show>
        <p class="muted small">{props.db.masked ? "Hidden fields read **** for you, on screen, in the CLI and for agents acting as you." : props.db.hidden_columns ? "Hidden fields are shown to you." : "This database hides no fields."}</p>
      </Show>
      <Show when={props.db.all_roles}>{(roles) => (
        <>
          <h2 class="section-heading">Roles</h2>
          <p class="muted small">{props.db.target} · {props.db.mode === "proxy" ? "proxy mode: nothing is provisioned; members run as the logins below, whose own grants decide, and every statement is logged under the member." : props.db.mode === "auto" ? "auto mode: Mue provisions what its admin user is allowed to; while a pass is incomplete, members fall back to their role's login." : "each member below has their own database user, created and kept in step with this configuration."}</p>
          <div class="db-grid-wrap"><table class="db-grid"><thead><tr><th scope="col">Role</th><th scope="col">Access</th><th scope="col">Reaches</th><th scope="col">Members</th><Show when={props.db.mode !== "provision"}><th scope="col">Login</th></Show></tr></thead>
            <tbody><For each={roles()}>{(r) => <tr><td>{r.name}</td><td>{r.access === "login" ? "the login's" : r.access}</td><td>{r.tables?.join(", ") ?? r.schemas.join(", ")}</td><td>{r.members.join(", ")}</td><Show when={props.db.mode !== "provision"}><td>{r.login ?? (props.db.mode === "auto" ? "(none: refused while degraded)" : "")}</td></Show></tr>}</For></tbody></table></div>
          <Show when={props.db.mask?.columns.length}>
            <h2 class="section-heading">Hidden fields</h2>
            <p class="small"><code>{props.db.mask!.columns.join(", ")}</code></p>
            <p class="muted small">Shown only to {props.db.mask!.reveal.join(", ") || "nobody"}; everyone else reads ****.</p>
          </Show>
          <h2 class="section-heading">Provisioning</h2>
          <Show when={props.db.last_sync}>{(s) => <p class="small">Last pass {s().status === "ok" && s().degraded ? "incomplete" : s().status}, {since(s().finished_at)}{s().error ? `: ${s().error}` : ""}</p>}</Show>
          <Show when={admin()}>
            <div class="db-toolbar">
              <Show when={props.db.mode !== "proxy"} fallback={<button class="btn small primary" disabled={busy()} onClick={() => void sync(false)}>Check logins</button>}>
                <button class="btn small" disabled={busy()} onClick={() => void sync(true)}>Preview changes</button><button class="btn small primary" disabled={busy()} onClick={() => void sync(false)}>Sync now</button>
              </Show>
            </div>
          </Show>
          <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
          <Show when={out()}>{(o) => <div class="card"><strong>{props.db.mode === "proxy" ? "Checked the logins" : o().dry_run ? "Would change" : "Changed"}{o().degraded ? " (incomplete)" : ""}</strong><ul class="small"><For each={o().actions} fallback={<li>{props.db.mode === "proxy" ? "Every login connects." : "Nothing: the database matches the configuration."}</li>}>{(a) => <li>{a}</li>}</For></ul></div>}</Show>
          <Show when={loaded(history)?.length}>
            <details><summary class="small">Recent passes</summary>
              <ul class="small"><For each={loaded(history)}>{(h) => <li>{since(h.started_at)} · {h.status === "ok" && h.degraded ? "incomplete" : h.status}{h.dry_run ? " (preview)" : ""}{h.error ? `: ${h.error}` : h.actions.length ? `: ${h.actions.map((a) => a.summary).join("; ")}` : ""}</li>}</For></ul>
            </details>
          </Show>
        </>
      )}</Show>
    </>
  );
}
