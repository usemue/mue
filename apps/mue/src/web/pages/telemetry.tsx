// Telemetry settings (ADR 0018, web parity with `mue telemetry`): projects with their keys' DSNs (anyone who may read a
// project's issues channel sees its own), and for installation admins new projects, keys and gates, drops by hour and
// releases. A new gate's environment holds its signing secret, and a new flags secret's (P2) its key: each is written
// into one node's text, never kept in reactive state, and wiped on Hide, on leaving the page and when the browser puts
// the page away.
import { A } from "@solidjs/router";
import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { agoText, api, ApiError, problemText } from "../api.ts";
import { loaded } from "../resource.ts";
import { me } from "../store.ts";
import { releaseRows, type MapTotals } from "../telemetry-maps.ts";
import { Empty } from "./common.tsx";
import { TelemetryNav } from "./errors.tsx";

const refusal = (e: unknown) => (e instanceof ApiError && e.problem["code"] ? `${e.problem["code"]}: ${problemText(e)}` : problemText(e));
/** Origins typed one per line or space-separated. */
const origins = (text: string) => text.split(/[\s,]+/).filter(Boolean);

export function TelemetryPage() {
  const admin = () => ["owner", "admin"].includes(me()?.role ?? "");
  const [projects, { refetch }] = createResource(() => api<{ projects: any[] }>("telemetry.projects"));
  const [err, setErr] = createSignal("");
  const [msg, setMsg] = createSignal("");
  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setErr(""); setMsg("");
    try {
      await fn();
      if (done) setMsg(done);
    } catch (e) {
      setErr(refusal(e));
    }
  };
  const revokeKey = (k: any) => {
    if (!confirm(`Revoke key ${k.id}? Apps using its DSN are refused from the gates' next configuration fetch (within 30 s).`)) return;
    void act(async () => { await api("telemetry.key_revoke", { key: k.id }); await refetch(); }, `Revoked ${k.id}.`);
  };
  return (
    <div class="page telemetry-page">
      <h1>Telemetry settings</h1>
      <p class="page-intro">Apps report errors to a gate with a project's DSN (a public key and the gate's host); the gate forwards them to Mue, signed. Each project's policy lives in Configuration as <code>telemetry/&lt;slug&gt;.yaml</code>.</p>
      <TelemetryNav />
      <nav class="settings-sections" aria-label="Telemetry sections">
        <a class="btn ghost small" href="#tel-projects">Projects</a>
        <Show when={admin()}><a class="btn ghost small" href="#tel-gates">Gates</a></Show>
        <a class="btn ghost small" href="#tel-drops">Drops</a>
        <a class="btn ghost small" href="#tel-releases">Releases</a>
      </nav>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={msg()}><div class="ok" role="status">{msg()}</div></Show>

      <h2 id="tel-projects" class="section-heading settings-section">Projects</h2>
      <Show when={projects.error}><p class="error">{refusal(projects.error)}</p></Show>
      <Show when={loaded(projects)}>{(r) => (
        <Show when={r().projects.length} fallback={<Empty text="No telemetry project you may read" />}>
          <For each={r().projects}>{(p) => (
            <div class="card telemetry-project">
              <div class="card-head"><strong>{p.title}</strong><span class="pill">{p.slug}</span><span class="pill">#{p.num}</span></div>
              <p class="muted small">{p.issues_channel ? <>Issues open threads in <A href={`/c/${p.issues_channel}`}>#{p.issues_channel}</A></> : "No issues channel: events are stored, nothing emits"} · {p.policy ?? "no policy file"} · gate {p.gate_url ?? "URL not set (a new key with a gate URL sets it)"}</p>
              <ul class="telemetry-keys">
                <For each={p.keys} fallback={<li class="muted small">No live key.</li>}>{(k: any) => (
                  <li>
                    <Show when={k.kind === "flags_secret"} fallback={<code class="telemetry-dsn">{k.dsn ?? "no DSN until the gate URL is known"}</code>}>
                      <code class="telemetry-dsn">{k.public_key}</code> <span class="pill">flags secret, server-side only</span>
                    </Show>
                    <span class="muted small"> {k.id}{k.allowed_origins.length ? ` · origins ${k.allowed_origins.join(" ")}` : " · any origin"}{k.environment ? ` · ${k.environment}` : ""}</span>
                    <Show when={admin()}> <button class="btn ghost small" onClick={() => revokeKey(k)}>Revoke</button></Show>
                  </li>
                )}</For>
              </ul>
              <Show when={admin()}><KeyForm slug={p.slug} onDone={(t) => { setMsg(t); void refetch(); }} onError={setErr} /></Show>
            </div>
          )}</For>
        </Show>
      )}</Show>
      <Show when={admin()}><NewProject onDone={() => void refetch()} /></Show>

      <Show when={admin()}><Gates projects={loaded(projects)?.projects ?? []} /></Show>
      <Drops projects={loaded(projects)?.projects ?? []} />
      <Releases projects={loaded(projects)?.projects ?? []} />
    </div>
  );
}

