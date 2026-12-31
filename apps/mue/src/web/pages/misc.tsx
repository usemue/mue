import { A, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { ago, agoText, api, ApiError, changes, problemText } from "../api.ts";
import { me } from "../store.ts";
import { PasskeySettings } from "../passkeys.tsx";
import { accountUse, SignInAccounts, type SignInAccount } from "../sign-in.tsx";
import { SignupRequests } from "../signups.tsx";
import { protectDraft } from "../unsaved.ts";
import { Icon } from "../icons.tsx";
import { ActionMenu, Avatar, DiskFree, Empty, ThreadRow, type ThreadSummary } from "./common.tsx";
import { OrgChart } from "./org-chart.tsx";
import { ConfigTree, DiffStat, FileDiff, FileGlyph } from "./config-explorer.tsx";
import { ancestors, fileTree } from "../config-tree.ts";
import { validConfigPath } from "../../domain/config.ts";
import { diskFree } from "../../domain/disk.ts";
import { environmentsText } from "../../domain/environment-advert.ts";
import { diffLines, diffStats } from "../line-diff.ts";
import { tarball } from "../tar.ts";
import { mayDefineSecrets, SecretPanel, type SecretRow } from "./secrets.tsx";
import { OwnAgentLink } from "./agent.tsx";
import { LinkedAccounts, useAllLinks } from "./link.tsx";
import { withItem } from "../swarm-board.ts";

/** A revision Mue made itself (ADR 0027): under which rule, and who asked. */
const revisionRule = (r: { rule: string; requested_by: string | null }) => r.rule === "people.sso_join" ? `@${r.requested_by} joined with their company's sign-in`
  : `${r.rule === "people.own_agent" ? "Mue made an own agent" : `Mue, ${r.rule}`}${r.requested_by ? ` for @${r.requested_by}` : ""}`;

function sessionLabel(device: string | null, kind: string): string {
  if (kind !== "browser") return device || "Command line";
  const browser = /Edg\//.test(device ?? "") ? "Edge" : /Firefox\//.test(device ?? "") ? "Firefox" : /Chrome\//.test(device ?? "") ? "Chrome" : /Safari\//.test(device ?? "") ? "Safari" : "Browser";
  const os = /Android/.test(device ?? "") ? "Android" : /iPhone/.test(device ?? "") ? "iPhone" : /iPad/.test(device ?? "") ? "iPad" : /Windows/.test(device ?? "") ? "Windows" : /Macintosh/.test(device ?? "") ? "macOS" : /Linux/.test(device ?? "") ? "Linux" : "unknown device";
  return `${browser} on ${os}`;
}

/** Suggest a handle from a display name: lower-case, spaces become dashes, anything a handle can't hold is dropped. */
function handleFor(name: string): string {
  return name.normalize("NFD").toLowerCase().trim().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/^-+/, "").slice(0, 31);
}

