import { A, Route, Router, useLocation, useNavigate, type RouteSectionProps } from "@solidjs/router";
import { createEffect, createMemo, createSignal, ErrorBoundary, For, lazy, on, onCleanup, onMount, Show } from "solid-js";
import { render } from "solid-js/web";
import { online, reportError, startLive, track } from "./api.ts";
import { SignIn, TerminalSignIn } from "./sign-in.tsx";
import { Icon } from "./icons.tsx";
import { useDraftNavigationGuard } from "./unsaved.ts";
import { channels, conversation, failedCount, inboxCount, me, type ChannelRow } from "./store.ts";
import { ChannelPage } from "./pages/channel.tsx";
import { avatarStyle } from "./pages/common.tsx";
import { InboxPage } from "./pages/inbox.tsx";
import { ConfigPage, QueuePage, SearchPage, SettingsPage } from "./pages/misc.tsx";
import { ThreadPage } from "./pages/thread.tsx";
import { TranscriptPage } from "./pages/transcript.tsx";
import { ProjectsPage } from "./pages/content.tsx";
import { DocsPage } from "./pages/docs.tsx";
import { RolodexPage } from "./pages/rolodex.tsx";
import { PersonPage } from "./pages/rolodex-person.tsx";
import { DocsUnsaved } from "./doc-unsaved.tsx";
import { FlowPage } from "./pages/flow.tsx";
import { ExperimentPage } from "./pages/experiment.tsx";
import { DatabasePage, DatabasesPage } from "./pages/databases.tsx";
import { OpsPage } from "./pages/ops.tsx";
import { SecretsPage } from "./pages/secrets.tsx";
import { AgentPage } from "./pages/agent.tsx";
import { AgentConnectPage } from "./pages/agent-connect.tsx";
import { LinkPage } from "./pages/link.tsx";
import { OpenPreview } from "./pages/open-preview.tsx";
import { ErrorsPage, FeedbackPage, IssuePage, TracePage } from "./pages/errors.tsx";
import { TelemetryPage } from "./pages/telemetry.tsx";
import "./style.css";

// Telemetry P2's pages, each its own chunk: few people open them.
const AnalyticsPage = lazy(() => import("./pages/analytics.tsx").then((m) => ({ default: m.AnalyticsPage })));
const FlagsPage = lazy(() => import("./pages/flags.tsx").then((m) => ({ default: m.FlagsPage })));
const MetricsPage = lazy(() => import("./pages/metrics.tsx").then((m) => ({ default: m.MetricsPage })));