/** Which live gates will serve a new key, or a warning that none will (as `mue telemetry key-new` prints). */
const coverage = (slug: string, gates: { id: string; scope: "all" | "project" }[]) =>
  gates.length
    ? `Served by ${gates.map((g) => `${g.id} (${g.scope === "all" ? "all projects" : slug})`).join(", ")}.`
    : `Warning: no live gate serves ${slug}; every gate refuses this key until one does (register one for ${slug}).`;

function KeyForm(props: { slug: string; onDone: (text: string) => void; onError: (text: string) => void }) {
  const [open, setOpen] = createSignal(false);
  const [kind, setKind] = createSignal<"public" | "flags_secret">("public");
  const [list, setList] = createSignal("");
  const [env, setEnv] = createSignal("");
  const [gate, setGate] = createSignal("");
  // A flags secret's environment, shown once (as a gate's): in this node's text only, wiped on Hide and on leaving.
  const [shown, setShown] = createSignal<string | null>(null);
  let envEl: HTMLPreElement | undefined;
  const hide = () => {
    if (envEl) envEl.textContent = "";
    setShown(null);
  };
  window.addEventListener("pagehide", hide);
  onCleanup(() => {
    window.removeEventListener("pagehide", hide);
    hide();
  });
  const submit = async (e: Event) => {
    e.preventDefault();
    try {
      const secret = kind() === "flags_secret";
      const r = await api("telemetry.key_new", { slug: props.slug }, {
        ...(secret ? { kind: "flags_secret" } : { allowed_origins: origins(list()) }), ...(env().trim() ? { environment: env().trim() } : {}), ...(gate().trim() ? { gate_url: gate().trim() } : {}),
      });
      setOpen(false); setList(""); setEnv(""); setGate(""); setKind("public");
      if (secret) {
        if (envEl) envEl.textContent = r.env;
        setShown(r.key.id);
        props.onDone(`New flags secret ${r.key.id}. ${coverage(props.slug, r.gates)}`);
      } else props.onDone(`New key ${r.key.id}: ${r.dsn}. ${coverage(props.slug, r.gates)}`);
    } catch (x) {
      props.onError(refusal(x));
    }
  };
  return (
    <>
      <Show when={open()} fallback={<button class="btn ghost small" onClick={() => setOpen(true)}>New key</button>}>
        <form class="inline-form" aria-label={`New key for ${props.slug}`} onSubmit={submit}>
          <select value={kind()} onChange={(e) => setKind(e.currentTarget.value as "public" | "flags_secret")} aria-label="Kind of key">
            <option value="public">Public key (DSN, in bundles)</option>
            <option value="flags_secret">Flags secret (servers only)</option>
          </select>
          <Show when={kind() === "public"}><input value={list()} onInput={(e) => setList(e.currentTarget.value)} placeholder="Allowed origins (https://app.example.com, or *)" aria-label="Allowed origins" /></Show>
          <input value={env()} onInput={(e) => setEnv(e.currentTarget.value)} placeholder="Fixed environment (optional)" aria-label="Environment" />
          <input value={gate()} onInput={(e) => setGate(e.currentTarget.value)} placeholder="Gate URL (optional; becomes the project's)" aria-label="Gate URL" />
          <button class="btn primary small" type="submit">Create key</button>
          <button class="btn ghost small" type="button" onClick={() => setOpen(false)}>Cancel</button>
        </form>
      </Show>
      <section class="secret-reveal" hidden={!shown()} aria-label="The new flags secret's environment">
        <p class="small error">Flags secret {shown()}, shown once: it evaluates flags locally on a server. Put it in the server's secrets now; never in a browser or app bundle.</p>
        <pre ref={envEl} class="code secret-value" />
        <div class="actions"><button class="btn ghost small" onClick={hide}>Hide</button></div>
      </section>
    </>
  );
}

