import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, lazy, on, onCleanup, Show, type ResourceFetcherInfo } from "solid-js";
import { ago, agoText, api, ApiError, changes, draft, problemText, reconciled } from "../api.ts";
import { chosenTemplate, emptyProjectForm, isDirty, NEW_PROJECT, planKey, projectEditKey, type MessageDraft, type ProjectFormDraft } from "../edit-drafts.ts";
import { markdown } from "../markdown.ts";
import { firstUnread, followNewest, visibleMessages } from "../message-window.ts";
import { boardColumns, goalSummary, leavesProjectView, newProjectGate, projectHref, projectSlug, projectView } from "../project-board.ts";
import { kept } from "../resource.ts";
import { drafts, protectDrafts, storeScope } from "../unsaved.ts";
import { Icon } from "../icons.tsx";
import { ActionMenu, avatarStyle, Backstop, Empty, LoadError, StateChip } from "./common.tsx";
import { LeadPickers, projectProblem, ProjectEditForm, type LeadOptionsData } from "./project-edit.tsx";
import { headsOf, Message } from "./thread.tsx";
import { LeadTemplateForm, LeadTemplatesPanel } from "./lead-templates.tsx";
import { WakePanel } from "./project-wake.tsx";
import { ConcludePanel, FollowsPanel, InstancesPanel, KindApplyPanel, TransferPanel } from "./project-lifecycle.tsx";
import { me } from "../store.ts";
import { AttachBar, attachments } from "../files.tsx";
import { leadLine } from "../lead-state.ts";
import { loadThread, WHOLE } from "../thread-load.ts";
import { Dictate } from "../voice.tsx";
import { withDictation } from "../speech.ts";

// No <Suspense> around it: a boundary disposed by a router transition can keep the editor alive. The editor shows its own
// "Opening plan…"; the chunk is preloaded with the Plan view.
const ProjectPlanEditor = lazy(() => import("./project-plan-editor.tsx"));

/**
 * Projects (ADR 0009): a project is a goal with a lead. Its page is the lead thread's conversation beside a board of
 * the project's tagged threads; a plan, when the project keeps one, is a secondary tab. Every action here has a CLI
 * verb: `mue projects`, `mue project`, `mue thread <lead thread>`, `mue lead`, `mue project-new` (`--kind` for an instance of a
 * kind), `mue project-transfer`, `mue project-conclude`, `mue project-reopen`, `mue project-edit --kind`, `mue lead-templates`;
 * for admins, `mue lead-template-new|edit|remove` and `mue leads-channel` (the "Lead templates" panel, `?manage=leads`).
 *
 * The page body holds the data (every resource read through `kept`, so a failed refetch never throws) and the guard's
 * scope; the view sits in a backstop. Unsaved edits live in the draft store (`edit-drafts.ts`), and the view is URL
 * state: `?p=` the project, `?tab=` the view, `?edit=plan` the open plan editor.
 */