export function QueuePage() {
  const [sp, setSp] = useSearchParams();
  const member = () => (typeof sp["member"] === "string" ? sp["member"] : undefined);
  const [data, { refetch }] = createResource(() => member() ?? "", (m) => api("queue", {}, undefined, { member: m || undefined }));
  const [people] = createResource(() => api("members"));
  createEffect(on(changes, (c) => c.n && (c.all || c.threads.length) && refetch(), { defer: true }));
  const [err, setErr] = createSignal("");
  // A staged run moves within the member's queue, or comes off it (ADR 0004).
  const restage = async (t: any, mode: string | null) => {
    setErr("");
    try {
      if (mode) await api("threads.run", { id: t.id }, { for: t.run.for.handle, mode });
      else await api("threads.unstage", { id: t.id });
      void refetch();
    } catch (e) { setErr(problemText(e)); }
  };
  return (
    <div class="page queue-page">
      <header class="page-head">
        <div><h1>Queue</h1><p class="page-intro">Work in progress and ready to be picked up.</p></div>
        <div class="actions"><label class="queue-member"><span class="sr-only">Show queue for</span><select class="member-select" aria-label="Show queue for" onChange={(e) => setSp({ member: e.currentTarget.value === me()?.member.handle ? undefined : e.currentTarget.value })}>
          <For each={people()?.members ?? []}>{(m: any) => <option value={m.handle} selected={m.handle === (member() ?? me()?.member.handle)}>@{m.handle} ({m.kind})</option>}</For>
        </select></label></div>
      </header>
      <Show when={data()} fallback={<Empty text="Loading…" />}>
        {(d) => (
          <>
            <div class="muted small queue-channels">Work channels: {d().channels.map((c: string) => `#${c}`).join(" · ") || "no channel"}<Show when={d().manager}> · Reports to <A href={`/queue?member=${d().manager.handle}`}>@{d().manager.handle}</A></Show></div>
            <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
            <Show when={d().staged.length}>
              <h2 class="section-heading">Staged runs</h2>
              <div class="list"><For each={d().staged}>{(t: any) => (
                <div class="staged-run">
                  <span class="chip">{t.run.mode}</span>
                  <ThreadRow t={withItem(t)} showChannel />
                  <Show when={t.can_manage}><div class="options">
                    <Show when={t.run.mode !== "next"}><button class="btn ghost small" onClick={() => restage(t, "next")}>Next</button></Show>
                    <Show when={t.run.mode !== "last"}><button class="btn ghost small" onClick={() => restage(t, "last")}>Last</button></Show>
                    <button class="btn ghost small" onClick={() => restage(t, null)}>Unstage</button>
                  </div></Show>
                </div>
              )}</For></div>
            </Show>
            <Show when={d().held.length}>
              <h2 class="section-heading">In progress</h2>
              <div class="list"><For each={d().held as ThreadSummary[]}>{(t) => <ThreadRow t={withItem(t)} showChannel />}</For></div>
            </Show>
            <h2 class="section-heading">Ready</h2>
            <Show when={d().ready.length} fallback={<Empty text="Nothing ready." detail="Choose another member above, or open a channel from navigation." />}>
              <div class="list"><For each={d().ready as ThreadSummary[]}>{(t) => <ThreadRow t={withItem(t)} showChannel />}</For></div>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

export function SearchPage() {
  const [sp, setSp] = useSearchParams();
  let input!: HTMLInputElement;
  const [q, setQ] = createSignal(typeof sp["q"] === "string" ? sp["q"] : "");
  createEffect(on(() => sp["q"], (query) => setQ(typeof query === "string" ? query : "")));
  const [results] = createResource(() => (typeof sp["q"] === "string" && sp["q"].trim() ? sp["q"] : null), (query) => api("search", {}, undefined, { q: query }));
  const [docs] = createResource(() => (typeof sp["q"] === "string" && sp["q"].trim() ? sp["q"] : null), (query) => api("docs.list", {}, undefined, { q: query }).catch(() => []));
  // A query shaped key=value (github.pr=https://…) also finds the threads carrying that ref (threads.byref): a key by
  // setRef's rule, then everything after the first `=`, spaces included. The query is not trimmed here: the form trims
  // what is typed, and a thread page's ref link carries the stored value exactly, so the two always look up the same.
  const refQuery = () => (typeof sp["q"] === "string" && /^[a-z][a-z0-9_.-]*=/.test(sp["q"]) && sp["q"].slice(sp["q"].indexOf("=") + 1).trim() ? sp["q"] : null);
  const [byRef] = createResource(refQuery, (ref) => api<ThreadSummary[]>("threads.byref", {}, undefined, { ref }).catch(() => []));
  const countLabel = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  return (
    <div class="page">
      <h1>Search</h1>
      <p class="page-intro">Find conversations and documents across your workspace.</p>
      <form class="inline-form" role="search" onSubmit={(e) => { e.preventDefault(); setSp({ q: q().trim() || undefined }); }}>
        <div class="search-field">
          <Icon name="search" />
          <input type="search" aria-label="Search your workspace" ref={(el) => { input = el; queueMicrotask(() => el.focus()); }} value={q()} onInput={(e) => setQ(e.currentTarget.value)} placeholder="Search your workspace…" />
          <Show when={q() || sp["q"]}><button type="button" class="search-clear" aria-label="Clear search" onClick={() => { setQ(""); setSp({ q: undefined }); input.focus(); }}><Icon name="close" /></button></Show>
        </div>
        <button class="btn primary">Search</button>
      </form>
      <div class="search-status muted small" role="status" aria-live="polite" aria-atomic="true"><Show when={sp["q"]}>{results.loading || docs.loading || byRef.loading ? "Searching…" : `${refQuery() ? `${(byRef()?.length ?? 0) >= 20 ? "20+ threads" : countLabel(byRef()?.length ?? 0, "thread")} with this ref, ` : ""}${countLabel(results()?.length ?? 0, "conversation")}, ${countLabel(docs()?.length ?? 0, "document")} found for “${sp["q"]}”.`}</Show></div>
      <Show when={!sp["q"]}><Empty text="What are you looking for?" detail="Search by title or message. Put a phrase in quotes for an exact match. Find a thread by its ref with key=value, e.g. github.pr=https://…" /></Show>
      <Show when={refQuery() && byRef()?.length}>
        <h2 class="section-heading">Threads with this ref</h2>
        <div class="list ref-results"><For each={byRef()}>{(t) => <ThreadRow t={t} showChannel />}</For></div>
      </Show>
      <Show when={sp["q"] && docs()?.length}>
        <h2 class="section-heading">Documents</h2>
        <div class="list"><For each={docs()}>{(d: any) => <A href={`/docs?path=${encodeURIComponent(d.path)}`} class="row doc-row"><Icon name="docs" /><span class="doc-row-text"><span class="row-title">{d.title}</span><span class="muted small doc-row-path">{d.path}</span></span><span class="chip">{d.kind}</span></A>}</For></div>
        <Show when={results()?.length || !byRef()?.length}><h2 class="section-heading">Threads</h2></Show>
      </Show>
      <Show when={sp["q"] && results()}>
        <Show when={results()!.length} fallback={<Show when={!byRef()?.length}><Empty text="No results." detail="Try fewer words or a different phrase." /></Show>}>
          <div class="list"><For each={results() as ThreadSummary[]}>{(t) => <ThreadRow t={t} showChannel />}</For></div>
        </Show>
      </Show>
    </div>
  );
}

/** Configuration: files of the active revision, raw edit into a draft, then merge (admins) or propose. */
export function ConfigPage() {
  const [sp, setSp] = useSearchParams();
  const path = () => (typeof sp["path"] === "string" ? sp["path"] : "");
  const draftId = () => (typeof sp["draft"] === "string" ? sp["draft"] : "");
  const secretName = () => (typeof sp["secret"] === "string" ? sp["secret"] : "");
  const [filesOpen, setFilesOpen] = createSignal(!path() && !draftId() && !secretName());
  const [fileFilter, setFileFilter] = createSignal("");
  const [expanded, setExpanded] = createSignal(new Set<string>());
  const [draftsOpen, setDraftsOpen] = createSignal(true);
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [secretsOpen, setSecretsOpen] = createSignal(true);
  const [view, setView] = createSignal<"edit" | "changes">("edit");
  let files: HTMLDivElement | undefined;
  let fileFilterInput: HTMLInputElement | undefined;
  let fileFilterLabel: HTMLLabelElement | undefined;
  let fileFocusFrame = 0;
  onCleanup(() => cancelAnimationFrame(fileFocusFrame));
  const focusFileFilter = () => { fileFilterInput?.focus({ preventScroll: true }); fileFilterInput?.scrollIntoView({ block: "center" }); };
  const revealFileFocus = (e: FocusEvent) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    cancelAnimationFrame(fileFocusFrame);
    fileFocusFrame = requestAnimationFrame(() => {
      if (!target.isConnected || !target.getClientRects().length || !fileFilterLabel?.getClientRects().length || getComputedStyle(fileFilterLabel).position !== "sticky") return;
      const covered = fileFilterLabel.getBoundingClientRect().bottom + 8 - target.getBoundingClientRect().top;
      if (covered > 0) window.scrollBy(0, -covered);
    });
  };
  let editor: HTMLDivElement | undefined;
  let focusedPath = "";
  const [cfg, { refetch: refetchCfg }] = createResource(() => api("config.get"));
  const [file] = createResource(() => path() || null, (p) => api("config.file", {}, undefined, { path: p }));
  const [drafts, { refetch: refetchDrafts }] = createResource(() => api("config.drafts.list"));
  const [draft, { refetch: refetchDraft }] = createResource(() => draftId() || null, (id) => api("config.drafts.get", { id }));
  const [log] = createResource(() => api("config.revisions"));
  // History shows 15 revisions at a time; "Show more" pages back through config.revisions (50 a page, `before`).
  const [olderLog, setOlderLog] = createSignal<any[][]>([]);
  const [historyShown, setHistoryShown] = createSignal(15);
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const revisions = () => [...(log() ?? []), ...olderLog().flat()];
  const mayHaveOlder = () => (olderLog().at(-1) ?? log() ?? []).length === 50;
  const showMoreHistory = async () => {
    const next = historyShown() + 15, all = revisions();
    if (next > all.length && mayHaveOlder() && !loadingOlder()) {
      setLoadingOlder(true);
      try {
        setOlderLog([...olderLog(), await api("config.revisions", {}, undefined, { before: String(all.at(-1).number) })]);
      } catch (e) {
        return setErr(problemText(e));
      } finally {
        setLoadingOlder(false);
      }
    }
    setHistoryShown(next);
  };
  // Metadata only (names, versions, grants and what the viewer may do): secrets.list never carries a value.
  const [secrets, { refetch: refetchSecrets }] = createResource(() => api<SecretRow[]>("secrets.list"));
  const secretRow = () => secrets()?.find((s) => s.name === secretName());
  createEffect(on(changes, (c) => c.n && c.config && (refetchCfg(), refetchDrafts(), refetchSecrets()), { defer: true }));
  const [text, setText] = createSignal("");
  const [newPath, setNewPath] = createSignal("");
  const [creating, setCreating] = createSignal(false);
  const [title, setTitle] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [baseline, setBaseline] = createSignal({ text: "", path: "", title: "" });
  const [msg, setMsg] = createSignal("");
  const [err, setErr] = createSignal("");
  const currentDraft = () => ({ text: text(), path: newPath(), title: title() });
  createEffect(on(file, (f) => {
    if (!f || f.path !== path()) return;
    setText(f.text); setNewPath(""); setTitle(""); setCreating(false);
    setBaseline(currentDraft());
  }));
  const admin = () => ["owner", "admin"].includes(me()?.role ?? "");
  // Never save one file's text under another path while the selected file is still loading.
  const ready = () => !path() || (!file.loading && file()?.path === path());
  const sourceChanged = () => text() !== baseline().text || newPath() !== baseline().path;
  const dirty = () => !draftId() && !!(path() || creating()) && ready() && (sourceChanged() || title() !== baseline().title);
  protectDraft(dirty, (to, from) => to.pathname !== from.pathname || to.searchParams.get("path") !== from.searchParams.get("path") || to.searchParams.get("draft") !== from.searchParams.get("draft") || to.searchParams.get("secret") !== from.searchParams.get("secret"));
  const mayDiscard = () => !dirty() || confirm("Discard your unsaved configuration changes?");
  const discard = () => {
    if (busy() || !mayDiscard()) return;
    setText(baseline().text); setNewPath(baseline().path); setTitle(baseline().title);
    setErr(""); setMsg("");
    requestAnimationFrame(() => editor?.querySelector<HTMLTextAreaElement>("textarea")?.focus());
  };
  const newFile = () => {
    if (busy() || !mayDiscard()) return;
    setText(""); setNewPath(""); setTitle(""); setCreating(true);
    setBaseline(currentDraft()); setErr(""); setMsg("");
    setSp({ path: undefined, draft: undefined, secret: undefined });
  };
  createEffect(() => {
    const selection = path() || draftId() || secretName();
    if (!selection) { focusedPath = ""; return; }
    if ((path() ? !ready() : draftId() ? !draft() || draft.loading : !secrets()) || focusedPath === selection) return;
    focusedPath = selection;
    const frame = requestAnimationFrame(() => {
      editor?.focus({ preventScroll: true });
      const top = editor?.getBoundingClientRect().top;
      const header = document.querySelector(".mobile-header")?.getBoundingClientRect().height ?? 0;
      if (top !== undefined && (top < header || top > innerHeight - 44)) editor?.scrollIntoView({ block: "start" });
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  // Live validation, debounced, through the same server validator as apply.
  const [check, setCheck] = createSignal("");
  // Warnings a valid change still carries (e.g. owner-run channels, ADR 0020): shown beside "valid", never blocking.
  const [checkWarnings, setCheckWarnings] = createSignal<string[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let validationVersion = 0;
  const validate = async () => {
    clearTimeout(timer);
    if (!ready()) return;
    const p = path() || newPath();
    const t = text();
    const version = ++validationVersion;
    setCheck("Checking…");
    setCheckWarnings([]);
    try {
      const r = await api("config.validate", {}, { files: { [p]: t } }) as { warnings?: string[] };
      if (version === validationVersion) {
        setCheck("✓ valid");
        setCheckWarnings(r?.warnings ?? []);
      }
    } catch (e) {
      if (version === validationVersion) setCheck(problemText(e));
    }
  };
  createEffect(() => {
    clearTimeout(timer);
    validationVersion++;
    const p = path() || newPath();
    const t = text();
    if (!p || !ready() || draftId() || (path() && file()?.path === p && t === file()!.text)) return setCheck("");
    setCheck("Checking…");
    timer = setTimeout(validate, 600);
  });
  onCleanup(() => { clearTimeout(timer); validationVersion++; });
  const allFiles = createMemo<string[]>(() => cfg()?.files ?? []);
  const visibleFiles = createMemo<string[]>(() => allFiles().filter((file: string) => file.toLowerCase().includes(fileFilter().trim().toLowerCase())));
  const tree = createMemo(() => fileTree(visibleFiles()));
  // While filtering every matching folder is open; otherwise folders open and close like an editor's explorer.
  const isOpen = (folder: string) => !!fileFilter().trim() || expanded().has(folder);
  const toggleFolder = (folder: string) => setExpanded((open) => { const next = new Set(open); next.has(folder) ? next.delete(folder) : next.add(folder); return next; });
  const expand = (folders: string[]) => setExpanded((open) => new Set([...open, ...folders]));
  // Start with the top-level folders open, and always reveal the selected file.
  let seeded = false;
  createEffect(on(allFiles, (all) => { if (!seeded && all.length) { seeded = true; expand(fileTree(all).folders.map((f) => f.path)); } }));
  createEffect(on(path, (p) => { setView("edit"); if (p) expand(ancestors(p)); }));
  createEffect(on(draftId, (id) => { if (id) { setCreating(false); setDraftsOpen(true); } }));
  createEffect(on(secretName, (name) => { if (name) { setCreating(false); setSecretsOpen(true); } }));
  createEffect(() => setFilesOpen(!path() && !draftId() && !creating() && !secretName()));
  createEffect(() => {
    path(); draftId(); secretName(); tree(); filesOpen(); secrets();
    const frame = requestAnimationFrame(() => files?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" }));
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const fileBefore = () => (path() ? baseline().text : null);

  // Editing an open draft (config.drafts.update, offered when `can.edit`): its author changes a file's new text, deletes
  // a file (null), restores a file the draft deletes, or adds a file, as `mue draft-update --set/--delete` does.
  // Saving sends only what changed, at the version shown.
  const [draftEdits, setDraftEdits] = createSignal<Record<string, string | null> | null>(null);
  const [addPath, setAddPath] = createSignal("");
  const [addErr, setAddErr] = createSignal("");
  const [adding, setAdding] = createSignal(false);
  // Files added in this edit that exist in the configuration, with their text there: they start from it and delete as null.
  const [existingAdds, setExistingAdds] = createSignal<Record<string, string>>({});
  const draftFiles = (d: any): Record<string, string | null> => Object.fromEntries(d.diff.map((x: any) => [x.path, x.after]));
  const editedDraftFiles = () => {
    const e = draftEdits(), d = draft();
    if (!e || !d) return {};
    const shown = draftFiles(d), existing = existingAdds();
    return Object.fromEntries(Object.entries(e).filter(([p, v]) => p in shown ? v !== shown[p] : v !== existing[p]));
  };
  const draftEdited = () => Object.keys(editedDraftFiles()).length > 0;
  // The draft's files, then the files added in this edit.
  const draftEditPaths = createMemo(() => {
    const e = draftEdits(), d = draft();
    if (!e || !d) return [];
    const inDraft = d.diff.map((x: any) => x.path);
    return [...inDraft, ...Object.keys(e).filter((p) => !inDraft.includes(p))];
  });
  protectDraft(draftEdited, (to, from) => to.pathname !== from.pathname || to.searchParams.get("draft") !== from.searchParams.get("draft"));
  createEffect(on(draftId, () => setDraftEdits(null)));
  const editDraft = (d: any) => { setErr(""); setMsg(""); setAddPath(""); setAddErr(""); setExistingAdds({}); setDraftEdits(draftFiles(d)); };
  const cancelDraftEdits = () => { if (!busy() && (!draftEdited() || confirm("Discard your edits to this draft?"))) setDraftEdits(null); };
  const setDraftFile = (p: string, text: string | null) => setDraftEdits({ ...draftEdits()!, [p]: text });
  const focusDraftFile = (p: string) => requestAnimationFrame(() => editor?.querySelector<HTMLTextAreaElement>(`textarea[data-path="${CSS.escape(p)}"]`)?.focus());
  // Restoring starts from the draft's own text, else the file as it was at the draft's base (empty when unreadable).
  const restoreDraftFile = (d: any, p: string) => {
    const x = d.diff.find((f: any) => f.path === p);
    setDraftFile(p, x?.after ?? x?.before ?? existingAdds()[p] ?? "");
    focusDraftFile(p);
  };
  // A file the configuration has (in the draft, or added here and found existing) becomes a deletion; a new one is dropped.
  const inDraft = (d: any, p: string) => d.diff.some((f: any) => f.path === p);
  const deleteDraftFile = (d: any, p: string) => {
    if (inDraft(d, p) || p in existingAdds()) return setDraftFile(p, null);
    const { [p]: _, ...rest } = draftEdits()!;
    setDraftEdits(rest);
  };
  // Whether an added path exists is the configuration's answer: the file at the draft's base revision, else (unreadable
  // or absent there) the active configuration's, when the viewer may read it there. A 404 from both: a new file.
  const configText = async (d: any, p: string): Promise<string | null> => {
    const read = async (rev?: string) => {
      try {
        return (await api("config.file", {}, undefined, rev ? { path: p, rev } : { path: p })).text as string;
      } catch (e) {
        if ((e as { status?: number }).status === 404) return null;
        throw e;
      }
    };
    return (await read(d.base_rev)) ?? ((cfg()?.files ?? []).includes(p) ? await read() : null);
  };
  const addDraftFile = async () => {
    const p = addPath().trim(), e = draftEdits(), d = draft();
    if (!p || !e || !d || adding()) return;
    if (!validConfigPath(p)) return setAddErr(`'${p}' is not a configuration path: start with a lowercase letter, digit or _, then letters, digits, _ . / or -, with no '..' and no trailing /.`);
    if (e[p] === null) { restoreDraftFile(d, p); setAddPath(""); setAddErr(""); return; }
    if (p in e) return setAddErr(`${p} is already in this draft.`);
    setAdding(true);
    try {
      const text = await configText(d, p);
      if (!draftEdits() || draft()?.id !== d.id) return;
      if (text !== null) setExistingAdds({ ...existingAdds(), [p]: text });
      setDraftFile(p, text ?? "");
      setAddPath(""); setAddErr("");
      focusDraftFile(p);
    } catch (err) {
      setAddErr(problemText(err));
    } finally {
      setAdding(false);
    }
  };
  const saveDraftEdits = async (d: any) => {
    const files = editedDraftFiles();
    if (busy() || !Object.keys(files).length) return;
    setErr(""); setMsg(""); setBusy(true);
    try {
      const r = await api("config.drafts.update", { id: d.id }, { version: d.version, files });
      await refetchDraft();
      setDraftEdits(null);
      setMsg(`Draft saved as v${r.version}.`);
      void refetchDrafts();
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };

  // Download (config.export): every file the viewer may read, as `mue config-export [--rev]` writes them, in one .tar;
  // the active revision from the header, an earlier one from its History row.
  const [exporting, setExporting] = createSignal<string | null>(null);
  const download = async (at?: { id: string; number: number }) => {
    if (exporting()) return;
    setErr(""); setMsg(""); setExporting(at?.id ?? "active");
    try {
      const r: { rev: string; files: Record<string, string> } = await api("config.export", {}, undefined, at ? { rev: at.id } : {});
      const number = at ? at.number : cfg()?.rev === r.rev ? cfg()!.number : null;
      const name = `mue-config-${number !== null ? `r${number}` : r.rev}`;
      const url = URL.createObjectURL(new Blob([tarball(name, r.files)], { type: "application/x-tar" }));
      const a = document.createElement("a");
      a.href = url; a.download = `${name}.tar`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      const n = Object.keys(r.files).length;
      setMsg(`Downloaded ${name}.tar: ${n} ${n === 1 ? "file" : "files"}. Extract it, edit, then mue config-import --dir ${name}.`);
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setExporting(null);
    }
  };

  const save = async (mode: "merge" | "propose") => {
    if (busy() || !ready() || !sourceChanged()) return;
    setErr("");
    setMsg("");
    const p = path() || newPath();
    if (!p) return setErr("Pick a file or name a new one.");
    setBusy(true);
    try {
      const d = await api("config.drafts.create", {}, { files: { [p]: text() }, title: title() || `Edit ${p}` });
      if (mode === "merge") {
        const r = await api("config.drafts.merge", { id: d.id }, { expected_version: d.version, diff_hash: d.diff_hash });
        setMsg(`Applied ${r.rev}.`);
        if (r.warnings?.length) setErr(r.warnings.join(" "));
        void refetchCfg();
      } else {
        await api("config.drafts.propose", { id: d.id });
        setMsg("Proposed: admins see it in Needs me.");
        void refetchDrafts();
      }
      setBaseline(currentDraft());
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  // Runs that name no adapter yet (ADR 0023; installation admins only): one draft names them all, opened to review.
  const nameAdapters = async () => {
    if (busy() || !mayDiscard()) return;
    setErr(""); setMsg(""); setBusy(true);
    try {
      const r = await api("config.adapters", {}, {});
      setSp({ draft: r.draft, path: undefined, secret: undefined });
      void refetchDrafts();
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="page config">
      <header class="page-head">
        <div><h1>Configuration</h1><p class="page-intro">Manage channels, people and how work moves through your workspace.</p><div class="muted small">Active revision {cfg()?.number}</div></div>
        <div class="actions"><button class="btn" disabled={!!exporting()} title="Every configuration file you may read, as a .tar archive" onClick={() => void download()}><Icon name="download" />{exporting() === "active" ? "Preparing…" : "Download"}</button></div>
      </header>
      <Show when={cfg()?.unnamed_runs}>
        <p class="small">The runs of {cfg()!.unnamed_runs} {cfg()!.unnamed_runs === 1 ? "channel" : "channels"} do not name their adapter yet, and a run you add or change must. <button type="button" class="btn small" disabled={busy()} onClick={() => void nameAdapters()}>Draft adapter: t3code for all</button></p>
      </Show>
      <div class="split">
        <div class="file-browser">
          <div class="file-browser-controls"><button class="btn ghost file-picker-toggle" aria-expanded={filesOpen()} aria-controls="configuration-files" onClick={() => setFilesOpen(!filesOpen())}><Icon name="chevron" /><span>{filesOpen() ? "Hide explorer" : "Browse configuration"}</span></button></div>
          <div id="configuration-files" ref={files} class={`files explorer ${filesOpen() ? "picker-open" : ""}`}>
            <div class="explorer-head">
              <h2 class="explorer-title">Files <span class="muted">r{cfg()?.number}</span></h2>
              <button type="button" class="explorer-action" title="New file" aria-label="New file" disabled={busy()} onClick={newFile}><Icon name="plus" /></button>
              <button type="button" class="explorer-action" title="Collapse folders" aria-label="Collapse folders" onClick={() => setExpanded(new Set<string>())}><Icon name="collapse" /></button>
            </div>
            <label ref={fileFilterLabel} class="config-file-filter"><span class="sr-only">Find a file</span><input ref={fileFilterInput} type="search" placeholder="Find a file…" value={fileFilter()} onInput={(e) => setFileFilter(e.currentTarget.value)} /></label>
            <p class="sr-only" role="status">{cfg.loading ? "Loading files…" : !visibleFiles().length ? "No files match your search." : `${visibleFiles().length} ${visibleFiles().length === 1 ? "file" : "files"}.`}</p>
            <Show when={!cfg.loading && fileFilter().trim() && !visibleFiles().length}><p class="muted small explorer-note">No files match. <button type="button" class="link-btn" onClick={() => { setFileFilter(""); focusFileFilter(); }}>Clear filter</button></p></Show>
            <div class="explorer-tree" role="region" aria-label="Configuration files" onFocusIn={revealFileFocus}>
              <Show when={creating()}><div class="tree-row tree-file on tree-new"><FileGlyph file={newPath() || "new.yaml"} /><span class="tree-name">{newPath() || "New file…"}</span><span class="tree-badge added">A</span></div></Show>
              <ConfigTree folder={tree()} current={path()} modified={dirty() && sourceChanged() ? path() : ""} isOpen={isOpen} toggle={toggleFolder} open={(file) => setSp({ path: file, draft: undefined, secret: undefined })} disabled={busy()} />
            </div>
            <section class="explorer-section">
              <button type="button" class="explorer-section-head" aria-expanded={draftsOpen()} onClick={() => setDraftsOpen(!draftsOpen())}><span class="tree-chevron" aria-hidden="true"><Icon name="chevron" /></span>Drafts<span class="count-pill">{drafts()?.length ?? 0}</span></button>
              <Show when={draftsOpen()}>
                <div class="configuration-items" role="region" aria-label="Open configuration drafts">
                  <Show when={drafts()?.length} fallback={<p class="muted small explorer-note">{drafts.loading ? "Loading drafts…" : "No open drafts. Proposed changes appear here."}</p>}>
                    <For each={drafts()}>{(d: any) => <button type="button" class="tree-row tree-draft" classList={{ on: draftId() === d.id }} disabled={busy()} aria-current={draftId() === d.id ? "page" : undefined} onClick={() => setSp({ draft: d.id, path: undefined, secret: undefined })}><Icon name="review" /><span class="tree-name">{d.title || d.id}</span><span class="muted small">v{d.version}</span></button>}</For>
                  </Show>
                </div>
              </Show>
            </section>
            <section class="explorer-section">
              <button type="button" class="explorer-section-head" aria-expanded={secretsOpen()} onClick={() => setSecretsOpen(!secretsOpen())}><span class="tree-chevron" aria-hidden="true"><Icon name="chevron" /></span>Secrets<span class="count-pill">{secrets()?.length ?? 0}</span></button>
              <Show when={secretsOpen()}>
                <div class="configuration-items" role="region" aria-label="Secrets">
                  <Show when={secrets()?.length} fallback={<p class="muted small explorer-note">{secrets.loading ? "Loading secrets…" : mayDefineSecrets() ? "No secrets yet." : "No secrets you hold a grant on. They are defined in secrets.yaml."}</p>}>
                    <For each={secrets()}>{(s) => <button type="button" class="tree-row tree-draft" classList={{ on: secretName() === s.name }} disabled={busy()} aria-current={secretName() === s.name ? "page" : undefined} onClick={() => setSp({ secret: s.name, path: undefined, draft: undefined })}><Icon name="lock" /><span class="tree-name">{s.name}</span><span class="muted small">{!s.defined ? "not defined" : s.set ? `v${s.version}` : "unset"}</span></button>}</For>
                  </Show>
                  <Show when={mayDefineSecrets()}><A class="tree-row tree-draft" href="/secrets?new=1"><Icon name="plus" /><span class="tree-name">New secret</span></A></Show>
                </div>
              </Show>
            </section>
            <section class="explorer-section">
              <button type="button" class="explorer-section-head" aria-expanded={historyOpen()} onClick={() => setHistoryOpen(!historyOpen())}><span class="tree-chevron" aria-hidden="true"><Icon name="chevron" /></span>History</button>
              <Show when={historyOpen()}>
                <div class="configuration-items" role="region" aria-label="Configuration revision history">
                  <For each={revisions().slice(0, historyShown())}>{(r: any) => <div class="config-revision small"><span class="strong">r{r.number}</span><time class="muted" dateTime={r.created_at} title={new Date(r.created_at).toLocaleString()}>{ago(r.created_at)}</time><Show when={r.rule}><span class="muted">{revisionRule(r)}</span></Show><button type="button" class="link-btn" disabled={!!exporting()} aria-label={`Download r${r.number}`} title={`Every configuration file you may read, as it was at r${r.number}, as a .tar archive`} onClick={() => void download({ id: r.id, number: r.number })}>{exporting() === r.id ? "Preparing…" : "Download"}</button></div>}</For>
                  <Show when={historyShown() < revisions().length || mayHaveOlder()}><button type="button" class="link-btn explorer-note small" disabled={loadingOlder()} onClick={() => void showMoreHistory()}>{loadingOlder() ? "Loading…" : "Show more"}</button></Show>
                </div>
              </Show>
            </section>
          </div>
        </div>
        <div ref={editor} class="editor" tabIndex={-1} role="region" aria-busy={busy()} aria-label={path() ? `Configuration: ${path()}` : secretName() ? `Secret: ${secretName()}` : "Configuration editor"}>
          <Show when={!secretName()} fallback={
            /* Keyed by name, not by row: a refetch after a set keeps the pane (and its status line); another secret starts fresh. */
            <Show when={secretRow() ? secretName() : ""} keyed fallback={<p class="muted">{secrets.loading ? "Loading secret…" : `No secret named ${secretName()} that you hold a grant on.`}</p>}>
              {(_name: string) => <SecretPanel secret={secretRow()!} onChanged={() => void refetchSecrets()} onRemoved={(text) => { setSp({ secret: undefined }); setMsg(text); void refetchSecrets(); }} onEditSource={allFiles().includes("secrets.yaml") ? () => setSp({ path: "secrets.yaml", secret: undefined }) : undefined} />}
            </Show>
          }>
          <Show when={draftId()} fallback={
            <Show when={path() || creating()} fallback={<div class="editor-empty"><Icon name="code" /><p class="strong">Pick a file from the explorer</p><p class="muted small">Edit it, review your changes as a diff, then save or propose them. <button type="button" class="link-btn" disabled={busy()} onClick={newFile}>Create a new file</button></p></div>}>
              <div class="editor-tabbar">
                <h2 class="editor-crumbs configuration-file-heading">
                  <FileGlyph file={path() || newPath() || "new.yaml"} />
                  <Show when={path()} fallback={<span class="strong">New configuration file</span>}>
                    <For each={path().split("/").slice(0, -1)}>{(part) => <><span class="muted">{part}</span><span class="crumb-sep" aria-hidden="true">›</span></>}</For>
                    <span class="strong">{path().slice(path().lastIndexOf("/") + 1)}</span>
                  </Show>
                  <Show when={sourceChanged()}><span class="unsaved-dot" title="Unsaved changes" aria-label="Unsaved changes" /></Show>
                </h2>
                <div class="segmented" role="group" aria-label="Editor view">
                  <button type="button" aria-pressed={view() === "edit"} onClick={() => setView("edit")}>Edit</button>
                  <button type="button" aria-pressed={view() === "changes"} onClick={() => setView("changes")}>Changes <Show when={sourceChanged()}><DiffStat before={fileBefore()} after={text()} /></Show></button>
                </div>
              </div>
              <Show when={!path()}><label>File path<input ref={(el) => queueMicrotask(() => el.focus())} readOnly={busy()} placeholder="channels/<tree>/<name>/channel.yaml" value={newPath()} onInput={(e) => setNewPath(e.currentTarget.value)} /></label></Show>
              <Show when={view() === "edit"} fallback={
                <Show when={sourceChanged()} fallback={<p class="muted file-diff-empty">No changes yet. Edit the file, then come back here to review what will change.</p>}>
                  <FileDiff path={path() || newPath() || "new file"} before={fileBefore()} after={text()} />
                </Show>
              }>
                <label>Configuration source<textarea class="code configuration-source" style={{ "--source-rows": Math.max(8, Math.min(22, text().split("\n").length)) }} readOnly={busy() || !ready()} spellcheck={false} rows={22} value={text()} onInput={(e) => setText(e.currentTarget.value)} /></label>
              </Show>
              <label>Change summary <span class="muted small">(optional)</span><input readOnly={busy() || !ready()} placeholder="What changed, and why?" value={title()} onInput={(e) => setTitle(e.currentTarget.value)} /></label>
              <details class="configuration-actions-help muted small"><summary>How configuration changes work</summary><p>Keep the indentation when editing the YAML above. <strong>Changes</strong> shows what you changed, line by line, before you save.</p><p><strong>Validate</strong> checks your changes without saving.</p><p><strong>Save and merge</strong> applies your changes to the workspace immediately, if you have merge permission.</p><p><strong>Propose</strong> sends a draft for review. Your changes take effect only after the draft is merged.</p></details>
              <div class="actions">
                <button class="btn" disabled={busy() || !ready()} onClick={() => { setErr(""); setMsg(""); void validate(); }}>Validate</button>
                <button class="btn primary" disabled={busy() || !ready() || !sourceChanged()} onClick={() => save("merge")} title="Admins, and channel admins within their subtree">{busy() ? "Saving…" : "Save and merge"}</button>
                <button class="btn" disabled={busy() || !ready() || !sourceChanged()} onClick={() => save("propose")}>Propose</button>
                <button class="btn ghost" disabled={busy() || !dirty()} onClick={discard}>Discard changes</button>
                <span class={`small ${check().startsWith("✓") ? "ok" : check() === "Checking…" ? "muted" : "error"}`} role="status" aria-live="polite" aria-atomic="true">{check()}</span>
                <Show when={check().startsWith("✓")}><For each={checkWarnings()}>{(w) => <span class="small error" role="status">Warning: {w}</span>}</For></Show>
                <Show when={!admin()}><span class="muted small">Merging needs an admin or a channel admin; proposing always works.</span></Show>
              </div>
            </Show>
          }>
            <Show when={draft()}>{(d) => {
              const totals = createMemo(() => d().diff.reduce((t: { added: number; removed: number }, x: any) => { const s = diffStats(diffLines(x.before ?? "", x.after ?? "")); return { added: t.added + s.added, removed: t.removed + s.removed }; }, { added: 0, removed: 0 }));
              return (
              <div>
                <h2 class="section-heading">{d().title || d().id}</h2>
                <div class="muted small">{d().status} · v{d().version} · by {d().created_by} · {d().diff.length} {d().diff.length === 1 ? "file" : "files"} changed, <span class="diff-plus">+{totals().added}</span> <span class="diff-minus">−{totals().removed}</span></div>
                <Show when={draftEdits()} fallback={<>
                  <For each={d().diff}>{(x: any) => <>
                    <Show when={x.redacted}><p class="muted small">You may not read the current <code>{x.path}</code>: only the new text is shown, and it replaces the file.</p></Show>
                    <FileDiff path={x.path} before={x.before} after={x.after} />
                  </>}</For>
                  <Show when={d().status === "open"}>
                    <div class="actions"><button class="btn primary" onClick={async () => { try { const r = await api("config.drafts.merge", { id: d().id }, { expected_version: d().version, diff_hash: d().diff_hash }); setMsg(`Applied ${r.rev}.`); if (r.warnings?.length) setErr(r.warnings.join(" ")); } catch (e) { setErr(problemText(e)); } }}>Merge</button>
                      <Show when={d().can?.edit}><button class="btn" disabled={busy()} aria-label={`Edit the draft ${d().title || d().id}`} onClick={() => editDraft(d())}>Edit draft</button></Show>
                      <button class="btn ghost" disabled={busy()} onClick={async () => { if (!confirm(`Discard the draft "${d().title || d().id}"? This cannot be undone.`)) return; setErr(""); setMsg(""); setBusy(true); try { await api("config.drafts.close", { id: d().id }); setSp({ draft: undefined }); setMsg("Draft discarded."); void refetchDrafts(); } catch (e) { setErr(problemText(e)); } finally { setBusy(false); } }}>Discard draft</button></div>
                  </Show>
                </>}>
                  {(edits) => <form class="draft-edit" aria-busy={busy()} onSubmit={(e) => { e.preventDefault(); void saveDraftEdits(d()); }}>
                    <For each={draftEditPaths()}>{(p) => <Show when={edits()[p] !== null} fallback={
                      <div class="draft-edit-file"><p class="muted small">This draft deletes <code>{p}</code>.</p><div class="actions"><button type="button" class="btn ghost" disabled={busy()} aria-label={`Restore ${p}`} onClick={() => restoreDraftFile(d(), p)}>Restore</button></div></div>
                    }>
                      <div class="draft-edit-file">
                        <label>{p}<Show when={!inDraft(d(), p)}> <span class="muted small">{p in existingAdds() ? "(existing)" : "(new)"}</span></Show><textarea class="code configuration-source" data-path={p} style={{ "--source-rows": Math.max(8, Math.min(22, (edits()[p] ?? "").split("\n").length)) }} readOnly={busy()} spellcheck={false} rows={22} value={edits()[p] ?? ""} onInput={(e) => setDraftFile(p, e.currentTarget.value)} /></label>
                        <div class="actions"><button type="button" class="btn ghost" disabled={busy()} aria-label={`Delete ${p}`} onClick={() => deleteDraftFile(d(), p)}>{inDraft(d(), p) || p in existingAdds() ? "Delete file" : "Remove"}</button></div>
                      </div>
                    </Show>}</For>
                    <div class="draft-edit-add">
                      <label>Add a file<input placeholder="channels/<tree>/<name>/channel.yaml" readOnly={busy()} value={addPath()} aria-invalid={addErr() ? "true" : undefined} aria-describedby={addErr() ? "draft-add-error" : undefined} onInput={(e) => { setAddPath(e.currentTarget.value); setAddErr(""); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void addDraftFile(); } }} /></label>
                      <div class="actions"><button type="button" class="btn" disabled={busy() || adding() || !addPath().trim()} onClick={() => void addDraftFile()}><Icon name="plus" />{adding() ? "Adding…" : "Add file"}</button></div>
                      <Show when={addErr()}><p id="draft-add-error" class="error small" role="alert">{addErr()}</p></Show>
                    </div>
                    <div class="actions">
                      <button class="btn primary" disabled={busy() || !draftEdited()}>{busy() ? "Saving…" : "Save draft"}</button>
                      <button type="button" class="btn ghost" disabled={busy()} onClick={cancelDraftEdits}>Cancel</button>
                      <span class="muted small">Saving makes v{d().version + 1}; an approval requested for an earlier version no longer applies.</span>
                    </div>
                  </form>}
                </Show>
              </div>
              );
            }}</Show>
          </Show>
          </Show>
          <Show when={msg()}><div class="ok" role="status">{msg()}</div></Show>
          <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
        </div>
      </div>
    </div>
  );
}

export function SettingsPage() {
  const [data, { refetch }] = createResource(() => api("members"));
  const [sp, setSp] = useSearchParams();
  const chartView = () => sp["view"] === "chart";
  // What a new wrapper of each worker class would find to do (ADR 0014), read again with the members. Without it the page shows the rest.
  const [demand] = createResource(() => (data()?.members.some((m: any) => m.fleet) ? data() : null), () => api("fleet.demand").catch(() => null));
  const demandOf = (handle: string): string | undefined => {
    const k = demand()?.classes.find((x: any) => x.handle === handle);
    return k && [`Ready for a new wrapper: ${k.demand.map((d: any) => `${d.ready} with ${d.environment ? `environment ${d.environment}` : "no environment"}`).join(", ") || "nothing"}`,
      ...k.holds.map((h: any) => `${h.provider} counted ${Date.parse(h.until) > Date.now() ? `again from ${new Date(h.until).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "one run at a time"}`)].join(" · ");
  };
  const [mySessions, { refetch: refetchSessions }] = createResource(() => api("sessions.list"));
  const [handle, setHandle] = createSignal("");
  const [name, setName] = createSignal("");
  const [kind, setKind] = createSignal<"human" | "agent">("human");
  const [busy, setBusy] = createSignal(false);
  const [invitedHandle, setInvitedHandle] = createSignal("");
  const [cliSetup, setCliSetup] = createSignal<{ handle: string; command: string; install_url: string; skill_url: string; expires_in: string; host?: { command: string; run: string; expires_in: string } } | null>(null);
  const [copyStatus, setCopyStatus] = createSignal("");
  let accessPanel: HTMLDivElement | undefined;
  let setupTextArea: HTMLTextAreaElement | undefined;
  const setupText = () => {
    const c = cliSetup();
    if (!c) return "";
    const text = `Connect to Mue as @${c.handle}.\nInstall using this skill: ${c.skill_url}\nInstallation guide: ${c.install_url}\n\n${c.command}\n\nThis private ticket works once and expires in ${c.expires_in}.`;
    // An agent is a member plus its wrapper: the setup always ends with enrolling it.
    return c.host ? `${text}\n\nThen enrol @${c.handle}'s wrapper on the machine it runs on (T3 Code installed and open) and keep it running; it advertises what T3 Code there can run:\n\n${c.host.command}\n${c.host.run}\n\nThe host ticket works once and expires in ${c.host.expires_in}.` : text;
  };
  const copySetup = async () => {
    try { await navigator.clipboard.writeText(setupText()); setCopyStatus("Setup instructions copied."); }
    catch { setupTextArea?.focus(); setupTextArea?.select(); setCopyStatus("Select and copy the setup instructions above."); }
  };
  const invitePerson = async (e: Event) => {
    e.preventDefault();
    if (busy()) return;
    setBusy(true);
    setErr("");
    setCopyStatus("");
    try {
      const r = await api("people.invite", {}, { handle: handle(), name: name(), kind: kind() });
      setClassToken(null);
      setLink(r.cli ? "" : linkText(r));
      setCliSetup(r.cli ? { ...r.cli, handle: r.handle, ...(r.host ? { host: r.host } : {}) } : null);
      setInvitedHandle(r.cli ? "" : r.handle);
      setHandle("");
      setName("");
      void refetch();
    } catch (x) {
      setErr(problemText(x));
    } finally { setBusy(false); }
  };
  const remove = async (h: string) => {
    if (!confirm(`Remove @${h} for good? Their file and grants go in one configuration change; their history stays. Unused invites and tickets they sent, class tokens made by or for them and their chat links stop working.`)) return;
    try {
      await api("people.remove", { handle: h });
      void refetch();
    } catch (x) {
      setErr(problemText(x));
    }
  };
  const suspend = async (h: string, undo: boolean) => {
    if (!undo && !confirm(`Suspend @${h}? Their sessions end now. Unused invites and tickets they sent, class tokens made by or for them and their chat links stop working for good, even after a restore.`)) return;
    try {
      await api("people.suspend", { handle: h }, { undo });
      void refetch();
    } catch (x) {
      setErr(problemText(x));
    }
  };
  const [link, setLink] = createSignal("");
  // A login link, and its form for each sign-in provider (ADR 0030): one ticket, so whichever is opened first is the one that works.
  const linkText = (r: any): string => [r.url, ...(r.sign_in ?? []).map((x: any) => `\nOr, to sign in with ${x.title} from then on:\n${x.url}`)].filter(Boolean).join("\n");
  const [err, setErr] = createSignal("");
  // A worker class's new token (ADR 0014): reusable, so it is shown once here, apart from single-use tickets.
  const [classToken, setClassToken] = createSignal<{ handle: string; token: string; replaced: boolean; max: number; offline_after: string } | null>(null);
  const fleetAct = async (fn: () => Promise<unknown>) => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    try {
      await fn();
      void refetch();
    } catch (x) {
      setErr(problemText(x));
    } finally { setBusy(false); }
  };
  const rotateToken = (h: string, replacing: boolean) => {
    if (replacing && !confirm(`Rotate @${h}'s class token? The current one stops enrolling new wrappers now; running wrappers keep working.`)) return;
    void fleetAct(async () => {
      const r = await api("fleet.rotate", { handle: h });
      setLink("");
      setCliSetup(null);
      setClassToken({ handle: r.handle, token: r.token, replaced: r.replaced, max: r.max, offline_after: r.offline_after });
    });
  };
  const revokeToken = (h: string, live: boolean) => {
    if (!confirm(live ? `Revoke @${h}'s class token and end every live wrapper now? Their claims go back to the queue.` : `Revoke @${h}'s class token? It stops enrolling new wrappers now; running wrappers keep working.`)) return;
    void fleetAct(() => api("fleet.revoke", { handle: h }, { live }));
  };
  // A worker class's ephemeral wrappers share their holds, there with none live too: `class` names them, as in the CLI.
  const heldOf = (m: any): { wr: any; hold: any }[] => [
    ...(m.class_holds ?? []).map((hold: any) => ({ wr: { id: "class", name: "every ephemeral wrapper", clear_holds: m.clear_holds }, hold })),
    ...(m.wrappers ?? []).flatMap((wr: any) => wr.holds.map((hold: any) => ({ wr, hold }))),
  ];
  const kick = (h: string, wr: any) => {
    if (!confirm(`End @${h}'s wrapper ${wr.name ?? wr.id} now? Its session ends and its claims go back to the queue.`)) return;
    void fleetAct(() => api("fleet.kick", { id: wr.id }));
  };
  const clearHold = (h: string, wrapper: string, provider: string) => void fleetAct(() => api("holds.clear", { handle: h }, { wrapper, provider }).catch((x) => {
    // Already lifted: the row is stale, so read the list again; the error stays.
    if (x instanceof ApiError && x.problem["code"] === "no_hold") void refetch();
    throw x;
  }));
  // A role change that leaves a lead silent says so: the server's own words, until the next change.
  const [warnings, setWarnings] = createSignal<string[]>([]);
  const issue = async (purpose: string, handle: string) => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    setCopyStatus("");
    try {
      const r = await api("auth.tickets", {}, { purpose, handle });
      setClassToken(null);
      setCliSetup(purpose === "cli-login" ? { ...r, handle } : null);
      setInvitedHandle("");
      // A host ticket enrols @handle's wrapper (ADR 0002); its own MUE_HOST_HOME lets several share a machine.
      setLink(purpose === "cli-login" ? "" : purpose === "host" ? `${r.command}\n${r.run}` : r.url ? linkText(r) : `${purpose} ticket for ${handle}: ${r.ticket}`);
    } catch (e) {
      setErr(problemText(e));
    } finally { setBusy(false); }
  };
  createEffect(() => {
    if (!link() && !cliSetup() && !classToken()) return;
    const frame = requestAnimationFrame(() => { accessPanel?.scrollIntoView({ block: "nearest" }); accessPanel?.focus({ preventScroll: true }); });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const admin = () => ["owner", "admin"].includes(me()?.role ?? "");
  // The org structure (ADR 0004): each member under its manager, depth first; the rest at the top.
  const tree = createMemo(() => {
    const all: any[] = data()?.members ?? [];
    const out: { m: any; depth: number }[] = [];
    const walk = (m: any, depth: number) => {
      out.push({ m, depth });
      for (const r of all.filter((x) => x.manager === m.handle)) walk(r, depth + 1);
    };
    for (const m of all.filter((x) => !x.manager || !all.some((y) => y.handle === x.manager))) walk(m, 0);
    return out;
  });
  const setManager = async (h: string) => {
    const v = prompt(`Who does @${h} report to? A handle, or empty for nobody.`, data()?.members.find((m: any) => m.handle === h)?.manager ?? "");
    if (v === null) return;
    setErr("");
    try {
      await api("people.manager", { handle: h }, { manager: v.trim() ? v.trim().replace(/^@/, "") : null });
      void refetch();
    } catch (x) {
      setErr(problemText(x));
    }
  };
  const setTeamManager = async (team: any) => {
    const v = prompt(`Who leads the ${team.title} team? Everyone in it will count as reporting to them. A handle, or empty for nobody.`, team.manager ?? "");
    if (v === null) return;
    setErr("");
    try {
      await api("people.team_manager", { team: team.name }, { manager: v.trim() ? v.trim().replace(/^@/, "") : null });
      void refetch();
    } catch (x) {
      setErr(problemText(x));
    }
  };
  const owner = () => me()?.role === "owner";
  // Every change below is one applied draft; the server says no with a reason, shown as the error.
  const change = async (fn: () => Promise<unknown>) => {
    setErr("");
    try {
      await fn();
      void refetch();
    } catch (x) {
      setErr(problemText(x));
    }
  };
  const setRole = (m: any, role: "member" | "admin" | "owner") => {
    if ((role === "owner" || m.role === "owner") && !confirm(role === "owner" ? `Make @${m.handle} an owner? Owners can change everything, including other owners.` : `Take owner away from @${m.handle}? They become ${role === "admin" ? "an admin" : "a member"}.`)) return;
    setWarnings([]);
    void change(async () => setWarnings((await api("people.role", { handle: m.handle }, { role })).warnings ?? []));
  };
  const [teamName, setTeamName] = createSignal("");
  const [teamTitle, setTeamTitle] = createSignal("");
  const createTeam = (e: Event) => {
    e.preventDefault();
    void change(async () => {
      await api("people.team_create", {}, { name: teamName().trim(), title: teamTitle().trim() || undefined });
      setTeamName("");
      setTeamTitle("");
    });
  };
  const renameTeam = (team: any) => {
    const v = prompt(`New title for the ${team.title} team (#${team.name} stays its name):`, team.title);
    if (v === null || !v.trim() || v.trim() === team.title) return;
    void change(() => api("people.team_rename", { team: team.name }, { title: v.trim() }));
  };
  const deleteTeam = (team: any) => {
    if (!confirm(`Delete the ${team.title} team? Its members leave it, and channel grants to team:${team.name} are taken out, in one configuration change.`)) return;
    void change(() => api("people.team_delete", { team: team.name }));
  };
  const [editingTeam, setEditingTeam] = createSignal<any>(null);
  // Each member's linked chat accounts (ADR 0016), shown to admins.
  const allLinks = useAllLinks();
  const [auditOf, setAuditOf] = createSignal("");
  // Another member's passkeys (admins; an owner's only owners), as `mue passkeys --member <handle>`.
  const [passkeysOf, setPasskeysOf] = createSignal("");
  // A demotion arrives as a configuration change: losing audit_others closes another member's History, which the server now refuses.
  createEffect(() => { const h = auditOf(); if (h && h !== me()?.member.handle && !me()?.can?.audit_others) setAuditOf(""); });
  const [auditHandle, setAuditHandle] = createSignal("");
  const signOut = async () => {
    await api("auth.logout").catch(() => {});
    for (const k of Object.keys(localStorage)) if (k.startsWith("mue:")) localStorage.removeItem(k);
    location.href = "/";
  };
  const focusSection = (id: string) => requestAnimationFrame(() => { const target = document.getElementById(id); target?.scrollIntoView({ block: "start" }); target?.focus({ preventScroll: true }); });
  const sessionRow = (s: any) => (
    <div class="row"><span class={`chip ${s.current ? "st-ready" : ""}`}>{s.current ? "Current session" : s.kind === "browser" ? "Browser" : s.kind}</span><span class="row-title"><span class="strong" title={s.device ?? ""}>{sessionLabel(s.device, s.kind)}</span><span class="session-detail muted small">Signed in {new Date(s.created_at).toLocaleString()}<Show when={s.reauth_at}> · ends {new Date(s.reauth_at).toLocaleString()}</Show></span></span><span class="muted small">Active {ago(s.last_seen_at ?? s.created_at)}</span>
      <Show when={s.current} fallback={<button class="btn ghost small" aria-label={`Revoke ${sessionLabel(s.device, s.kind)} session from ${new Date(s.created_at).toLocaleString()}`} onClick={async () => {
        if (!confirm(`Sign out ${sessionLabel(s.device, s.kind)}? This session will end immediately.`)) return;
        try { await api("sessions.revoke", { id: s.id }); void refetchSessions(); } catch (e) { setErr(problemText(e)); }
      }}>Revoke</button>}><span class="muted small">You're using this session</span></Show>
    </div>
  );
  return (
    <div class="page">
      <header class="page-head">
        <h1>People</h1>
        <button class="btn ghost" onClick={signOut}>Sign out</button>
      </header>
      <nav class="settings-sections" aria-label="People sections"><a class="btn ghost small" href="#settings-members" onClick={() => focusSection("settings-members")}>Members</a><a class="btn ghost small" href="#settings-contacts" onClick={() => focusSection("settings-contacts")}>Contacts</a><a class="btn ghost small" href="#settings-security" onClick={() => focusSection("settings-security")}>Passkeys</a><a class="btn ghost small" href="#settings-sessions" onClick={() => focusSection("settings-sessions")}>Sessions</a></nav>
      <p class="muted small">Members, roles and teams are configuration: each change made here is an applied draft on <A href="/config?path=people/teams.yaml">people/</A> files. Members are listed under their manager; a manager, or the manager of a team, can act and run work wherever the people below them can.</p>
      <Show when={link() || cliSetup() || classToken()}>
        <div ref={accessPanel} class="card note member-access" tabIndex={-1} role="region" aria-label="Member access">
          <Show when={classToken()}>{(t) => <>
            <div class="strong">Class token for @{t().handle}</div>
            <p class="small">Shown once{t().replaced ? "; the previous token no longer enrols new wrappers" : ""}. Keep it where the class's containers read it (MUE_CLASS_TOKEN). Each container enrols an ephemeral wrapper, at most {t().max} live, each ended after {t().offline_after} unheard:</p>
            <code class="break pre-wrap">{`${t().token}\n\nmue host enrol --server ${location.origin} --class-token "$MUE_CLASS_TOKEN"\nmue host run`}</code>
          </>}</Show>
          <Show when={link()}><div class="small">Single-use link or ticket:</div><code class="break pre-wrap">{link()}</code><Show when={invitedHandle()}><div class="actions"><button class="btn ghost small" disabled={busy()} onClick={() => issue("cli-login", invitedHandle())}>Create CLI ticket for @{invitedHandle()}</button></div></Show></Show>
          <Show when={cliSetup()}>{(c) => <>
            <div class="strong">CLI setup for @{c().handle}</div>
            <p class="small"><a href={c().install_url} target="_blank" rel="noopener">Installation guide</a> · <a href={c().skill_url} target="_blank" rel="noopener">Agent installation skill</a></p>
            <textarea ref={setupTextArea} readOnly rows={6} aria-label="CLI setup instructions" value={setupText()} />
            <div class="actions"><button class="btn ghost small" onClick={copySetup}>Copy setup instructions</button><span class="small muted" role="status">{copyStatus()}</span></div>
          </>}</Show>
        </div>
      </Show>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <For each={warnings()}>{(w) => <div class="error" role="alert">{w}</div>}</For>
      <Show when={admin()}><SignupRequests teams={data()?.teams ?? []} onJoined={() => void refetch()} /></Show>
      <div class="members-head"><h2 id="settings-members" class="section-heading settings-section" tabIndex={-1}>Members</h2>
        <div class="config-browser-sections" role="group" aria-label="Show members as">
          <button class="btn ghost small" aria-pressed={!chartView()} onClick={() => setSp({ view: undefined })}>List</button>
          <button class="btn ghost small" aria-pressed={chartView()} onClick={() => setSp({ view: "chart" })}>Chart</button>
        </div>
      </div>
      <Show when={chartView()}><Show when={data()} fallback={<p class="muted small" role="status">Loading…</p>}>{(d) => <OrgChart members={d().members} teams={d().teams} />}</Show></Show>
      <Show when={!chartView()}>
      <div class="list">
        <For each={tree()}>{({ m, depth }) => (
          <div class="row member-row" style={{ "padding-left": depth ? `${depth * 24}px` : undefined }}>
            <div class="member-identity">
              <Avatar m={m} />
              <div class="member-details">
                {/* The avatar says person or agent; role and teams are plain facts. Only a problem gets a chip. */}
                <div class="member-name"><span class="strong">{m.name || m.handle}</span><span class="muted small">@{m.handle} · {m.role}<Show when={m.manager}> · reports to @{m.manager}</Show></span><Show when={m.kind === "agent"}><span class="role-tag">Agent</span></Show></div>
                <div class="member-meta muted small"><Show when={m.teams.length}><span>{m.teams.map((team: string) => `#${team}`).join(" · ")}</span></Show><Show when={m.disabled}><span class="chip st-failed">Disabled</span></Show><Show when={m.kind === "agent" && !m.fleet}><span class={`chip wrapper-chip ${m.wrapper?.last_seen_at ? "st-claimed" : "st-waiting"}`}><Icon name={m.wrapper?.last_seen_at ? "active" : "alert"} />{m.wrapper?.last_seen_at ? `Wrapper active ${ago(m.wrapper.last_seen_at)}` : "No wrapper enrolled"}</span></Show><Show when={m.kind === "agent" && !m.fleet && (m.wrappers ?? []).length <= 1 && diskFree(m.wrapper)}>{(f) => <DiskFree f={f()} />}</Show><Show when={m.kind === "agent" && !m.fleet && m.wrappers?.length === 1 && m.wrappers[0].environments.length}><span>Environments: {environmentsText(m.wrappers[0].environments)}</span></Show>
                  <Show when={m.fleet}><span class={`chip wrapper-chip ${m.fleet.live ? "st-claimed" : "st-waiting"}`}><Icon name={m.fleet.live ? "active" : "alert"} />{`Worker class · ${m.fleet.live} of ${m.fleet.max} wrappers live`}</span><Show when={m.fleet.manage && !m.fleet.token}><span class="chip st-waiting">No class token</span></Show><Show when={m.fleet.token}><span>Class token issued {ago(m.fleet.token.created_at)}{m.fleet.token.last_used_at ? `, used ${ago(m.fleet.token.last_used_at)}` : ", not used yet"}</span></Show><Show when={demandOf(m.handle)}>{(text) => <span>{text()}</span>}</Show></Show></div>
                {/* Each live wrapper of a worker class (ADR 0014), or of any agent with more than one or with an ephemeral one
                    (a class whose fleet: was taken off keeps its live wrappers until they end). */}
                <Show when={allLinks.byMember().get(m.handle)}>{(ls) => (
                  <div class="member-meta muted small" aria-label={`@${m.handle}'s linked chat accounts`}>Chat: {ls().map((l: any) => `${l.connector} ${l.name ?? l.user} (${l.workspace}/${l.user})`).join(" · ")}</div>
                )}</Show>
                <Show when={m.kind === "agent" && (m.fleet || (m.wrappers ?? []).length > 1 || (m.wrappers ?? []).some((wr: any) => wr.ephemeral)) && (m.wrappers ?? []).length}>
                  <ul class="wrapper-list small" aria-label={`@${m.handle}'s wrappers`}>
                    <For each={m.wrappers}>{(wr: any) => (
                      <li><span class="strong">{wr.name ?? wr.id}</span>{wr.ephemeral ? <span class="role-tag">Ephemeral</span> : <span class="role-tag">Permanent</span>}<span class="muted">{wr.last_seen_at ? `Active ${ago(wr.last_seen_at)}` : "Not heard from yet"}{` · ${wr.claims} ${wr.claims === 1 ? "claim" : "claims"}`}{wr.draining ? " · Draining" : ""}{wr.environments.length ? ` · Environments: ${environmentsText(wr.environments)}` : ""}</span><Show when={diskFree(wr)}>{(f) => <DiskFree f={f()} />}</Show>
                        <Show when={wr.kick}><button class="btn ghost small" disabled={busy()} aria-label={`End wrapper ${wr.name ?? wr.id}`} onClick={() => kick(m.handle, wr)}>End</button></Show></li>
                    )}</For>
                  </ul>
                </Show>
                {/* A provider its wrapper, or its class's, takes no runs on for now: a usage limit, or a failed sign-in. */}
                <Show when={heldOf(m).length}>
                  <ul class="wrapper-list small" aria-label={`@${m.handle}'s provider holds`}>
                    <For each={heldOf(m)}>{({ wr, hold }) => (
                      <li><span class="chip wrapper-chip st-waiting"><Icon name="alert" />{hold.provider} held</span><span class="muted">{hold.reason === "auth" ? "Could not sign in" : "Usage limit"}{hold.probing ? " · trying one run at a time" : ` · until ${new Date(hold.until).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`}{wr.id === "class" || m.wrappers.length > 1 ? ` · ${wr.name ?? wr.id}` : ""}</span>
                        <Show when={wr.clear_holds}><button class="btn ghost small" disabled={busy()} aria-label={`Clear @${m.handle}'s ${hold.provider} hold`} onClick={() => clearHold(m.handle, wr.id, hold.provider)}>Clear hold</button></Show></li>
                    )}</For>
                  </ul>
                </Show>
              </div>
            </div>
            <Show when={admin() || m.handle === me()?.member.handle || m.fleet?.manage}><div class="member-actions">
              <Show when={admin() && m.kind === "agent" && !m.fleet && !m.wrapper?.last_seen_at}><button class="btn ghost small" disabled={busy()} onClick={() => issue("host", m.handle)}>Enrol wrapper</button></Show>
              <Show when={m.fleet?.manage && !m.fleet.token}><button class="btn ghost small" disabled={busy()} onClick={() => rotateToken(m.handle, false)}>Create class token</button></Show>
              <ActionMenu label={`Actions for @${m.handle}`}>
                <Show when={admin() && m.kind === "human"}><button class="link" onClick={() => issue("login", m.handle)}>Create login link</button></Show>
                <Show when={admin() || m.handle === me()?.member.handle}><button class="link" disabled={busy()} onClick={() => issue("cli-login", m.handle)}>Create CLI ticket</button></Show>
                <Show when={m.fleet?.manage}>
                  <button class="link" disabled={busy()} onClick={() => rotateToken(m.handle, !!m.fleet.token)}>{m.fleet.token ? "Rotate class token" : "Create class token"}</button>
                  <Show when={m.fleet.token}><button class="link danger" disabled={busy()} onClick={() => revokeToken(m.handle, false)}>Revoke class token</button></Show>
                  <Show when={m.fleet.live}><button class="link danger" disabled={busy()} onClick={() => revokeToken(m.handle, true)}>Revoke token and end live wrappers</button></Show>
                </Show>
                <Show when={me()?.can?.audit_others || m.handle === me()?.member.handle}><button class="link" onClick={() => setAuditOf(m.handle)}>History</button></Show>
                <Show when={admin() && m.kind === "human" && m.handle !== me()?.member.handle && (owner() || m.role !== "owner")}><button class="link" onClick={() => setPasskeysOf(m.handle)}>Sign-in</button></Show>
                <Show when={admin()}><button class="link" disabled={busy()} onClick={() => setManager(m.handle)}>Set manager</button></Show>
                <Show when={admin() && (owner() || m.role !== "owner")}>
                  <For each={(["member", "admin", "owner"] as const).filter((r) => r !== m.role && (r !== "owner" || owner()))}>{(r) => (
                    <button class="link" disabled={busy()} onClick={() => setRole(m, r)}>{r === "member" ? "Make member" : r === "admin" ? "Make admin" : "Make owner"}</button>
                  )}</For>
                </Show>
                <Show when={admin() && m.kind === "agent"}><button class="link" disabled={busy()} onClick={() => issue("host", m.handle)}>Create host ticket</button></Show>
                <Show when={admin() && m.handle !== me()?.member.handle}>
                  <button class={`link ${m.disabled ? "" : "danger"} menu-divider`} onClick={() => suspend(m.handle, m.disabled)}>{m.disabled ? "Restore" : "Suspend"} @{m.handle}</button>
                  <button class="link danger" onClick={() => remove(m.handle)}>Remove @{m.handle}</button>
                </Show>
              </ActionMenu>
            </div></Show>
          </div>
        )}</For>
      </div>
      </Show>
      {/* A removed member is no longer listed above; their history stays readable by handle (mue audit <handle>). */}
      <Show when={me()?.can?.audit_others}>
        <form class="inline-form invite-form" aria-label="History of any member" onSubmit={(e) => { e.preventDefault(); const h = auditHandle().trim().replace(/^@/, ""); if (h) setAuditOf(h); }}>
          <label>Handle, including removed members<input placeholder="For example, alex-chen" value={auditHandle()} onInput={(e) => setAuditHandle(e.currentTarget.value)} /></label>
          <button class="btn ghost" disabled={!auditHandle().trim()}>Show history</button>
        </form>
      </Show>
      <AuditDialog handle={auditOf()} onClose={() => setAuditOf("")} />
      <MemberPasskeysDialog handle={passkeysOf()} onClose={() => setPasskeysOf("")} />
      <h2 class="section-heading">Teams</h2>
      <p class="muted small">A team's manager acts where everyone in the team can, as a member's own manager does.</p>
      <div class="list">
        <For each={data()?.teams ?? []}>{(t: any) => {
          const size = () => (data()?.members ?? []).filter((m: any) => m.teams.includes(t.name)).length;
          return (
            <div class="row">
              <span class="row-title"><span class="strong">{t.title}</span> <span class="muted small">#{t.name} · {size()} {size() === 1 ? "member" : "members"}</span></span>
              <span class="muted small">{t.manager ? `Led by @${t.manager}` : "No manager"}</span>
              <Show when={admin()}>
                <button class="btn ghost small" aria-label={`Edit the members of the ${t.title} team`} onClick={() => setEditingTeam(t)}>Members</button>
                <ActionMenu label={`Actions for the ${t.title} team`}>
                  <button class="link" onClick={() => renameTeam(t)}>Rename</button>
                  <button class="link" onClick={() => setTeamManager(t)}>Set manager</button>
                  <button class="link danger menu-divider" onClick={() => deleteTeam(t)}>Delete team</button>
                </ActionMenu>
              </Show>
            </div>
          );
        }}</For>
      </div>
      <Show when={admin()}>
        <form class="inline-form invite-form" aria-label="Create a team" onSubmit={createTeam}>
          <label>Team title<input placeholder="For example, Support" value={teamTitle()} onInput={(e) => { if (teamName() === handleFor(teamTitle())) setTeamName(handleFor(e.currentTarget.value)); setTeamTitle(e.currentTarget.value); }} /></label>
          <label>Team name<input required placeholder="For example, support" value={teamName()} onInput={(e) => setTeamName(e.currentTarget.value)} /></label>
          <button class="btn" disabled={!teamName().trim()}>Create team</button>
        </form>
        <TeamMembersDialog team={editingTeam()} members={data()?.members ?? []} onClose={() => setEditingTeam(null)} onSaved={() => void refetch()} />
      </Show>
      <Show when={admin()}>
        <h2 class="section-heading">Add a member</h2>
        <form class="inline-form invite-form" onSubmit={invitePerson}>
          <label>Member type<select disabled={busy()} value={kind()} onChange={(e) => setKind(e.currentTarget.value === "agent" ? "agent" : "human")}><option value="human">Person</option><option value="agent">Agent</option></select></label>
          {/* The handle follows the display name until it's edited by hand. */}
          <label>Display name<input readOnly={busy()} placeholder="For example, Alex Chen" value={name()} onInput={(e) => { if (handle() === handleFor(name())) setHandle(handleFor(e.currentTarget.value)); setName(e.currentTarget.value); }} /></label>
          <label>Handle<input required readOnly={busy()} placeholder="For example, alex-chen" value={handle()} onInput={(e) => setHandle(e.currentTarget.value)} /></label>
          <button class="btn primary" disabled={busy() || !handle().trim()}>{busy() ? "Adding…" : kind() === "agent" ? "Create agent" : "Invite person"}</button>
        </form>
      </Show>
      <section id="settings-contacts" class="settings-section" tabIndex={-1} aria-labelledby="settings-contacts-title">
        <h2 id="settings-contacts-title" class="section-heading">Contacts</h2>
        <p class="muted small">People outside Mue that channels email are in <A href="/rolodex">Rolodex</A>, with their tags and a summary.</p>
      </section>
      <section id="settings-security" class="settings-section" tabIndex={-1} aria-label="Passkeys"><PasskeySettings /></section>
      <SignInAccounts />
      <OwnAgentLink />
      <LinkedAccounts />
      <h2 id="settings-sessions" class="section-heading settings-section" tabIndex={-1}>Your sessions</h2>
      <p class="muted small">Your current session is shown first. Use Sign out to end it, or review your other sessions below.</p>
      <Show when={mySessions()} fallback={<p class="muted small" role="status">Loading sessions…</p>}>
      <div class="list">
        <For each={(mySessions() ?? []).filter((s: any) => s.current)}>{sessionRow}</For>
      </div>
      <Show when={mySessions()?.some((s: any) => !s.current)} fallback={<p class="muted small">No other active sessions.</p>}><details class="session-history"><summary>Other sessions ({mySessions()?.filter((s: any) => !s.current).length})</summary><div class="list"><For each={(mySessions() ?? []).filter((s: any) => !s.current)}>{sessionRow}</For></div></details></Show>
      </Show>
    </div>
  );
}

/** A member's history (mue audit): each configuration revision that changed their file, and suspensions. */
function AuditDialog(props: { handle: string; onClose: () => void }) {
  let dialog!: HTMLDialogElement;
  const [audit] = createResource(() => props.handle || null, (handle) => api("people.audit", { handle }));
  createEffect(on(() => props.handle, (h) => {
    if (h) { if (!dialog.open) dialog.showModal(); }
    else if (dialog.open) dialog.close();
  }));
  return (
    <dialog ref={dialog} class="wf-dialog" aria-labelledby="audit-dialog-title" onClose={props.onClose}>
      <div class="wf-dialog-head">
        <h2 id="audit-dialog-title">History of @{props.handle}</h2>
        <button type="button" class="btn ghost icon-btn" aria-label="Close" onClick={() => dialog.close()}><Icon name="close" /></button>
      </div>
      {/* Closed, the dialog keeps nothing: a History closed by lost access leaves no revisions in the page. */}
      <Show when={props.handle}><Show when={!audit.error} fallback={<p class="error" role="alert">{problemText(audit.error)}</p>}>
        <Show when={!audit.loading && audit()} fallback={<p class="muted small" role="status">Loading…</p>}>{(a) => (
          <>
            <p class="muted small">Changes to <A href={`/config?path=${encodeURIComponent(a().path)}`}>{a().path}</A>, oldest first.</p>
            <Show when={a().changes.length || a().suspensions.length} fallback={<p class="muted small" role="status">No configuration revision has touched this file: check the handle.</p>}>
            <div class="list audit-list" aria-label="Configuration changes"><For each={a().changes}>{(c: any) => (
              <div class="row audit-row">
                <span class={`chip ${c.change === "removed" ? "st-failed" : c.change === "added" ? "st-ready" : ""}`}>{c.change}</span>
                <span class="row-title"><span class="strong">{c.rev}</span><span class="muted small session-detail">by @{c.by}{c.for ? `, for @${c.for}` : ""} · {new Date(c.at).toLocaleString()}</span></span>
              </div>
            )}</For></div>
            <Show when={a().suspensions.length}>
              <h3 class="ops-subhead">Suspensions</h3>
              <div class="list" aria-label="Suspensions"><For each={a().suspensions}>{(x: any) => (
                <div class="row"><span class={`chip ${x.kind === "member.suspended" ? "st-failed" : "st-ready"}`}>{x.kind === "member.suspended" ? "suspended" : "restored"}</span><span class="muted small">{new Date(x.created_at).toLocaleString()}</span></div>
              )}</For></div>
            </Show>
            </Show>
          </>
        )}</Show>
      </Show></Show>
    </dialog>
  );
}

/** How another member signs in, for an admin (an owner's for an owner): their accounts, each with Unlink, and passkeys, each with Remove. Suspending them removes all. */
function MemberPasskeysDialog(props: { handle: string; onClose: () => void }) {
  let dialog!: HTMLDialogElement;
  const [list, { refetch }] = createResource(() => props.handle || null, (member) => api<any[]>("passkeys.list", {}, undefined, { member }));
  const [accounts, { refetch: refetchAccounts }] = createResource(() => props.handle || null, (member) => api<SignInAccount[]>("identities.list", {}, undefined, { member }));
  const unlink = async (a: SignInAccount) => {
    if (!confirm(`Unlink @${props.handle}'s ${a.email ?? a.title}? The browsers and terminals signed in with it are signed out. While its address is on their member file, they can link it again.`)) return;
    try { await api("identities.unlink", { id: a.id }); void refetchAccounts(); } catch (e) { setErr(problemText(e)); }
  };
  const [err, setErr] = createSignal("");
  createEffect(on(() => props.handle, (h) => {
    setErr("");
    if (h) { if (!dialog.open) dialog.showModal(); }
    else if (dialog.open) dialog.close();
  }));
  const remove = async (p: any) => {
    if (!confirm(`Remove @${props.handle}'s passkey ${p.name}? It can no longer sign in.`)) return;
    try { await api("passkeys.revoke", { id: p.id }); void refetch(); } catch (e) { setErr(problemText(e)); }
  };
  return (
    <dialog ref={dialog} class="wf-dialog" aria-labelledby="member-passkeys-title" onClose={props.onClose}>
      <div class="wf-dialog-head">
        <h2 id="member-passkeys-title">How @{props.handle} signs in</h2>
        <button type="button" class="btn ghost icon-btn" aria-label="Close" onClick={() => dialog.close()}><Icon name="close" /></button>
      </div>
      <Show when={props.handle}><Show when={!accounts.error} fallback={<p class="error" role="alert">{problemText(accounts.error)}</p>}>
        <Show when={!accounts.loading && accounts()?.length}><div class="list" aria-label={`@${props.handle}'s sign-in accounts`}><For each={accounts()}>{(a) => (
          <div class="row">
            <span class="row-title"><span class="strong">{a.email ?? "(no address)"}</span><span class="muted small session-detail">{accountUse(a)}</span></span>
            <button class="btn ghost small" aria-label={`Unlink ${a.email ?? a.title} of @${props.handle}`} onClick={() => void unlink(a)}>Unlink</button>
          </div>
        )}</For></div></Show>
      </Show></Show>
      <Show when={props.handle}><Show when={!list.error} fallback={<p class="error" role="alert">{problemText(list.error)}</p>}>
        <Show when={!list.loading && list()} fallback={<p class="muted small" role="status">Loading…</p>}>{(ps) => (
          <Show when={ps().length} fallback={<p class="muted small" role="status">@{props.handle} has no passkeys.</p>}>
            <div class="list" aria-label={`@${props.handle}'s passkeys`}><For each={ps()}>{(p: any) => (
              <div class="row">
                <span class="row-title"><span class="strong">{p.name}</span><span class="muted small session-detail">{p.rp_id} · added {agoText(p.created_at)} · {p.last_used_at ? `used ${agoText(p.last_used_at)}` : "never used"}</span></span>
                <button class="btn ghost small" aria-label={`Remove passkey ${p.name} of @${props.handle}`} onClick={() => remove(p)}>Remove</button>
              </div>
            )}</For></div>
          </Show>
        )}</Show>
      </Show></Show>
      <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
      <p class="muted small">Suspending @{props.handle} removes all of them. CLI: <code>mue identities --member {props.handle}</code>, <code>mue passkeys --member {props.handle}</code></p>
    </dialog>
  );
}

/** Who is in a team: tick and untick members, then save as one applied draft (add and remove lists). */
function TeamMembersDialog(props: { team: any; members: any[]; onClose: () => void; onSaved: () => void }) {
  let dialog!: HTMLDialogElement;
  const [picked, setPicked] = createSignal<Set<string>>(new Set());
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const inTeam = () => new Set(props.members.filter((m) => m.teams.includes(props.team?.name)).map((m) => m.handle as string));
  createEffect(on(() => props.team, (t) => {
    if (t) { setPicked(inTeam()); setErr(""); if (!dialog.open) dialog.showModal(); }
    else if (dialog.open) dialog.close();
  }));
  const toggle = (h: string, on: boolean) => setPicked((s) => { const n = new Set(s); if (on) n.add(h); else n.delete(h); return n; });
  const save = async (e: Event) => {
    e.preventDefault();
    const before = inTeam(), after = picked();
    const add = [...after].filter((h) => !before.has(h)), remove = [...before].filter((h) => !after.has(h));
    if (!add.length && !remove.length) return dialog.close();
    setBusy(true);
    setErr("");
    try {
      await api("people.team_members", { team: props.team.name }, { add, remove });
      props.onSaved();
      dialog.close();
    } catch (x) {
      setErr(problemText(x));
    } finally { setBusy(false); }
  };
  return (
    <dialog ref={dialog} class="wf-dialog" aria-labelledby="team-dialog-title" onClose={props.onClose}>
      <form onSubmit={save}>
        <div class="wf-dialog-head">
          <h2 id="team-dialog-title">Members of {props.team?.title}</h2>
          <button type="button" class="btn ghost icon-btn" aria-label="Close" onClick={() => dialog.close()}><Icon name="close" /></button>
        </div>
        <Show when={props.team?.manager}><p class="muted small">Everyone ticked counts as reporting to @{props.team.manager}.</p></Show>
        <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
        <fieldset class="team-picker" disabled={busy()}>
          <legend class="sr-only">Members</legend>
          <For each={props.members}>{(m) => (
            <label class="team-pick"><input type="checkbox" checked={picked().has(m.handle)} onChange={(e) => toggle(m.handle, e.currentTarget.checked)} /><Avatar m={m} small /><span>{m.name || m.handle} <span class="muted small">@{m.handle}</span></span></label>
          )}</For>
        </fieldset>
        <div class="actions"><button class="btn primary" disabled={busy()}>{busy() ? "Saving…" : "Save"}</button><button type="button" class="btn ghost" onClick={() => dialog.close()}>Cancel</button></div>
      </form>
    </dialog>
  );
}