function NewProject(props: { onDone: () => void }) {
  const [slug, setSlug] = createSignal("");
  const [title, setTitle] = createSignal("");
  const [channel, setChannel] = createSignal("");
  const [host, setHost] = createSignal("");
  const [list, setList] = createSignal("");
  const [made, setMade] = createSignal<any>(null);
  const [err, setErr] = createSignal("");
  const submit = async (e: Event) => {
    e.preventDefault();
    setErr("");
    try {
      setMade(await api("telemetry.project_new", {}, {
        slug: slug().trim(), ...(title().trim() ? { title: title().trim() } : {}), ...(channel().trim() ? { channel: channel().trim() } : {}),
        ...(host().trim() ? (/^https?:\/\//i.test(host().trim()) ? { gate_url: host().trim() } : { gate_host: host().trim() }) : {}), ...(list().trim() ? { allowed_origins: origins(list()) } : {}),
      }));
      setSlug(""); setTitle(""); setChannel("");
      props.onDone();
    } catch (x) {
      setErr(refusal(x));
    }
  };
  return (
    <div class="card">
      <h3 class="ops-subhead">New project</h3>
      <form class="telemetry-form" aria-label="New telemetry project" onSubmit={submit}>
        <label class="small">Slug <input value={slug()} onInput={(e) => setSlug(e.currentTarget.value)} required pattern="[a-z0-9][a-z0-9\-]{0,39}" /></label>
        <label class="small">Title <input value={title()} onInput={(e) => setTitle(e.currentTarget.value)} /></label>
        <label class="small">Issues channel <input value={channel()} onInput={(e) => setChannel(e.currentTarget.value)} placeholder="eng/bugs" /></label>
        <label class="small">Gate URL <input value={host()} onInput={(e) => setHost(e.currentTarget.value)} placeholder="https://gate.example.com" /></label>
        <label class="small">Allowed origins <input value={list()} onInput={(e) => setList(e.currentTarget.value)} placeholder="https://app.example.com" /></label>
        <div class="actions"><button class="btn primary small" type="submit" disabled={!slug().trim()}>Create project</button></div>
      </form>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={made()}>{(r) => (
        <div class="ok" role="status">
          <p>Created {r().project.slug} (#{r().project.num}); its policy file is {r().policy}.</p>
          <p class="small">DSN: <code>{r().dsn}</code></p>
          <p class="small">{coverage(r().project.slug, r().gates)}</p>
          <p class="small">The app's .env:</p>
          <pre>{r().env}</pre>
        </div>
      )}</Show>
    </div>
  );
}

function Gates(props: { projects: any[] }) {
  const [gates, { refetch }] = createResource(() => api<{ gates: any[] }>("telemetry.gates"));
  const [err, setErr] = createSignal("");
  const [scope, setScope] = createSignal<string[]>([]);
  const [all, setAll] = createSignal(false);
  const toggle = (slug: string, on: boolean) => setScope((cur) => (on ? [...cur, slug] : cur.filter((x) => x !== slug)));
  const [shown, setShown] = createSignal<string | null>(null);
  let envEl: HTMLPreElement | undefined;
  const hide = () => {
    if (envEl) envEl.textContent = "";
    setShown(null);
  };
  window.addEventListener("pagehide", hide);
  onCleanup(() => {
    window.removeEventListener("pagehide", hide);
    hide();
  });
  const create = async () => {
    setErr("");
    try {
      const r = await api<{ id: string; env: string }>("telemetry.gate_new", {}, all() ? { all_projects: true } : { projects: scope() });
      if (envEl) envEl.textContent = r.env;
      setShown(r.id);
      await refetch();
    } catch (x) {
      setErr(refusal(x));
    }
  };
  const revoke = async (g: any) => {
    if (!confirm(`Revoke gate ${g.id}? Mue refuses its requests from now on.`)) return;
    setErr("");
    try {
      await api("telemetry.gate_revoke", { id: g.id });
      await refetch();
    } catch (x) {
      setErr(refusal(x));
    }
  };
  return (
    <>
      <h2 id="tel-gates" class="section-heading settings-section">Gates</h2>
      <p class="muted small">A gate holds a signing secret Mue verifies; its environment (Mue's URL, its ID and secret) is shown once, when it is registered. A gate writes to, and is told about, only the projects it is registered for.</p>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={gates.error}><p class="error">{refusal(gates.error)}</p></Show>
      <Show when={loaded(gates)}>{(r) => (
        <Show when={r().gates.length} fallback={<Empty text="No gate is registered." />}>
          <div class="list" aria-label="Gates"><For each={r().gates}>{(g) => (
            <div class="row"><span class="row-title"><span class="strong mono">{g.id}</span><span class="muted small session-detail">{g.projects === "all" ? "every project" : g.projects.join(", ") || "no project left"} · registered {agoText(g.created_at)} by {g.created_by}{g.revoked_at ? ` · revoked ${agoText(g.revoked_at)}` : ""} · last seen {g.last_seen_at ? agoText(g.last_seen_at) : "never"}{g.version ? ` (${g.version})` : ""}</span>
              <Show when={g.last_error}><span class="small error session-detail">last error {agoText(g.last_error_at)}: {g.last_error}</span></Show></span>
              <Show when={!g.revoked_at}><button class="btn ghost small" onClick={() => void revoke(g)}>Revoke</button></Show></div>
          )}</For></div>
        </Show>
      )}</Show>
      <fieldset class="small">
        <legend>Projects the new gate serves</legend>
        <For each={props.projects}>{(p) => <label><input type="checkbox" disabled={all()} checked={scope().includes(p.slug)} onChange={(e) => toggle(p.slug, e.currentTarget.checked)} /> {p.slug}</label>}</For>
        <label><input type="checkbox" checked={all()} onChange={(e) => setAll(e.currentTarget.checked)} /> Every project, present and future</label>
      </fieldset>
      <div class="actions"><button class="btn small" disabled={!all() && !scope().length} onClick={() => void create()}>Register a gate</button></div>
      <section class="secret-reveal" hidden={!shown()} aria-label="The new gate's environment">
        <p class="small">Gate {shown()} registered. Its environment, shown once: put it in the gate's secrets now.</p>
        <pre ref={envEl} class="code secret-value" />
        <div class="actions"><button class="btn ghost small" onClick={hide}>Hide</button></div>
      </section>
    </>
  );
}

function Drops(props: { projects: any[] }) {
  const [project, setProject] = createSignal("");
  const [hours, setHours] = createSignal("24");
  const [drops] = createResource(() => ({ project: project(), hours: hours() }), (s) => api<{ drops: any[]; stuck: any[]; stuck_more?: boolean; jobs?: any[] }>("telemetry.drops", {}, undefined, { project: s.project || undefined, hours: s.hours }));
  return (
    <>
      <h2 id="tel-drops" class="section-heading settings-section">Drops</h2>
      <p class="muted small">What a gate, an app's SDK or Mue dropped, by hour and why: rate limits, the per-issue store cap, filters, oversized or malformed input.</p>
      <div class="errors-filters">
        <label class="small">Project <select value={project()} onChange={(e) => setProject(e.currentTarget.value)}><option value="">All</option><For each={props.projects}>{(p) => <option value={p.slug}>{p.slug}</option>}</For></select></label>
        <label class="small">Last <select value={hours()} onChange={(e) => setHours(e.currentTarget.value)}><option value="1">hour</option><option value="24">24 hours</option><option value="168">7 days</option></select></label>
      </div>
      <Show when={drops.error}><p class="error">{refusal(drops.error)}</p></Show>
      <Show when={loaded(drops)}>{(r) => (
        <Show when={r().drops.length} fallback={<Empty text="Nothing dropped." />}>
          <div class="db-grid-wrap"><table class="db-grid" aria-label="Drops by hour">
            <thead><tr><th scope="col">Hour</th><th scope="col">Project</th><th scope="col">Source</th><th scope="col">Category</th><th scope="col">Reason</th><th scope="col">Count</th></tr></thead>
            <tbody><For each={r().drops}>{(d) => <tr><td>{new Date(d.hour).toLocaleString()}</td><td>{d.project}</td><td>{d.source}</td><td>{d.category}</td><td>{d.reason}</td><td>{d.count}</td></tr>}</For></tbody>
          </table></div>
        </Show>
      )}</Show>
      <Show when={loaded(drops)?.stuck.length}>
        <p class="small">Transitions with no thread yet (given up first, then retrying after transient failures){loaded(drops)!.stuck_more ? ` (first ${loaded(drops)!.stuck.length} shown)` : ""}:</p>
        <ul class="small" aria-label="Stuck transitions"><For each={loaded(drops)!.stuck}>{(x) => <li><span class="mono">{x.issue_id}</span> {x.kind} ({x.project}) {x.retrying ? `retrying (${x.retries}), next at ${x.next_attempt_at ?? "-"}` : `after ${x.attempts} attempts`}: {x.last_error ?? "-"}</li>}</For></ul>
      </Show>
      <Show when={loaded(drops)?.jobs?.length}>
        <p class="small">Leader jobs (stale first: no success for 5 minutes):</p>
        <ul class="small" aria-label="Leader jobs"><For each={loaded(drops)!.jobs}>{(j) => <li>{j.name}: {j.overdue ? "STALE, " : ""}{j.failures ? `failing ${j.failures}× (last ok ${j.last_ok_at ? new Date(j.last_ok_at).toLocaleString() : "never"}): ${j.last_error ?? "-"}` : `ok at ${new Date(j.last_ok_at).toLocaleString()}`}</li>}</For></ul>
      </Show>
    </>
  );
}

function Releases(props: { projects: any[] }) {
  const [project, setProject] = createSignal("");
  const slug = () => project() || props.projects[0]?.slug || "";
  const [releases, { refetch }] = createResource(() => slug() || null, (s) => api<{ releases: any[]; resolved: any[] }>("telemetry.releases", { slug: s }));
  // P3: source maps per release, and the last 24 h's unresolved builds.
  type Maps = { releases: MapTotals[]; more_releases: number; last_24h: { [k: string]: number } };
  const [maps, mapsCtl] = createResource(() => slug() || null, (s): Promise<Maps> => api("telemetry.sourcemaps", { slug: s }));
  const deleteMaps = async (v: string) => {
    // P3-67: events of this release stay minified once its maps are gone.
    if (!confirm(`Delete the source maps of ${v}? Its events will stay minified until they are uploaded again.`)) return;
    setErr(""); setMsg("");
    try {
      const r = await api("telemetry.sourcemaps_delete", { slug: slug() }, { release: v });
      setMsg(`Deleted ${r.deleted} of ${r.retired} source maps of ${v}.`);
      await mapsCtl.refetch();
    } catch (x) {
      setErr(refusal(x));
    }
  };
  const [version, setVersion] = createSignal("");
  const [sha, setSha] = createSignal("");
  const [err, setErr] = createSignal("");
  const [msg, setMsg] = createSignal("");
  const register = async (e: Event) => {
    e.preventDefault();
    setErr(""); setMsg("");
    try {
      // The web cannot run git: no fixes are recorded here (mue telemetry release decides them in a checkout).
      const r = await api("telemetry.release", { slug: slug() }, { version: version().trim(), ...(sha().trim() ? { sha: sha().trim() } : {}), fixes: [] });
      setMsg(`Registered ${r.release.version}.`);
      setVersion(""); setSha("");
      await refetch();
    } catch (x) {
      setErr(refusal(x));
    }
  };
  return (
    <>
      <h2 id="tel-releases" class="section-heading settings-section">Releases</h2>
      <Show when={props.projects.length} fallback={<p class="muted small">No project to show releases of.</p>}>
        <div class="errors-filters"><label class="small">Project <select value={slug()} onChange={(e) => setProject(e.currentTarget.value)}><For each={props.projects}>{(p) => <option value={p.slug}>{p.slug}</option>}</For></select></label></div>
        <Show when={releases.error}><p class="error">{refusal(releases.error)}</p></Show>
        <Show when={maps.error}><p class="error">Source maps: {refusal(maps.error)}</p></Show>
        <Show when={loaded(releases)}>{(r) => (
          <Show when={releaseRows(r().releases, loaded(maps)?.releases ?? []).length} fallback={<Empty text="No releases." />}>
            <div class="db-grid-wrap"><table class="db-grid" aria-label="Releases: registered, newest first, then others with source maps">
              <thead><tr><th scope="col">Version</th><th scope="col">Commit</th><th scope="col">Registered</th><th scope="col">Contains the fixes of</th><th scope="col">Source maps</th></tr></thead>
              <tbody><For each={releaseRows(r().releases, loaded(maps)?.releases ?? [])}>{(x) => <tr><td>{x.version}</td><td class="mono">{x.registered?.sha?.slice(0, 12) ?? ""}</td><td>{x.registered ? agoText(x.registered.registered_at) : <span class="muted small">not in this list</span>}</td><td><For each={x.registered?.fixes}>{(i: string) => <><A href={`/errors/${i}`}>{i}</A> </>}</For></td>
                <td><Show when={x.maps} fallback={<span class="muted small">{loaded(maps)?.more_releases === 0 ? "none" : "not shown"}</span>}>{(m) => <>{m().artifacts} ({Math.round(m().bytes / 1024)} KB) <button type="button" class="ghost small" onClick={() => void deleteMaps(x.version)}>Delete</button></>}</Show></td></tr>}</For></tbody>
            </table></div>
          </Show>
        )}</Show>
        <Show when={loaded(maps)?.more_releases}>{(n) => <p class="muted small">{n()} more with source maps, uploaded earlier, not shown: delete some above to see them, or <code>mue telemetry sourcemaps delete --project {slug()} --release &lt;v&gt;</code>.</p>}</Show>
        <form class="inline-form" aria-label="Register a release" onSubmit={register}>
          <input value={version()} onInput={(e) => setVersion(e.currentTarget.value)} placeholder="Version" aria-label="Version" required />
          <input value={sha()} onInput={(e) => setSha(e.currentTarget.value)} placeholder="Commit SHA" aria-label="Commit SHA" class="mono" />
          <button class="btn small" type="submit" disabled={!version().trim()}>Register</button>
        </form>
        <p class="muted small">Source maps are uploaded by the CLI, before each deploy (events that arrive before their maps stay minified), then the build is deployed without its <code>.map</code> files: <code>mue telemetry sourcemaps upload &lt;dir&gt; --project {slug()} --release &lt;v&gt;</code>.
          <Show when={loaded(maps) && Object.keys(loaded(maps)!.last_24h).length}> Last 24 h: {Object.entries(loaded(maps)!.last_24h).map(([k, n]) => `${k} ${n}`).join(", ")}.</Show></p>
        <p class="muted small">Registered here, a release records no fixes: the web cannot run git. <code>mue telemetry release {slug()} --version &lt;v&gt; --sha &lt;sha&gt;</code> in the app's checkout records which resolved issues it contains.</p>
        <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
        <Show when={msg()}><div class="ok" role="status">{msg()}</div></Show>
      </Show>
    </>
  );
}