// The height you can see, keyboard excluded (`--vvh`): a phone's on-screen keyboard shrinks the visual viewport, not
// always the layout one (iOS), so a conversation sized to it keeps its composer above the keyboard. Pinch-zoom shrinks
// it too: that is not kept.
if (window.visualViewport) {
  const vv = window.visualViewport;
  const set = () => { if (vv.scale === 1) document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`); };
  vv.addEventListener("resize", set);
  set();
}

/** Mue's butterfly, the same mark as the favicon: one wing for people, one for agents. */
const Logo = (props: { class?: string }) => (
  <svg class={`logo ${props.class ?? ""}`} viewBox="0 0 32 32" aria-hidden="true"><path d="M16 15 C 12 6, 4 4, 3.5 10 C 3 15, 9 17, 15.5 16.5 C 9 18, 5 24, 9 27 C 12.5 29.5, 15 22, 16 17.5 Z"/><path d="M16 15 C 20 6, 28 4, 28.5 10 C 29 15, 23 17, 16.5 16.5 C 23 18, 27 24, 23 27 C 19.5 29.5, 17 22, 16 17.5 Z"/></svg>
);

function Sidebar(props: { onNavigate: () => void; onClose: () => void; mobile: boolean; open: boolean; rail: boolean; onToggleRail: () => void; ref: (el: HTMLElement) => void }) {
  const loc = useLocation();
  let channelList: HTMLDivElement | undefined;
  let navigationBody: HTMLDivElement | undefined;
  const revealCurrentChannel = () => {
    if (!channelList || (props.mobile && !props.open)) return;
    // The whole navigation scrolls as one (links, channels, settings), on every screen size.
    const scroller = navigationBody;
    if (!scroller) return;
    const current = channelList.querySelector('.active, .context-active');
    if (!current) return;
    const row = current.getBoundingClientRect();
    const list = scroller.getBoundingClientRect();
    if (row.top < list.top) scroller.scrollTop += row.top - list.top;
    else if (row.bottom > list.bottom) scroller.scrollTop += row.bottom - list.bottom;
  };
  createEffect(() => {
    loc.pathname; channels(); conversation()?.channel;
    if (props.mobile && !props.open) return;
    const frame = requestAnimationFrame(revealCurrentChannel);
    onCleanup(() => cancelAnimationFrame(frame));
  });
  onMount(() => {
    const observer = new ResizeObserver(revealCurrentChannel);
    if (channelList) observer.observe(channelList);
    if (navigationBody) observer.observe(navigationBody);
    onCleanup(() => observer.disconnect());
  });
  const hidden = createMemo(() => new Set<string>(me()?.hidden_channels ?? []));
  const [showHidden, setShowHidden] = createSignal(false);
  // Depth and label follow the real parent chain: a channel whose parent folder has no channel shows its full path.
  const byId = createMemo(() => new Map((channels() ?? []).map((c) => [c.id, c] as const)));
  const depthOf = (c: ChannelRow): number => (c.parent_id && byId().get(c.parent_id) ? 1 + depthOf(byId().get(c.parent_id)!) : 0);
  const label = (c: ChannelRow) => {
    const parent = c.parent_id ? byId().get(c.parent_id) : undefined;
    return parent ? c.path.slice(parent.path.length + 1) : c.path;
  };
  // Collapsed parents, per browser: their sub-channels are left out of the sidebar.
  const [collapsed, setCollapsed] = createSignal(new Set<string>(JSON.parse(localStorage.getItem("mue:collapsed-channels") ?? "[]")));
  const toggleCollapsed = (id: string) => {
    const next = new Set(collapsed());
    if (!next.delete(id)) next.add(id);
    setCollapsed(next);
    localStorage.setItem("mue:collapsed-channels", JSON.stringify([...next]));
  };
  const parents = createMemo(() => new Set((channels() ?? []).map((c) => c.parent_id).filter((p): p is string => !!p && byId().has(p))));
  const underCollapsed = (c: ChannelRow): boolean => {
    for (let p = c.parent_id ? byId().get(c.parent_id) : undefined; p; p = p.parent_id ? byId().get(p.parent_id) : undefined) {
      if (collapsed().has(p.id) && !hidden().has(p.id)) return true;
    }
    return false;
  };
  const visibleRows = createMemo(() => (channels() ?? []).filter((c) => !hidden().has(c.id) && !underCollapsed(c)));
  const hiddenRows = createMemo(() => (channels() ?? []).filter((c) => hidden().has(c.id)));
  const waitingTotal = createMemo(() => visibleRows().reduce((sum, c) => sum + (c.counts["waiting"] ?? 0), 0));
  const row = (c: ChannelRow) => (
    <div class={`side-tree ${depthOf(c) ? "nested" : ""}`} style={{ "padding-left": `${depthOf(c) * 10}px`, "--depth-indent": `${depthOf(c) * 10}px` }}>
      <Show when={parents().has(c.id)} fallback={<span class="side-toggle-space" />}>
        <button class={`side-toggle ${collapsed().has(c.id) ? "collapsed" : ""}`} aria-expanded={!collapsed().has(c.id)} aria-label={`${collapsed().has(c.id) ? "Expand" : "Collapse"} ${label(c)}`} onClick={() => toggleCollapsed(c.id)}><Icon name="chevron" /></button>
      </Show>
      <A href={`/c/${c.path}`} end class={`side-row ${conversation()?.channel === c.path ? "context-active" : ""}`} onClick={props.onNavigate}>
        <Icon name="hash" />
        <span class="side-name">{label(c)}</span>
        <Show when={conversation()?.channel === c.path}><span class="sr-only">Current conversation channel</span></Show>
        {/* The same glyphs as the thread list, only when there is something to know: waiting on a person first, else work in progress. */}
        <Show when={(c.counts["waiting"] ?? 0) > 0} fallback={<Show when={(c.counts["claimed"] ?? 0) > 0}><span class="side-state st-claimed" role="img" aria-label="Work in progress" title="Work in progress"><Icon name="active" /></span></Show>}>
          <span class="side-state st-waiting" role="img" aria-label={`${c.counts["waiting"]} waiting on a person`} title={`${c.counts["waiting"]} waiting on a person`}><Icon name="clock" /></span>
        </Show>
        <Show when={Object.values(c.counts).reduce((sum, n) => sum + n, 0)}>{(open) => {
          const label = () => `${open()} open threads`;
          return <span class="channel-count" aria-label={label()} title={label()}>{open()}</span>;
        }}</Show>
      </A>
    </div>
  );
  return (
    <nav id="workspace-navigation" ref={props.ref} class="sidebar" aria-label="Workspace navigation" role={props.mobile && props.open ? "dialog" : undefined} aria-modal={props.mobile && props.open ? true : undefined} inert={props.mobile && !props.open}>
      <div class="brand"><Logo /><span class="side-name brand-name">{me()?.installation ?? "Mue"}</span><Show when={!online()}><span class="muted small" role="status">Offline</span></Show><button class="btn icon-btn drawer-close" onClick={props.onClose} aria-label="Close navigation"><Icon name="close" /></button><button class="rail-toggle" onClick={props.onToggleRail} aria-label={props.rail ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!props.rail} title={props.rail ? "Expand sidebar" : "Collapse sidebar"}><Icon name="chevron" /></button></div>
      <div ref={navigationBody} class="side-navigation">
      <div class="side-links">
      <A href="/" end class="side-row strong" onClick={props.onNavigate} aria-label={(inboxCount() ?? 0) > 0 ? `Needs me: ${inboxCount()} awaiting a response` : "Needs me"} title="Decisions and reviews awaiting a response"><Icon name="inbox" /><span class="side-label">Needs me</span><Show when={(inboxCount() ?? 0) > 0}><span class="badge">{inboxCount()}</span></Show></A>
      <Show when={(failedCount() ?? 0) > 0}><A href="/#attention-failed" activeClass="" class="side-row strong side-failed" onClick={props.onNavigate} aria-label={`Failed: ${failedCount()} ${failedCount() === 1 ? "thread" : "threads"} to look at`} title="Failed threads across every channel you can see"><Icon name="alert" /><span class="side-label">Failed</span><span class="badge bad">{failedCount()}</span></A></Show>
      <A href="/queue" class="side-row strong" title="Queue" onClick={props.onNavigate}><Icon name="queue" /><span class="side-label">Queue</span></A>
      <A href="/search" class="side-row strong" title="Search" onClick={props.onNavigate}><Icon name="search" /><span class="side-label">Search</span><span class="shortcut" aria-hidden="true">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</span></A>
      <A href="/projects" class="side-row strong" title="Projects" onClick={props.onNavigate}><Icon name="projects" /><span class="side-label">Projects</span></A>
      <A href="/docs" class="side-row strong" title="Docs" onClick={props.onNavigate}><Icon name="docs" /><span class="side-label">Docs</span></A>
      <A href="/rolodex" class="side-row strong" title="Rolodex" onClick={props.onNavigate}><Icon name="person" /><span class="side-label">Rolodex</span></A>
      <A href="/flow" class="side-row strong" title="Flow" onClick={props.onNavigate}><Icon name="flow" /><span class="side-label">Flow</span></A>
      <A href="/db" class="side-row strong" title="Databases" onClick={props.onNavigate}><Icon name="database" /><span class="side-label">Databases</span></A>
      <A href="/errors" class="side-row strong" title="Errors" onClick={props.onNavigate}><Icon name="alert" /><span class="side-label">Errors</span></A>
      <A href="/analytics" class="side-row strong" title="Analytics" onClick={props.onNavigate}><Icon name="chart" /><span class="side-label">Analytics</span></A>
      <A href="/flags" class="side-row strong" title="Feature flags" onClick={props.onNavigate}><Icon name="flag" /><span class="side-label">Flags</span></A>
      <A href="/metrics" class="side-row strong" title="Metrics" onClick={props.onNavigate}><Icon name="gauge" /><span class="side-label">Metrics</span></A>
      <button class="side-row strong rail-only" title="Channels" aria-label={waitingTotal() ? `Show channels: ${waitingTotal()} threads waiting on a person` : "Show channels"} onClick={props.onToggleRail}><Icon name="hash" /><span class="side-label">Channels</span><Show when={waitingTotal()}><span class="side-state st-waiting rail-state" aria-hidden="true"><Icon name="clock" /></span></Show></button>
      </div>
      <div ref={channelList} class="side-channels">
      <div class="side-head">Channels</div>
      <For each={visibleRows()}>{row}</For>
      <Show when={hiddenRows().length}>
        <button class="side-row link" aria-expanded={showHidden()} onClick={() => setShowHidden(!showHidden())}>Hidden ({hiddenRows().length})</button>
        <Show when={showHidden()}><For each={hiddenRows()}>{row}</For></Show>
      </Show>
      </div>
      <div class="side-settings">
      <A href="/settings" class="side-row" title="People" onClick={props.onNavigate}><Icon name="people" /><span class="side-label">People</span></A>
      <A href="/config" class="side-row" title="Configuration" onClick={props.onNavigate}><Icon name="settings" /><span class="side-label">Configuration</span><span class="side-label rail-short" aria-hidden="true">Config</span></A>
      <A href="/secrets" class="side-row" title="Secrets" onClick={props.onNavigate}><Icon name="lock" /><span class="side-label">Secrets</span></A>
      <A href="/ops" class="side-row" title="Operations" onClick={props.onNavigate}><Icon name="alert" /><span class="side-label">Operations</span><span class="side-label rail-short" aria-hidden="true">Ops</span></A>
      </div>
      <div class="side-foot"><span class="avatar" style={avatarStyle(me()?.member.handle ?? "")} aria-hidden="true">{me()?.member.handle.slice(0, 2).toUpperCase()}</span><div><div class="strong">@{me()?.member.handle}</div><div class="muted small">Config r{me()?.config.number}</div></div></div>
      </div>
    </nav>
  );
}

/** A route's template: what a page view names (`/t/:id`, `/c/:path`), never the ids or paths a person visited. */
function pageTemplate(path: string): string {
  const [, first = "", second] = path.split("/");
  if (first === "t" || first === "db" || first === "runs" || first === "previews") return `/${first}/:id`;
  if (first === "c" || first === "experiment") return `/${first}/:path`;
  if (first === "errors" && second) return second === "trace" ? "/errors/trace/:id" : "/errors/:id";
  if (first === "rolodex" && second) return "/rolodex/:id";
  return `/${first}`;
}

function Shell(props: RouteSectionProps) {
  useDraftNavigationGuard();
  const [open, setOpen] = createSignal(false);
  const [mobile, setMobile] = createSignal(window.matchMedia("(max-width: 767px)").matches);
  // Tablets start with the sidebar as an icon rail; the choice is remembered per browser.
  const [tablet, setTablet] = createSignal(window.matchMedia("(min-width: 768px) and (max-width: 1100px)").matches);
  const [sidebarPref, setSidebarPref] = createSignal(localStorage.getItem("mue:sidebar"));
  const rail = () => !mobile() && (sidebarPref() ? sidebarPref() === "rail" : tablet());
  const toggleRail = () => { const next = rail() ? "full" : "rail"; localStorage.setItem("mue:sidebar", next); setSidebarPref(next); };
  let sidebar: HTMLElement | undefined;
  let menuButton: HTMLButtonElement | undefined;
  let main: HTMLElement | undefined;
  const loc = useLocation();
  const nav = useNavigate();
  createEffect(on(() => loc.pathname, () => setOpen(false)));
  createEffect(on(() => loc.pathname, (path) => {
    const frame = requestAnimationFrame(() => {
      if (path === "/search") main?.querySelector<HTMLInputElement>('input[aria-label="Search your workspace"]')?.focus();
      else main?.focus();
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }, { defer: true }));
  const pages: Record<string, string> = { "/": "Needs me", "/queue": "Queue", "/search": "Search", "/projects": "Projects", "/docs": "Docs", "/rolodex": "Rolodex", "/flow": "Flow", "/config": "Configuration", "/secrets": "Secrets", "/settings": "People", "/agent": "Your agent", "/ops": "Operations", "/errors": "Errors", "/telemetry": "Telemetry settings", "/feedback": "Feedback", "/analytics": "Analytics", "/flags": "Feature flags", "/metrics": "Metrics" };
  createEffect(() => {
    const path = loc.pathname;
    const title = path.startsWith("/t/") ? conversation()?.title ?? "Conversation" : path.startsWith("/c/") ? channels()?.find((c) => `/c/${c.path}` === path)?.title ?? "Channel" : pages[path] ?? (path.startsWith("/rolodex/") ? "Rolodex" : "Workspace");
    document.title = `${title} · ${me()?.installation ?? "Mue"}`;
  });
  // Mue's own analytics (when the server names a DSN): a page view per route, by its template (no ids or channel paths),
  // and a thread opened. Tracked once telemetry is on, so the first page counts too.
  const telemetryOn = createMemo(() => !!me()?.telemetry?.dsn);
  createEffect(on([() => loc.pathname, telemetryOn], ([path, on]) => {
    if (!on) return;
    track("$pageview", { $pathname: pageTemplate(path) });
    if (path.startsWith("/t/")) track("thread_opened");
  }));
  // Small screens: top-level pages show their own large title; on a conversation the bar is the way back to its channel.
  const backChannel = () => loc.pathname.startsWith("/t/") ? conversation()?.channel ?? "" : "";
  const close = () => {
    setOpen(false);
    menuButton?.focus();
  };
  const skipNavigation = (e: MouseEvent) => {
    e.preventDefault();
    const target = main?.querySelector<HTMLElement>(".page h1") ?? main;
    if (target) { target.tabIndex = -1; target.focus(); }
  };
  const navigate = () => {
    setOpen(false);
    if (mobile()) main?.focus();
  };
  const revealFocusedControl = (e: FocusEvent) => {
    const target = e.target;
    if (!(target instanceof HTMLElement) || target.closest(".mobile-header") || !target.matches("a, button, input, textarea, select, summary")) return;
    requestAnimationFrame(() => {
      if (!mobile() || document.activeElement !== target) return;
      const rect = target.getBoundingClientRect();
      const header = main?.querySelector(".mobile-header");
      const headerBottom = header?.getBoundingClientRect().bottom ?? 0;
      const covered = header?.contains(document.elementFromPoint(rect.left + rect.width / 2, Math.max(0, Math.min(headerBottom - 1, rect.bottom - 1))));
      if (rect.top < headerBottom && covered) {
        const gap = Math.min(8, Math.max(0, innerHeight - headerBottom - rect.height));
        window.scrollBy(0, rect.top - headerBottom - gap);
      }
    });
  };
  createEffect(() => {
    if (!mobile() || !open()) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const frame = requestAnimationFrame(() => sidebar?.querySelector<HTMLButtonElement>(".drawer-close")?.focus());
    onCleanup(() => { cancelAnimationFrame(frame); document.body.style.overflow = previous; });
  });
  const key = (e: KeyboardEvent) => {
    if (mobile() && open()) {
      if (e.key === "Escape") { e.preventDefault(); close(); }
      if (e.key === "Tab") {
        const items = [...(sidebar?.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)") ?? [])];
        const first = items[0];
        const last = items[items.length - 1];
        if (!sidebar?.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first)?.focus(); }
        else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "k") {
      e.preventDefault();
      setOpen(false);
      nav("/search");
    }
  };
  onMount(() => {
    document.addEventListener("keydown", key);
    const media = window.matchMedia("(max-width: 767px)");
    const resize = () => { setMobile(media.matches); if (!media.matches) setOpen(false); };
    media.addEventListener("change", resize);
    const tabletMedia = window.matchMedia("(min-width: 768px) and (max-width: 1100px)");
    const tabletResize = () => setTablet(tabletMedia.matches);
    tabletMedia.addEventListener("change", tabletResize);
    onCleanup(() => { media.removeEventListener("change", resize); tabletMedia.removeEventListener("change", tabletResize); });
  });
  onCleanup(() => document.removeEventListener("keydown", key));
  return (
    <Show when={me.state !== "unresolved" && me.state !== "pending"} fallback={<div class="center muted">Loading…</div>}>
      <Show when={me.latest} fallback={<div class="center sign-in"><Logo /><h1>Welcome to Mue</h1><p class="muted">Your people, agents and work, together.</p><SignIn /><p><a href="/install">Install the Mue CLI</a></p><p class="muted small">New here? Ask your workspace administrator for a sign-in link.</p><details class="small"><summary>Administrator sign-in help</summary><p>On the server, run <code>mue-server admin login-url &lt;handle&gt;</code>, or use <code>mue ticket login &lt;handle&gt;</code>.</p></details></div>}>
        <div class={`app ${open() ? "drawer-open" : ""} ${rail() ? "rail" : ""}`}>
          <a class="skip-link" href="#main-content" onClick={skipNavigation}>Skip to content</a>
          <Sidebar ref={(el) => { sidebar = el; }} onNavigate={navigate} onClose={close} mobile={mobile()} open={open()} rail={rail()} onToggleRail={toggleRail} />
          <button class="scrim" tabIndex={-1} onClick={close} aria-label="Close navigation" aria-hidden="true" />
          <main id="main-content" ref={main} class="main" tabIndex={-1} inert={mobile() && open()} onFocusIn={revealFocusedControl}>
            <header class="mobile-header"><button ref={menuButton} class="menu-btn" onClick={() => setOpen(true)} aria-label={`Open ${me()?.installation ?? "Mue"} workspace navigation`} aria-expanded={open()} aria-controls="workspace-navigation"><Icon name="menu" /><Show when={!backChannel() && !loc.pathname.startsWith("/c/")}><Logo class="header-logo" /></Show></button><Show when={backChannel()}>{(channel) => <A href={`/c/${channel()}`} class="header-back" aria-label={`Back to #${channel()}`}><Icon name="chevron" /><Icon name="hash" /><span>{channel()}</span></A>}</Show><div id="mobile-page-context" class="mobile-page-context" /><div class="header-actions"><div id="mobile-page-actions" /><A href="/" class="btn ghost icon-btn mobile-attention" aria-label={(inboxCount() ?? 0) > 0 ? `Needs me: ${inboxCount()} awaiting a response` : "Needs me: no responses needed"} title="Decisions and reviews awaiting a response"><Icon name="inbox" /><Show when={(inboxCount() ?? 0) > 0}><span class="badge" aria-hidden="true">{inboxCount()}</span></Show></A><A href="/search" class="btn ghost icon-btn" aria-label="Search"><Icon name="search" /></A></div></header>
            <DocsUnsaved />
            {props.children}
          </main>
        </div>
      </Show>
    </Show>
  );
}