export function ProjectsPage() {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const slug = () => (typeof sp["p"] === "string" ? sp["p"] : "");
  const askedTab = () => (typeof sp["tab"] === "string" ? sp["tab"] : undefined);
  const editParam = () => sp["edit"] === "plan";
  // The Edit project form is open exactly while the URL says `?edit=project` (at `field`, when given).
  const editProjectParam = () => sp["edit"] === "project";
  const editField = () => (typeof sp["field"] === "string" ? sp["field"] : undefined);
  const go = (change: Parameters<typeof projectHref>[1], replace = false) => navigate(projectHref({ p: slug() || undefined, tab: askedTab() }, change), { replace });
  // A refetch that fails shows in the banner; its rejection is not an unhandled one.
  const soft = (p: unknown) => { if (p instanceof Promise) p.catch(() => {}); return p; };
  let pageHeading: HTMLHeadingElement | undefined;

  // ---- Data.
  const [listRes, { refetch: refetchList }] = createResource(() => api("projects.list"));
  const list = kept(listRes);
  const projectKey = () => slug() || null;
  const [projectRes, { refetch }] = createResource(projectKey, (s) => api("projects.get", { slug: s }));
  const project = kept(projectRes, projectKey);
  const currentProject = () => { const p = project(); return p?.slug === slug() ? p : undefined; };
  const hasPlan = () => { const p = currentProject(); return !!p && (p.tasks.length > 0 || !!p.channel_path); };
  const tabOf = (asked: string | undefined, editing: boolean) => projectView(asked, { hasPlan: hasPlan(), leadThread: !!currentProject()?.lead_thread }, { editing });
  const tab = () => tabOf(askedTab(), editParam());
  // The plan editor is open exactly while the URL says so (and the project is shown).
  const editingPlan = () => editParam() && !!currentProject();
  // Every draft shown inside a project view (a message edit, the plan editor) is left when the URL changes page,
  // project, resolved view or open editor.
  const leavesView = (to: URL, from: URL) => leavesProjectView(to, from, tabOf);
  const planAccessKey = () => (slug() && (hasPlan() || editParam()) ? slug() : null);
  const [planAccessRes, { refetch: refetchPlanAccess }] = createResource(planAccessKey, (s) => api("access.path", {}, undefined, { path: `projects/${s}/tasks.yaml` }));
  const planAccess = kept(planAccessRes, planAccessKey);
  const canEditPlan = () => { const a = planAccess(); return a?.path === `projects/${slug()}/tasks.yaml` && !!a.you.edit; };
  // Memos: a project refetch that keeps the same lead thread must not notify (it would reset the "New" divider and drop
  // pending attachments).
  const leadThread = createMemo(() => currentProject()?.lead_thread ?? null);
  const leadThreadId = createMemo(() => (tab() === "lead" ? leadThread() : null));
  const [leadRes, { refetch: refetchLead }] = createResource(leadThreadId, (id, { value, refetching }: ResourceFetcherInfo<any>) => loadThread(id, value, { whole: refetching === WHOLE }));
  // Reconciled like ThreadPage, so a live refetch keeps each Message (and an open edit) in place.
  const leadStore = reconciled(leadRes, leadThreadId);
  const leadData = () => { const d = leadStore(); return d?.thread.id === leadThreadId() ? d : undefined; };
  // The conversation is between people and the lead: the @system feed digests stay out of it. The
  // lead still gets them in its wake's Feed, and the thread page and `mue thread` still show them.
  const leadMessages = () => (leadData()?.messages ?? []).filter((m: any) => m.kind !== "digest");
  // An open edit whose message left the latest window stays on screen, as the same row.
  const leadRows = createMemo(() => {
    const d = leadData();
    if (!d) return { rows: [] as any[], pinned: 0 };
    return visibleMessages({ thread: d.thread.id, messages: leadMessages() }, drafts.list(`msg:${d.thread.id}:`).map((e) => ({ thread: d.thread.id, row: (e.value as MessageDraft<any>).row })));
  });
  // The "New" divider, as on the thread page: at the first message after the read cursor as it was on opening.
  const [leadArrival, setLeadArrival] = createSignal<{ thread: string; cursor: string | null } | undefined>();
  createEffect(on(leadThreadId, () => setLeadArrival(undefined)));
  createEffect(() => { const d = leadData(); if (d && leadArrival()?.thread !== d.thread.id) setLeadArrival({ thread: d.thread.id, cursor: d.read_cursor ?? null }); });
  const leadNew = createMemo(() => { const a = leadArrival(); return a && a.thread === leadData()?.thread.id ? firstUnread(leadMessages(), a.cursor, me()?.member.handle) : null; });
  const leadHeads = createMemo(() => headsOf(leadRows().rows, leadNew()));
  createEffect(() => { if (tab() === "plan") void ProjectPlanEditor.preload(); });

  // ---- New project: a lead template, a goal and a lead, then Start (`mue project-new`). The form is open exactly
  // while its draft exists.
  const form = () => drafts.get<ProjectFormDraft>(NEW_PROJECT);
  const creating = () => !!form();
  const f = () => form()?.value ?? emptyProjectForm();
  const formSaving = () => !!form()?.saving;
  const setForm = (patch: Partial<ProjectFormDraft>) => drafts.update<ProjectFormDraft>(NEW_PROJECT, patch);
  const formOpen = () => creating() || null;
  const [templatesRes, { refetch: refetchTemplates }] = createResource(formOpen, () => api("leads.templates"));
  const templates = kept(templatesRes, formOpen);
  // Where the lead thread lives and who may lead it: `lead-options` answers with the server's own rule for the
  // chosen channel (empty: the installation's leads channel, which the project then follows) and owner.
  const optionsKey = () => (creating() ? JSON.stringify({ lead_channel: f().leadChannel, owner: f().owner }) : null);
  const [optionsRes, { refetch: refetchOptions }] = createResource(optionsKey, (k) => api<LeadOptionsData>("leads.options", {}, undefined, JSON.parse(k)));
  const options = kept(optionsRes, optionsKey);
  // The project list for the parent picker.
  const projectChoices = () => (list() ?? []).map((p: any) => ({ slug: p.slug, title: p.title }));
  // The kinds the viewer may start an instance of (ADR 0009): "pick a kind, then paste".
  const kinds = () => (list() ?? []).filter((p: any) => p.kind && p.can_instance);
  const fromKind = () => (f().fromKind ? (list() ?? []).find((p: any) => p.slug === f().fromKind) : undefined);
  // The draft records the gallery's default, so choosing it explicitly is not a change (and the Shell can tell).
  createEffect(() => {
    const first = templates()?.templates[0]?.name ?? "";
    const entry = form();
    if (entry && first && !entry.saving && entry.value.defaultTemplate !== first) setForm({ defaultTemplate: first });
  });
  // A goal alone makes a project: the form is closed only to someone who may not create projects. Lead
  // channels matter once a lead is chosen; with none to choose, the lead pickers say so (an admin gets the action).
  const gate = () => newProjectGate(options(), f());
  const cannotCreate = () => (gate().blocked ? "You may not create projects here. Ask an administrator." : "");
  // ---- Lead templates (admins): the panel (`?manage=leads`) and "New template" from the gallery.
  const admin = () => ["owner", "admin"].includes(me()?.role ?? "");
  const managing = () => sp["manage"] === "leads" && admin();
  const setManaging = (on: boolean) => setSp({ manage: on ? "leads" : undefined });
  const [galleryTemplate, setGalleryTemplate] = createSignal(false);
  // The gallery's template form goes with the New project form, however that closes. A dirty one is asked about first:
  // Close, Escape and the toggle (`closeCreate`) and Start (`create`) ask before it goes.
  const [galleryDirty, setGalleryDirty] = createSignal(false);
  createEffect(() => { if (!creating()) setGalleryTemplate(false); });
  const templateAdded = async (name: string) => {
    setGalleryTemplate(false);
    await refetchTemplates();
    if (form()) setForm({ template: name });
  };
  // Whether you may create the project under this short name, checked before Start (the server still decides). A late
  // answer for an earlier name is ignored; a 404 (a folder you cannot read) means no. Any other failure leaves it
  // unknown: the banner offers Retry, a "no" already known for this name stays, and Start waits.
  const [checkedKey, setCheckedKey] = createSignal("");
  const formKey = createMemo(() => f().key);
  createEffect(on(formKey, (k) => { const t = setTimeout(() => setCheckedKey(k), 300); onCleanup(() => clearTimeout(t)); }));
  const createAccessKey = () => (creating() && /^[a-z0-9][a-z0-9-]*$/.test(checkedKey()) ? checkedKey() : null);
  const [createAccessRes, { refetch: refetchCreateAccess }] = createResource(createAccessKey, async (k) => {
    try {
      const r = await api("access.path", {}, undefined, { path: `projects/${k}/project.yaml` });
      return { key: k, allowed: !!r.you?.edit };
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return { key: k, allowed: false };
      throw e;
    }
  });
  const createAccess = kept(createAccessRes, createAccessKey);
  const noAccessHere = () => { const a = createAccess(); return !!a && a.key === f().key && !a.allowed; };
  const accessUnknown = () => createAccessRes.error !== undefined && createAccessKey() === f().key;
  let newProjectButton: HTMLButtonElement | undefined;
  let shortNameInput: HTMLInputElement | undefined;
  // Only your own New project click focuses the form; a restored one leaves focus alone.
  let focusForm = false;
  const openCreate = (kind = "") => {
    if (creating()) return closeCreate();
    setErr(""); setNotice(""); setStartedThread("");
    focusForm = true;
    drafts.open(NEW_PROJECT, emptyProjectForm(templates()?.templates[0]?.name ?? "", kind));
  };
  const closeCreate = () => {
    const entry = form();
    if (!entry || entry.saving) return;
    const unsaved = [isDirty(entry.value) && "project details", galleryDirty() && "lead template"].filter(Boolean).join(" and ");
    if (unsaved && !confirm(`Discard your unsaved ${unsaved}?`)) return;
    setGalleryTemplate(false);
    drafts.discard(NEW_PROJECT);
    setErr("");
    newProjectButton?.focus();
  };
  const create = async (e: Event) => {
    e.preventDefault();
    const entry = form();
    if (!entry || entry.saving || cannotCreate() || noAccessHere() || accessUnknown()) return;
    const v = entry.value;
    setErr("");
    // One prompt, a channel and an agent: the name and short name come from the prompt unless given. From a kind, the
    // prompt alone: the kind gives the lead, its channel and its settings.
    if (!v.goal.trim()) return setErr(v.fromKind ? "Paste the request." : "Write what the project is for.");
    if (!v.fromKind && gate().channelNeeded && !v.leadChannel) return setErr("Choose the channel where you talk to the lead.");
    if (galleryDirty() && !confirm("Discard your unsaved lead template?")) return;
    const ticket = drafts.beginSave(NEW_PROJECT);
    if (!ticket) return;
    try {
      const r = await api("projects.create", {}, v.fromKind
        ? { ...(v.key ? { slug: v.key } : {}), ...(v.name.trim() ? { title: v.name.trim() } : {}), goal: v.goal, kind: v.fromKind }
        : {
          ...(v.key ? { slug: v.key } : {}), ...(v.name.trim() ? { title: v.name.trim() } : {}), goal: v.goal, ...(v.lead ? { lead: v.lead } : {}),
          ...(chosenTemplate(v) ? { template: chosenTemplate(v) } : {}), ...(v.leadChannel ? { lead_channel: v.leadChannel } : {}),
          ...(v.owner ? { owner: v.owner } : {}), ...(v.parent ? { parent: v.parent } : {}),
        });
      // Only for the form this Start was sent for: cleared, closed, then the new project.
      if (!drafts.finishSave(ticket)) return;
      arrival = { slug: r.slug, notice: r.lead ? (r.lead_problem || r.lead_runtime?.text ? "" : `Project started. @${r.lead} is reading your prompt.`) : "Project started, with no lead." };
      go({ p: r.slug });
      soft(refetchList());
    } catch (e) {
      if (drafts.finishSave(ticket, e instanceof ApiError && e.problem["code"] === "project_exists" ? "That short name is already in use. Choose another." : projectProblem(e))) requestAnimationFrame(() => shortNameInput?.focus());
    }
  };

  // ---- Messages belong to the project and view they were shown in: cleared once a navigation has happened (a guard
  // may cancel it), except the notice a just-created project arrives with.
  const [err, setErr] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [startedThread, setStartedThread] = createSignal("");
  let arrival: { slug: string; notice: string } | undefined;
  // The resolved view, not the raw ?tab=: pinning the view in the URL (opening an edit) is not a navigation.
  const viewKey = createMemo(() => `${slug()} ${tab()}`);
  createEffect(on(viewKey, () => {
    setErr(""); setStartedThread(""); setNotice(arrival?.slug === slug() ? arrival.notice : "");
    arrival = undefined;
  }, { defer: true }));
  const selectProject = (selected: string) => {
    if (formSaving() || starting()) return;
    go({ p: selected });
  };
  const selectTab = (next: "lead" | "plan") => go({ tab: next });
  // Opening a draft pins the resolved view in the URL, so a lead thread appearing or a plan emptying can't change it.
  const pinView = () => { if (!askedTab()) go({ tab: tab() }, true); };

  // ---- The page's drafts, for the one guard: message edits and the plan editor leave with their view; the form only
  // with the page.
  protectDrafts(storeScope(
    (key) => key === NEW_PROJECT || key === planKey(slug()) || key === projectEditKey(slug()) || (!!currentProject()?.lead_thread && key.startsWith(`msg:${currentProject()!.lead_thread}:`)),
    (e) => (e.key === NEW_PROJECT ? (to, from) => to.pathname !== from.pathname : leavesView),
  ));

  // ---- The page follows the work live: the list, the project, its plan access and its lead thread.
  createEffect(on(changes, (c) => {
    if (!c.n) return;
    soft(refetchList());
    if (slug()) soft(refetch());
    if (c.config && slug() && (hasPlan() || editParam())) soft(refetchPlanAccess());
    // The gallery, the members and the channels come from the configuration.
    if (c.config && creating()) { soft(refetchTemplates()); soft(refetchOptions()); }
    const lead = leadThreadId();
    if (lead && (c.all || c.threads.includes(lead))) soft(refetchLead(c.all ? WHOLE : true));
  }, { defer: true }));
  const errors = () => [listRes.error, projectRes.error, planAccessRes.error, leadRes.error, templatesRes.error, optionsRes.error, createAccessRes.error];
  // Refetch whatever the view reads (a render error is not a resource error), and wait for it.
  const retryAll = () => Promise.allSettled([refetchList(), refetch(), refetchPlanAccess(), refetchLead(), refetchTemplates(), refetchOptions(), refetchCreateAccess()]);
  const retryFailed = () => Promise.allSettled([
    listRes.error && refetchList(), projectRes.error && refetch(), planAccessRes.error && refetchPlanAccess(),
    leadRes.error && refetchLead(), templatesRes.error && refetchTemplates(), optionsRes.error && refetchOptions(),
    createAccessRes.error && refetchCreateAccess(),
  ]);

  // ---- Lead tab: talk to the lead (`mue lead <project> "<text>"`).
  const message = createMemo(() => draft(`lead:${slug()}`));
  // Pasted, dropped or attached files, uploaded for the lead thread as the thread composer does (ADR 0011).
  const att = attachments(() => ({ thread: leadThread() ?? "" }));
  createEffect(on(leadThread, () => att.clear(), { defer: true }));
  const [sending, setSending] = createSignal(false);
  let conversation: HTMLDivElement | undefined;
  // Follows the newest message id: at the bottom (as recorded at the last scroll), after your own Send, or on opening.
  let atBottom = true;
  let sent = false;
  let shown: { thread: string; newest: string | undefined } | undefined;
  const toBottom = () => { if (conversation) conversation.scrollTop = conversation.scrollHeight; };
  const leadKey = createMemo(() => { const d = leadData(); return d ? `${d.thread.id} ${leadMessages().at(-1)?.id ?? ""}` : ""; });
  createEffect(on(leadKey, (k) => {
    // Away from the conversation (another view, or loading): coming back is opening it again.
    if (!k) { shown = undefined; return; }
    const [thread, newest] = k.split(" ") as [string, string];
    const follow = followNewest(shown, { thread, newest: newest || undefined }, { atBottom, sent });
    shown = { thread, newest: newest || undefined };
    sent = false;
    if (follow) { atBottom = true; queueMicrotask(toBottom); } else queueMicrotask(keepAnchor);
  }));
  // A reader scrolled up keeps the message at the top of their view where it was when new messages push the oldest
  // out of a full window. The browser's own scroll anchoring lets go when its anchor is the row that becomes the
  // window's first: that row turns into a head and its spacing changes.
  let anchor: { id: string; y: number } | undefined;
  const offset = (el: Element) => el.getBoundingClientRect().top - conversation!.getBoundingClientRect().top;
  const keepAnchor = () => {
    const el = anchor && conversation?.querySelector(`.msg[data-id="${anchor.id}"]`);
    if (el) conversation!.scrollTop += offset(el) - anchor!.y;
  };
  // A conversation that gets shorter (the phone's keyboard opens) keeps showing its newest message if it was.
  const followResize = new ResizeObserver(() => { if (atBottom) toBottom(); });
  onCleanup(() => followResize.disconnect());
  const conversationRef = (el: HTMLDivElement) => { if (conversation) followResize.unobserve(conversation); conversation = el; followResize.observe(el); };
  const onConversationScroll = () => {
    if (!conversation) return;
    atBottom = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 48;
    anchor = undefined;
    for (const el of conversation.querySelectorAll<HTMLElement>(".msg[data-id]")) {
      const y = offset(el);
      if (y >= 0) { anchor = { id: el.dataset["id"]!, y }; break; }
    }
  };
  const send = async (e: Event) => {
    e.preventDefault();
    const [text, setText] = message();
    if (sending() || att.uploading() || (!text().trim() && !att.files().length)) return;
    setSending(true);
    setErr("");
    try {
      await api("projects.lead", { slug: slug() }, { body: text(), ...(att.files().length ? { files: att.ids() } : {}) });
      setText("");
      att.clear();
      sent = true;
      soft(refetchList()); // the inbox's preview and order
      await refetchLead();
      atBottom = true;
      queueMicrotask(toBottom);
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setSending(false);
    }
  };

  // ---- Plan tab: the tasks, when the project keeps a plan.
  const [starting, setStarting] = createSignal(false);
  const startBlocked = () => currentProject()?.start?.allowed === false || currentProject()?.paused || typeof currentProject()?.next === "string";
  const nextTaskHint = () => {
    const p = currentProject();
    if (p?.start?.allowed === false) return p.start.reason;
    if (p?.paused) return "This project is paused.";
    if (p?.next === "blocked") return "No further task can start yet.";
    if (p?.next === "exhausted") return "No remaining tasks to start.";
    return p?.next ? `Next: ${p.next.title} · ${p.channel_path ?? "project channel"}` : `Tasks start in ${p?.channel_path ?? "(no channel selected)"}`;
  };
  let startButton: HTMLButtonElement | undefined;
  let projectHeading: HTMLHeadingElement | undefined;
  let editPlanButton: HTMLButtonElement | undefined;
  let userOpenedPlan = false;
  const claimPlanFocus = () => { const focus = userOpenedPlan; userOpenedPlan = false; return focus; };
  // Edit plan pushes one history entry; pinning a missing ?tab= first is a replace and adds none.
  const openPlanEditor = async () => {
    setNotice("");
    userOpenedPlan = true;
    if (!askedTab()) {
      go({ tab: "plan" }, true);
      await new Promise((r) => setTimeout(r, 0));
    }
    go({ tab: "plan", edit: "plan" });
  };
  const closePlan = () => {
    go({ tab: "plan" }, true);
    requestAnimationFrame(() => { editPlanButton?.focus({ preventScroll: true }); editPlanButton?.scrollIntoView({ block: "nearest" }); });
  };
  createEffect(on(slug, (selected, previous) => {
    if (!selected && previous) {
      const frame = requestAnimationFrame(() => pageHeading?.focus());
      onCleanup(() => cancelAnimationFrame(frame));
    }
  }));
  let focusedProject = "";
  createEffect(() => {
    if (!slug()) { focusedProject = ""; return; }
    if (!currentProject() || focusedProject === slug()) return;
    focusedProject = slug();
    const frame = requestAnimationFrame(() => { if (!document.activeElement?.closest(".project-switcher, #new-project, .plan-editor")) projectHeading?.focus({ preventScroll: true }); });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const start = async () => {
    if (starting() || startBlocked()) return;
    setErr("");
    setNotice("");
    setStartedThread("");
    setStarting(true);
    try {
      const r = await api("projects.start", { slug: slug() });
      if (r.thread) { setStartedThread(r.thread); setNotice("Task started."); }
      else setNotice(r.reason === "blocked" ? "The next task is waiting for earlier work to finish." : "There are no remaining tasks to start.");
      soft(refetch());
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setStarting(false);
      requestAnimationFrame(() => startButton?.focus());
    }
  };
  // ---- Edit project: a form over the project's fields, opened from its header or at a missing piece.
  const mayEditProject = () => !!currentProject()?.can?.edit;
  const editingProject = () => editProjectParam() && !!currentProject();
  const openProjectEditor = (field?: string) => { setNotice(""); go({ edit: "project", ...(field ? { field } : {}) }); };
  const closeProjectEditor = () => go({}, true);
  /** A missing piece as an action: a button to whoever may edit the project, else who can, by role. */
  const Fix = (props: { field: string; label: string }) => (
    <Show when={mayEditProject()} fallback={<span class="muted small"> Members with edit access to this project can fix this; ask an administrator.</span>}>
      <button type="button" class="btn ghost small project-fix" disabled={editingProject()} onClick={() => openProjectEditor(props.field)}>{props.label}</button>
    </Show>
  );
  // ---- The inbox: one conversation per project,
  // the one with the newest message first, then the lead's conversation as a chat beside it.
  const inbox = createMemo(() => [...(list() ?? [])].sort((a: any, b: any) => (Date.parse(b.last_message?.at ?? "") || 0) - (Date.parse(a.last_message?.at ?? "") || 0) || a.title.localeCompare(b.title)));
  const preview = (p: any): string => {
    if (p.lead_problem) return `Lead can't wake: ${p.lead_problem.text}`;
    const m = p.last_message;
    if (m?.kind === "post" && m.text) return `${m.author === me()?.member.handle ? "You" : `@${m.author}`}: ${m.text.replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim()}`;
    if (m?.kind === "digest") return "Work moved: the feed has an update";
    if (m?.kind === "root") return p.lead ? `Started with @${p.lead}` : "Started";
    return goalSummary(p.goal) || (p.lead ? `Led by @${p.lead}` : "No lead");
  };
  const initials = (s: string) => s.split(/[\s-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";
  const [showThreads, setShowThreads] = createSignal(false);
  // The lead's timer (projects.wake), opened from the project's options for whoever may set it (`can.wake`).
  const [wakeOpen, setWakeOpen] = createSignal(false);
  createEffect(on(slug, () => setWakeOpen(false), { defer: true }));
  // Ownership and lifecycle (ADR 0009): Transfer owner and Conclude open a panel; Reopen and Make kind ask first.
  const [panel, setPanel] = createSignal<"transfer" | "conclude" | "kind-apply" | null>(null);
  createEffect(on(slug, () => setPanel(null), { defer: true }));
  const lifecycleDone = (m: string) => { setPanel(null); setNotice(m); soft(refetch()); soft(refetchList()); };
  const [changing, setChanging] = createSignal(false);
  const lifecycle = async (ask: string, call: () => Promise<unknown>, done: string) => {
    if (changing() || !confirm(ask)) return;
    setChanging(true);
    setErr(""); setNotice("");
    try {
      await call();
      lifecycleDone(done);
    } catch (e) {
      setErr(projectProblem(e));
    } finally {
      setChanging(false);
    }
  };
  const reopen = () => lifecycle("Reopen this project? Its lead wakes again and it takes new threads.", () => api("projects.reopen", { slug: slug() }, {}), "Project reopened.");
  const setKind = (on: boolean) => lifecycle(on
    ? "Make this project a kind? Everyone who may post where its instances' lead talks can then start a project of their own from it, with this lead."
    : "Stop this project being a kind? Nobody can start new projects from it.", () => api("projects.edit", { slug: slug() }, { kind: on }), on ? "This project is a kind now." : "This project is no longer a kind.");
  // On a phone the facts and the goal wait behind About (in the header's menu): the conversation is the page.
  const [showAbout, setShowAbout] = createSignal(false);
  createEffect(on(slug, () => setShowAbout(false), { defer: true }));
  // Enter sends, Shift+Enter starts a new line, as in a chat (Ctrl/Cmd+Enter too).
  const sendKey = (e: KeyboardEvent) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(e); } };
  const chatOpen = () => creating() || !!slug();
  return (
    <div class="page project-inbox-page" classList={{ "project-selected": !!slug(), "project-focused": !!currentProject() && !creating() && !editingPlan() }}>
      <LoadError errors={errors()} retry={retryFailed} />
      <Backstop retry={retryAll}>
      <Show when={managing() && !editingPlan()}><LeadTemplatesPanel onClose={() => setManaging(false)} /></Show>
      <div class="inbox" classList={{ "chat-open": chatOpen(), "plan-editing": editingPlan() }}>
        <aside class="inbox-list" aria-labelledby="projects-heading">
          <header class="inbox-list-head">
            <h1 id="projects-heading" ref={pageHeading} tabIndex={-1}>Projects</h1>
            <div class="actions">
              <Show when={admin()}><button class="btn ghost small" aria-expanded={managing()} aria-controls="lead-templates" onClick={() => setManaging(!managing())}>Templates</button></Show>
              <button ref={newProjectButton} class="btn primary small" disabled={formSaving()} aria-expanded={creating()} aria-controls="new-project" onClick={() => openCreate()}><Icon name="plus" />New</button>
            </div>
          </header>
          <Show when={list()} fallback={<p class="muted small inbox-empty" role="status">{listRes.error ? problemText(listRes.error) : "Loading projects…"}</p>}>
            <Show when={inbox().length} fallback={<Empty text="No conversations yet" detail="Start a project: write what it is for, pick its channel and the agent that leads it." />}>
              <nav class="inbox-rows" aria-label="Projects">
                <For each={inbox()}>{(p: any) => (
                  <button class="inbox-row" disabled={formSaving() || starting()} aria-current={slug() === p.slug && !creating() ? "page" : undefined} onClick={() => { if (creating()) closeCreate(); if (!creating()) selectProject(p.slug); }}>
                    <span class="avatar inbox-avatar" style={avatarStyle(p.lead ?? p.slug)} aria-hidden="true">{initials(p.title)}</span>
                    <span class="inbox-row-main">
                      <span class="inbox-row-top"><span class="strong inbox-row-title">{p.title}</span><Show when={p.last_message?.at}><span class="muted small nowrap">{ago(p.last_message.at)}</span></Show></span>
                      <span class="inbox-row-preview" classList={{ "lead-blocked": !!p.lead_problem }}>{preview(p)}</span>
                    </span>
                    <Show when={p.lead_problem}><span class="inbox-alert" title={p.lead_problem.text}><span class="sr-only">The lead can't wake</span>!</span></Show>
                  </button>
                )}</For>
              </nav>
            </Show>
          </Show>
        </aside>
        <section class="inbox-chat" aria-label={creating() ? "New project" : currentProject()?.title ?? "Conversation"}>
          <Show when={creating() && galleryTemplate()}><LeadTemplateForm id="gallery-template" onDirty={setGalleryDirty} onCancel={() => setGalleryTemplate(false)} onDone={(name) => void templateAdded(name)} /></Show>
          <Show when={creating()}>
            <form id="new-project" class="chat-new project-create" aria-busy={formSaving()} onSubmit={create} onKeyDown={(e) => { if (e.key === "Escape" && !formSaving()) { e.preventDefault(); closeCreate(); } }}>
              <header class="chat-head"><button type="button" class="btn ghost small chat-back" onClick={closeCreate} aria-label="Back to projects"><Icon name="chevron" /></button><h2 class="section-heading">New project</h2></header>
              <Show when={templates()} fallback={<p class="muted" role="status">{templatesRes.error ? problemText(templatesRes.error) : "Loading…"}</p>}>
                <Show when={!cannotCreate()} fallback={<><p class="muted" role="status">{cannotCreate()}</p><div class="actions">
                  <button type="button" class="btn ghost" onClick={closeCreate}>Close</button></div></>}>
                  <Show when={kinds().length || f().fromKind}>
                    <label class="chat-new-from">Start from<select id="new-project-kind" disabled={formSaving()} value={f().fromKind} onChange={(e) => setForm({ fromKind: e.currentTarget.value })}>
                      <option value="">A new project: choose its lead</option>
                      <For each={kinds()}>{(k: any) => <option value={k.slug} selected={f().fromKind === k.slug}>{k.title}{k.own_agents ? " · your own agent" : k.instance_lead ? ` · @${k.instance_lead}` : ""}</option>}</For>
                    </select></label>
                    <Show when={f().fromKind}><p class="muted small" id="new-project-kind-help">{fromKind() ? `${fromKind().own_agents ? `Your own agent leads it, on your machine, as ${fromKind().title} says.` : `${fromKind().title} gives it its lead${fromKind().instance_lead ? ` @${fromKind().instance_lead}` : ""}, where it talks and how it runs.`} Paste the request below: you own what starts.` : "This kind no longer starts projects. Choose another."}</p></Show>
                  </Show>
                  <Show when={!f().fromKind}>
                  <div class="chat-new-to">
                    <Show when={gate().leads} fallback={<div class="muted small" role="status"><p>No lead: there is no channel where you may create a lead, so this project starts as a goal. {templates()?.can_manage ? "Set the installation's leads channel to give projects a lead." : "An administrator can give you a lead channel; you can add a lead later."}</p>
                      <Show when={templates()?.can_manage && !templates()!.leads}><button type="button" class="btn ghost small" onClick={() => setManaging(true)}>Set the leads channel</button></Show></div>}>
                      <LeadPickers id="new-project" options={options()} error={optionsRes.error} disabled={formSaving()} channel={f().leadChannel} lead={f().lead} allowNoLead channelNeeded={gate().channelNeeded}
                        onChannel={(c) => setForm({ leadChannel: c })} onLead={(l) => setForm({ lead: l })} />
                    </Show>
                  </div>
                  </Show>
                  <details class="chat-new-more">
                    <summary class="muted small">{f().fromKind ? "More options: name" : "More options: name, template, owner, parent"}</summary>
                    <label>Name<input readOnly={formSaving()} value={f().name} placeholder="From the first line of your prompt" onInput={(e) => { const v = e.currentTarget.value; setForm(f().keyEdited ? { name: v } : { name: v, key: v ? projectSlug(v) : "" }); }} /></label>
                    <label>Short name<input ref={shortNameInput} readOnly={formSaving()} pattern="[a-z0-9](?:[a-z0-9]|-)*" aria-describedby="project-key-help" value={f().key} placeholder="From the name" onInput={(e) => setForm({ key: e.currentTarget.value, keyEdited: true })} /></label>
                    <p id="project-key-help" class="muted small">Used in links and the CLI. Lowercase letters, numbers and hyphens.</p>
                    <Show when={noAccessHere()}><p class="error" role="alert">You can’t create a project named “{f().key}”: you don’t have edit access to projects under that name. Choose another short name, or ask an administrator for access.</p></Show>
                    <Show when={!f().fromKind}>
                    <label>Lead template<select disabled={formSaving()} value={chosenTemplate(f())} onChange={(e) => setForm({ template: e.currentTarget.value })}>
                      <For each={templates()?.templates ?? []}>{(t: any) => <option value={t.name} selected={chosenTemplate(f()) === t.name}>{t.title}{t.builtin ? " (built in)" : ""} · {t.description}</option>}</For>
                    </select></label>
                    <Show when={templates()?.can_manage}><button type="button" class="btn ghost small" disabled={galleryTemplate()} aria-controls="gallery-template" onClick={() => setGalleryTemplate(true)}>New template</button></Show>
                    <label>Owner<select id="new-project-owner" disabled={formSaving() || !options()} value={f().owner || options()?.owner || ""} onChange={(e) => setForm({ owner: e.currentTarget.value })}>
                      <Show when={!options()}><option value="">{optionsRes.error ? "Couldn’t load owners" : "Loading owners…"}</option></Show>
                      <For each={options()?.owners ?? []}>{(o) => <option value={o.handle} selected={(f().owner || options()?.owner) === o.handle}>{o.kind === "agent" ? "Agent" : "Person"} · @{o.handle}{o.name && o.name !== o.handle ? ` (${o.name})` : ""}</option>}</For>
                    </select></label>
                    <label>Part of<select id="new-project-parent" disabled={formSaving()} value={f().parent} onChange={(e) => setForm({ parent: e.currentTarget.value })}>
                      <option value="">No parent project</option>
                      <For each={projectChoices()}>{(p) => <option value={p.slug} selected={f().parent === p.slug}>{p.title} · {p.slug}</option>}</For>
                    </select></label>
                    </Show>
                  </details>
                  <Show when={form()?.error}><div class="error" role="alert">{form()!.error}</div></Show>
                  <div class="chat-composer">
                    <label class="dock-reply"><span class="sr-only">What is this project for?</span><textarea required readOnly={formSaving()} rows={4} ref={(el) => { if (focusForm) { focusForm = false; queueMicrotask(() => el.focus()); } }}
                      placeholder={f().fromKind ? `Paste the request for ${fromKind()?.own_agents ? "your agent" : fromKind()?.instance_lead ? `@${fromKind().instance_lead}` : "its lead"}…` : f().lead ? `Tell @${f().lead} what this project is for, and when it is done…` : "What is this project for, and when is it done?"} value={f().goal} onInput={(e) => setForm({ goal: e.currentTarget.value })}
                      onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void create(e); } }} /></label>
                    <button class="btn primary" disabled={formSaving() || noAccessHere() || accessUnknown() || !f().goal.trim()} aria-keyshortcuts="Control+Enter" title="Start (Ctrl+Enter)"><Icon name="send" />{formSaving() ? "Starting…" : "Start"}</button>
                  </div>
                  <p class="muted small">You own it. The first line of your prompt names it. From the CLI: <Show when={f().fromKind} fallback={<code>mue project-new --goal @prompt.md --lead-channel &lt;channel&gt; --lead &lt;agent&gt;</code>}><code>mue project-new --kind {f().fromKind} --goal @request.md</code></Show></p>
                </Show>
              </Show>
            </form>
          </Show>
          <Show when={!creating() && !slug()}><div class="chat-placeholder muted"><Icon name="send" /><p>Choose a conversation, or start a new project.</p></div></Show>
          <Show when={!creating() && slug() && !currentProject()}><p class="muted chat-placeholder" role="status">{projectRes.error ? problemText(projectRes.error) : "Loading project…"}</p></Show>
          <Show when={!creating() && currentProject()}>{(p) => (
            <div class="chat" classList={{ "threads-open": showThreads() && tab() === "lead", "about-open": showAbout() }}>
              <Show when={!editingPlan()}><header class="chat-head project-head">
                <button type="button" class="btn ghost small chat-back" onClick={() => navigate(projectHref({}, {}))} aria-label="Back to projects"><Icon name="chevron" /></button>
                <span class="avatar inbox-avatar" style={avatarStyle(p().lead ?? p().slug)} aria-hidden="true">{initials(p().title)}</span>
                <div class="chat-title">
                  <h2 ref={projectHeading} class="section-heading project-heading" tabIndex={-1}>{p().title}</h2>
                  <div class="muted small project-facts">
                    <Show when={p().concluded_at}><span class="chip st-settled">Concluded</span></Show>
                    <Show when={p().kind}><span class="chip st-claimed">Kind</span></Show>
                    <Show when={p().lead} fallback={<span>No lead <Fix field="lead" label="Choose a lead" /></span>}><span>@{p().lead}</span></Show>
                    <Show when={p().owner}><span>Owner @{p().owner}</span></Show>
                    <Show when={p().kind_of}><span>From <A href={projectHref({}, { p: p().kind_of })}>{p().kind_of}</A></span></Show>
                    <Show when={p().lead_channel}>{(c) => <span>{c().missing ? <>{`#${c().path} is missing${c().at ? `; the conversation is in #${c().at}` : ""}`} <Fix field="lead_channel" label="Choose a lead channel" /></> : `#${c().path}`}</span>}</Show>
                    <Show when={p().lead_template}>{(t) => <span>{t().missing ? <>Template {t().name} is missing <Fix field="lead_template" label="Choose a template" /></> : t().title}</span>}</Show>
                    <Show when={p().lead_wake}>{(w) => <span title={w().note ?? undefined}><Icon name="clock" /> wakes {new Date(w().at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}</span>}</Show>
                    <Show when={p().lead_runtime?.open}>{(o) => <a href={o().url} target="_blank" rel="noopener noreferrer">{o().label}</a>}</Show>
                    <Show when={p().parents?.length}><span>Part of <For each={p().parents}>{(s: string, i) => <>{i() ? ", " : ""}<A href={projectHref({}, { p: s })}>{s}</A></>}</For></span></Show>
                    <Show when={p().children?.length}><span class="project-children">Below: <For each={p().children}>{(c: { slug: string; title: string }, i) => <>{i() ? ", " : ""}<A href={projectHref({}, { p: c.slug })} title={c.title}>{c.slug}</A></>}</For></span></Show>
                  </div>
                </div>
                <div class="actions">
                  <ActionMenu label="Project options">
                    <Show when={tab() === "lead"}><button type="button" class="link" aria-controls="project-board" onClick={() => setShowThreads(!showThreads())}>{showThreads() ? "Hide threads" : "Show threads"} · {p().threads.length}</button></Show>
                    <Show when={hasPlan()}><button type="button" class="link" aria-pressed={tab() === "plan"} onClick={() => selectTab(tab() === "plan" ? "lead" : "plan")}>{tab() === "plan" ? "Conversation" : `Plan · ${p().tasks.filter((t: any) => t.status === "done").length}/${p().tasks.length}`}</button></Show>
                    <button type="button" class="link project-about-toggle" aria-expanded={showAbout()} onClick={() => setShowAbout(!showAbout())}>About</button>
                    <Show when={p().can?.edit}><button type="button" class="link project-edit-trigger" disabled={editingProject()} aria-controls="project-edit" onClick={() => openProjectEditor()}>Edit</button></Show>
                    <Show when={p().can?.wake && !p().concluded_at}><button type="button" class="link project-wake-trigger" aria-expanded={wakeOpen()} aria-controls="project-wake" onClick={() => setWakeOpen(!wakeOpen())}>{p().lead_wake ? "Wake timer · set" : "Wake timer"}</button></Show>
                    <Show when={p().can?.transfer}><button type="button" class="link project-transfer-trigger" aria-expanded={panel() === "transfer"} aria-controls="project-transfer" onClick={() => setPanel(panel() === "transfer" ? null : "transfer")}>Transfer owner</button></Show>
                    <Show when={p().can?.instance}><button type="button" class="link project-instance-trigger" aria-controls="new-project" onClick={() => openCreate(p().slug)}>Start one from this kind</button></Show>
                    <Show when={p().can?.kind_apply}><button type="button" class="link project-kind-apply-trigger" aria-expanded={panel() === "kind-apply"} aria-controls="project-kind-apply" onClick={() => setPanel(panel() === "kind-apply" ? null : "kind-apply")}>Update instances</button></Show>
                    <Show when={p().can?.kind}><button type="button" class="link project-kind-trigger" disabled={changing()} onClick={() => void setKind(!p().kind)}>{p().kind ? "Stop being a kind" : "Make kind"}</button></Show>
                    <Show when={p().can?.conclude}><button type="button" class="link project-conclude-trigger" aria-expanded={panel() === "conclude"} aria-controls="project-conclude" onClick={() => setPanel(panel() === "conclude" ? null : "conclude")}>Conclude</button></Show>
                    <Show when={p().can?.reopen}><button type="button" class="link project-reopen-trigger" disabled={changing()} onClick={() => void reopen()}>Reopen</button></Show>
                    <Show when={p().lead_thread}><A class="link project-thread-link" href={`/t/${p().lead_thread}`} title="Open the lead thread">Thread</A></Show>
                  </ActionMenu>
                </div>
              </header></Show>
              <Show when={!p().concluded_at && p().lead_problem}>{(lp) => (
                <div class="error lead-problem" role="alert"><span class="strong">The lead can't wake.</span> {lp().text}<Show when={lp().code === "no_lead_thread"}> <Fix field="lead_channel" label="Choose a lead channel" /></Show><Show when={p().own_agent_of && p().own_agent_of === me()?.member.handle}> <A href="/agent">Set up your agent</A></Show></div>
              )}</Show>
              <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
              <Show when={notice()}><div class="ok" role="status">{notice()} <Show when={startedThread()}><A href={`/t/${startedThread()}`}>Open task conversation</A></Show></div></Show>
              <Show when={wakeOpen() && p().can?.wake && !editingPlan()}>
                <WakePanel slug={p().slug} lead={p().lead} wake={p().lead_wake} onClose={() => setWakeOpen(false)} onDone={(m) => { setWakeOpen(false); setNotice(m); soft(refetch()); }} />
              </Show>
              <Show when={panel() === "transfer" && p().can?.transfer && !editingPlan()}>
                <TransferPanel slug={p().slug} owner={p().owner} onClose={() => setPanel(null)} onDone={lifecycleDone} />
              </Show>
              <Show when={panel() === "conclude" && p().can?.conclude && !editingPlan()}>
                <ConcludePanel slug={p().slug} lead={p().lead} summary={!p().lead_thread || !leadData() || !!leadData()?.can.reply} onClose={() => setPanel(null)} onDone={lifecycleDone} />
              </Show>
              <Show when={panel() === "kind-apply" && p().can?.kind_apply && !editingPlan()}>
                <KindApplyPanel slug={p().slug} instances={p().instances} onClose={() => setPanel(null)} onApplied={() => { soft(refetch()); soft(refetchList()); }} />
              </Show>
              <Show when={p().concluded_at && !editingPlan()}>
                <p class="muted small project-concluded" role="note">Concluded {agoText(p().concluded_at)}. It is kept: its conversation and threads stay readable, and its lead no longer wakes.{p().can?.reopen ? " Its owner or an administrator can reopen it." : ""}</p>
              </Show>
              <Show when={p().kind && !editingPlan() && !editingProject()}>
                <InstancesPanel slug={p().slug} instances={p().instances} counts={p().instance_counts} settings={p().instance_settings} canStart={!!p().can?.instance} restricted={!!p().kind_restricted} onStart={() => openCreate(p().slug)} />
              </Show>
              <Show when={p().instance && !p().concluded_at && !editingPlan() && !editingProject()}>
                <FollowsPanel slug={p().slug} onDone={(m) => { setNotice(m); soft(refetch()); }} />
              </Show>
              <Show when={editingProject()}>
                <Show when={p().can?.edit} fallback={<p class="muted" role="status">You may not edit this project. Members with edit access to it can; ask an administrator.</p>}>
                  <ProjectEditForm slug={p().slug} title={p().title} field={editField()} projects={projectChoices()} owner={p().owner} kindOf={p().kind_of} instance={!!p().instance} onCancel={closeProjectEditor} onSaved={() => {
                    closeProjectEditor();
                    setNotice("Project saved.");
                    soft(refetch()); soft(refetchList());
                  }} />
                </Show>
              </Show>
              <Show when={tab() === "lead"}>
                <div class="chat-body">
                  <section class="chat-conversation" aria-label={p().lead ? `Conversation with @${p().lead}` : "Lead conversation"}>
                    <Show when={p().goal}><details class="project-goal chat-goal"><summary><span class="muted small">Goal</span><span class="goal-line">{goalSummary(p().goal)}</span></summary><div class="md" innerHTML={markdown(p().goal)} /></details></Show>
                    <Show when={p().lead_thread} fallback={<p class="muted small chat-placeholder">{p().lead ? <>This project's lead has nowhere to talk yet: it needs a lead channel. <Show when={!p().lead_channel?.missing}><Fix field="lead_channel" label="Choose a lead channel" /></Show></> : "This project has no lead to talk to."}</p>}>
                      <Show when={leadData()} fallback={<p class="muted" role="status">{leadRes.error ? ((leadRes.error as any)?.status === 404 ? "The lead thread is in a channel you cannot read." : problemText(leadRes.error)) : "Loading conversation…"}</p>}>{(d) => (
                        <>
                          <div class="conversation project-messages chat-bubbles" ref={conversationRef} onScroll={onConversationScroll} tabIndex={0} aria-label={`Messages with the lead of ${p().title}`}>
                            <Show when={d().older}><p class="muted small chat-older">Showing the latest {leadMessages().length} messages. <a href={`/t/${d().thread.id}?before=${encodeURIComponent(d().older)}`}>Older messages</a></p></Show>
                            <For each={leadRows().rows}>{(m: any, i) => (
                              <>
                                <Show when={leadNew() === m.id}><div class="new-divider">New</div></Show>
                                <Message m={m} thread={d().thread.id} head={leadHeads()[i()] ?? true} own={m.author?.handle === me()?.member.handle} speak={m.kind === "post" && !!p().lead && m.author?.handle === p().lead} note={i() === 0 && leadRows().pinned ? "Editing an earlier message" : undefined} onOpen={pinView} onSaved={() => soft(refetchLead())} />
                              </>
                            )}</For>
                          </div>
                          <Show when={p().lead && leadLine(p().lead_state, p().lead_runtime, p().lead)}>{(ls) => <p class="small lead-state" classList={{ muted: !ls().failed, "lead-state-failed": ls().failed }} role="status">{ls().text}</p>}</Show>
                          <Show when={p().lead_runtime?.budget}>{(b) => <p class="small lead-state" classList={{ muted: !b().low, "lead-budget-low": b().low }}>{b().text}</p>}</Show>
                          <Show when={d().can.reply} fallback={<p class="muted small chat-readonly">{p().own_agent_of ? `You can read this conversation. It is @${p().own_agent_of}'s own agent: only they and administrators can write to it.` : `You can read this conversation; posting in #${p().lead_channel?.path} is needed to talk to the lead.`}</p>}>
                            <form class="chat-composer project-composer" onSubmit={send} aria-label={`Message the lead of ${p().title}`}>
                              <label class="dock-reply"><span class="sr-only">Message the lead</span><textarea rows={1} readOnly={sending()} placeholder={`Message @${p().lead ?? "the lead"}`} value={message()[0]()} onInput={(e) => message()[1](e.currentTarget.value)}
                                onPaste={att.onPaste} onDrop={att.onDrop} onDragOver={att.onDragOver} onKeyDown={sendKey} /></label>
                              <AttachBar att={att} disabled={sending()} />
                              <Show when={!d().channel.sensitive}><Dictate label="Dictate message" onText={(t) => message()[1](withDictation(message()[0](), t))} /></Show>
                              <button class="btn primary icon-btn" disabled={sending() || att.uploading() > 0 || (!message()[0]().trim() && !att.files().length)} aria-label={sending() ? "Sending" : "Send"} aria-keyshortcuts="Enter" title="Send (Enter; Shift+Enter for a new line)"><Icon name="send" /></button>
                            </form>
                          </Show>
                        </>
                      )}</Show>
                    </Show>
                  </section>
                  <Show when={showThreads()}>
                    <aside id="project-board" class="project-board chat-threads" aria-labelledby="project-board-heading">
                      <header class="chat-threads-head"><h3 id="project-board-heading" class="section-heading">Threads</h3><button type="button" class="btn ghost small" onClick={() => setShowThreads(false)} aria-label="Close threads"><Icon name="close" /></button></header>
                      <Show when={p().threads_truncated}><p class="muted small">Showing the latest {p().threads.length}: open threads first, then the most recently updated.</p></Show>
                      <Show when={p().threads.length} fallback={<p class="muted small">No threads carry this project yet. The lead tags what it follows; you can tag one from its thread page, or with <code>mue tag &lt;thread&gt; {p().slug}</code>.</p>}>
                        <For each={boardColumns(p().threads)}>{(col) => (
                          <Show when={col.threads.length}>
                            <section class="board-column" aria-label={`${col.title}: ${col.threads.length}`}>
                              <h4>{col.title} <span class="pill">{col.threads.length}</span></h4>
                              <div class="list project-threads">
                                <For each={col.threads}>{(t: any) => (
                                  <A class="row board-card" href={`/t/${t.id}`}>
                                    <span class="board-card-head"><StateChip state={t.state} /><span class="muted small nowrap">{ago(t.updated_at)}</span></span>
                                    <span class="row-title">{t.title}</span>
                                    <span class="board-card-meta muted small"><span class="ask-channel"><Icon name="hash" />{t.channel_path}</span><Show when={t.claim}><span>held by @{t.claim.handle}{t.claim.status === "stale" ? " · stalled" : ""}</span></Show></span>
                                  </A>
                                )}</For>
                              </div>
                            </section>
                          </Show>
                        )}</For>
                      </Show>
                    </aside>
                  </Show>
                </div>
              </Show>
              <Show when={tab() === "plan"}>
                <div class="chat-plan">
                <Show when={!editingPlan()}><div class="project-plan-head">
                  <div class="muted small"><span class="project-selection-progress">{p().tasks.filter((t: any) => t.status === "done").length}/{p().tasks.length} tasks complete · </span><span id="project-start-context" role="status">{nextTaskHint()}</span></div>
                  <div class="actions">
                    <button ref={editPlanButton} class="btn ghost project-plan-trigger" disabled={creating() || starting() || planAccessRes.loading || !canEditPlan()} aria-controls="project-plan-editor" onClick={() => void openPlanEditor()}>Edit plan</button>
                    <button ref={startButton} class="btn primary project-start" disabled={starting()} aria-disabled={starting() || startBlocked()} aria-describedby="project-start-context" onClick={start}>{starting() ? "Starting…" : "Start next task"}</button>
                  </div>
                </div></Show>
                <Show when={!editingPlan() && p().tasks.some((t: any) => t.status === "doing" && t.thread_state === "ready")}><p class="muted small">Started means the task’s conversation exists; Ready means it’s available for work.</p></Show>
                <Show when={planAccess() && !canEditPlan()}><p class="muted small">You can view this plan. Ask a workspace administrator for edit access.</p></Show>
                <Show when={editingPlan()} fallback={
                <div class="list">
                  <For each={p().tasks}>{(t: any) => (
                    <div class="row">
                      <span class={`chip st-${t.status === "done" ? "settled" : t.status === "doing" ? "claimed" : t.status === "dropped" ? "cancelled" : "ready"}`}>{t.status === "done" ? "Completed" : t.status === "doing" ? "Started" : t.status === "dropped" ? "Removed" : "Planned"}</span>
                      <span class="row-title">{t.title}</span>
                      <Show when={t.after.length}><span class="muted small">After {t.after.map((key: string) => p().tasks.find((task: any) => task.key === key)?.title ?? key).join(", ")}</span></Show>
                      <Show when={t.thread_id}><A class="btn ghost small" aria-label={`Open task: ${t.title}`} href={`/t/${t.thread_id}`}>Open task</A></Show>
                      <Show when={t.status === "doing" && t.thread_state}><span class="muted small">Conversation: <StateChip state={t.thread_state} /></span></Show>
                    </div>
                  )}</For>
                </div>
                }><ProjectPlanEditor slug={slug()} title={p().title} statuses={Object.fromEntries(p().tasks.map((t: any) => [t.key, t.status]))} canEdit={canEditPlan()} claimFocus={claimPlanFocus} onCancel={closePlan} onSaved={(merged) => {
                  closePlan();
                  setNotice(merged ? "Plan saved with other recent updates." : "Plan saved.");
                  soft(refetch()); soft(refetchList());
                }} /></Show>
                </div>
              </Show>
            </div>
          )}</Show>
          <Show when={creating() && err()}><div class="error" role="alert">{err()}</div></Show>
        </section>
      </div>
      </Backstop>
    </div>
  );
}