startLive();

render(
  () => (
    <ErrorBoundary fallback={(err) => { reportError(err); return <div class="center sign-in"><Logo /><h1>This page couldn’t load</h1><p class="muted">Please try again. If this keeps happening, check your connection or contact your workspace administrator.</p><button class="btn primary" onClick={() => location.reload()}>Reload page</button></div>; }}>
    <Router root={Shell}>
      <Route path="/" component={InboxPage} />
      <Route path="/queue" component={QueuePage} />
      <Route path="/search" component={SearchPage} />
      <Route path="/config" component={ConfigPage} />
      <Route path="/secrets" component={SecretsPage} />
      <Route path="/docs" component={DocsPage} />
      <Route path="/rolodex" component={RolodexPage} />
      <Route path="/rolodex/:id" component={PersonPage} />
      <Route path="/projects" component={ProjectsPage} />
      <Route path="/flow" component={FlowPage} />
      <Route path="/db" component={DatabasesPage} />
      <Route path="/db/:name" component={DatabasePage} />
      <Route path="/settings" component={SettingsPage} />
      <Route path="/ops" component={OpsPage} />
      <Route path="/errors" component={ErrorsPage} />
      <Route path="/errors/trace/:id" component={TracePage} />
      <Route path="/errors/:id" component={IssuePage} />
      <Route path="/telemetry" component={TelemetryPage} />
      <Route path="/feedback" component={FeedbackPage} />
      <Route path="/analytics" component={AnalyticsPage} />
      <Route path="/flags" component={FlagsPage} />
      <Route path="/metrics" component={MetricsPage} />
      <Route path="/link" component={LinkPage} />
      <Route path="/agent" component={AgentPage} />
      <Route path="/agent/connect" component={AgentConnectPage} />
      <Route path="/login/terminal" component={TerminalSignIn} />
      <Route path="/previews/:id" component={OpenPreview} />
      <Route path="/c/*path" component={ChannelPage} />
      <Route path="/t/:id" component={ThreadPage} />
      <Route path="/runs/:claim/transcript" component={TranscriptPage} />
      <Route path="/experiment/*path" component={ExperimentPage} />
    </Router>
    </ErrorBoundary>
  ),
  document.getElementById("root")!,
);
