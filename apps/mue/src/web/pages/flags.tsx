// Feature flags (plan telemetry-p2 step 8, web parity with `mue flags`): a telemetry project's flags with their rollout,
// variants, targets, guard and version; a new flag, a change (the fields changed only), each flag's history and Mue's
// own evaluation for a distinct id. Readers read; the server refuses a change from anyone who may not post in the
// project's issues channel, and the page shows its named problem. Keys, targets and payloads are text.
import { createResource, createSignal, For, Index, Show } from "solid-js";
import { agoText, api } from "../api.ts";
import { loaded } from "../resource.ts";
import { Empty } from "./common.tsx";
import { ProjectSelect, refusal, TelemetryNav, useTelemetryProject } from "./errors.tsx";

interface Condition { property: string; op: "exact" | "is_set"; value: string }
interface EnvRow { name: string; enabled: "" | "on" | "off"; rollout: string }

/** JSON with object keys sorted: the stored jsonb reorders keys, so "unchanged" compares this way. */
const canon = (v: unknown): string => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

const variantsText = (vs: { key: string; rollout: number }[]) => vs.map((v) => `${v.key}:${v.rollout}`).join(", ");
const guardText = (g: { issue_events: number; window_minutes: number } | null) => (g ? `${g.issue_events} new-issue events in ${g.window_minutes} min` : "none");

/** `a:50, b:50` → variants; "" → none (a boolean flag). */
function parseVariants(text: string): { key: string; rollout: number }[] {
  return text.split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
    const i = x.lastIndexOf(":");
    return { key: (i < 0 ? x : x.slice(0, i)).trim(), rollout: i < 0 ? NaN : Number(x.slice(i + 1)) };
  });
}

/** One value, or several separated by commas (a list matches any of them). */
const condValue = (text: string) => {
  const parts = text.split(",").map((x) => x.trim()).filter(Boolean);
  return parts.length > 1 ? parts : (parts[0] ?? "");
};

/** The form's state, from a flag (to change it) or empty (a new one). */
function formOf(f?: any) {
  return {
    key: f?.key ?? "",
    description: f?.description ?? "",
    enabled: f?.enabled ?? true,
    rollout: String(f?.rollout ?? 0),
    variants: variantsText(f?.variants ?? []),
    targets: "",
    replaceTargets: !f,
    conditions: ((f?.conditions ?? []) as any[]).map((c): Condition => ({ property: c.property, op: c.op, value: Array.isArray(c.value) ? c.value.join(", ") : c.value === undefined ? "" : String(c.value) })),
    environments: Object.entries((f?.environments ?? {}) as Record<string, { enabled?: boolean; rollout?: number }>).map(([name, o]): EnvRow => ({
      name, enabled: o.enabled === undefined ? "" : o.enabled ? "on" : "off", rollout: o.rollout === undefined ? "" : String(o.rollout),
    })),
    payload: f?.payload === null || f?.payload === undefined ? "" : JSON.stringify(f.payload, null, 2),
    guard: !!f?.guard,
    guardEvents: String(f?.guard?.issue_events ?? 10),
    guardMinutes: String(f?.guard?.window_minutes ?? 30),
    reason: "",
  };
}
type Form = ReturnType<typeof formOf>;

/** The flag's fields as the server takes them; a malformed payload is refused here, before any request. */
function bodyOf(f: Form): Record<string, unknown> {
  let payload: unknown = null;
  if (f.payload.trim()) {
    try {
      payload = JSON.parse(f.payload);
    } catch {
      throw new Error("The payload is not JSON.");
    }
  }
  const environments: Record<string, { enabled?: boolean; rollout?: number }> = {};
  for (const e of f.environments) {
    if (!e.name.trim()) continue;
    environments[e.name.trim()] = { ...(e.enabled ? { enabled: e.enabled === "on" } : {}), ...(e.rollout.trim() ? { rollout: Number(e.rollout) } : {}) };
  }
  return {
    description: f.description.trim(),
    enabled: f.enabled,
    rollout: Number(f.rollout),
    variants: parseVariants(f.variants),
    ...(f.replaceTargets ? { targets: f.targets.split(/[\s,]+/).filter(Boolean) } : {}),
    conditions: f.conditions.filter((c) => c.property.trim()).map((c) => (c.op === "is_set" ? { property: c.property.trim(), op: "is_set" } : { property: c.property.trim(), op: "exact", value: condValue(c.value) })),
    environments,
    payload,
    guard: f.guard ? { issue_events: Number(f.guardEvents), window_minutes: Number(f.guardMinutes) } : "none",
  };
}

export function FlagsPage() {
  const { projects, slug, setSlug } = useTelemetryProject();
  const [flags, { refetch }] = createResource(() => slug() || null, (s) => api<{ flags: any[] }>("flags.list", {}, undefined, { project: s }));
  const [open, setOpen] = createSignal<string | null>(null);
  const [creating, setCreating] = createSignal(false);
  const [msg, setMsg] = createSignal("");
  const flag = () => loaded(flags)?.flags.find((f) => f.key === open());
  const pick = (key: string | null) => { setOpen(key); setCreating(false); setMsg(""); };
  return (
    <div class="page flags-page">
      <div class="page-head"><div>
        <h1>Feature flags</h1>
        <p class="page-intro">Flags the apps evaluate through the gate (or locally, with a flags secret): a rollout, variants, targets, conditions and per-environment overrides. A guard proposes a rollback (a message on the issue's thread naming the command) when new issues' errors with the flag on pass a count; it never changes the flag. Those who may post in the project's issues channel change them.</p>
      </div></div>
      <TelemetryNav />
      <div class="errors-filters">
        <ProjectSelect projects={() => loaded(projects)?.projects} slug={slug()} onChange={(s) => { setSlug(s); pick(null); }} />
        <button class="btn ghost small" onClick={() => void refetch()}>Refresh</button>
        <button class="btn small" onClick={() => { setOpen(null); setCreating(true); setMsg(""); }} disabled={!slug()}>New flag</button>
      </div>
      <Show when={projects.error}><p class="error" role="alert">{refusal(projects.error)}</p></Show>
      <Show when={loaded(projects) && !slug()}><Empty text="No telemetry project you may read" /></Show>
      <Show when={msg()}><div class="ok" role="status">{msg()}</div></Show>
      <Show when={flags.error}><p class="error" role="alert">{refusal(flags.error)}</p></Show>
      <Show when={loaded(flags)}>{(r) => (
        <Show when={r().flags.length} fallback={<Empty text="No flags in this project" />}>
          <div class="db-grid-wrap"><table class="db-grid" aria-label="Feature flags">
            <thead><tr><th scope="col">Key</th><th scope="col">On</th><th scope="col">Rollout</th><th scope="col">Variants</th><th scope="col">Targets</th><th scope="col">Guard</th><th scope="col">Version</th><th scope="col">Changed</th></tr></thead>
            <tbody><For each={r().flags}>{(f) => (
              <tr classList={{ selected: open() === f.key }}>
                <td><button class="link" onClick={() => pick(open() === f.key ? null : f.key)} aria-expanded={open() === f.key}>{f.key}</button></td>
                <td>{f.enabled ? "yes" : "no"}</td><td>{f.rollout} %</td><td>{variantsText(f.variants) || "–"}</td><td>{f.targets}</td>
                <td>{guardText(f.guard)}</td><td>{f.version}</td><td>{agoText(f.updated_at)}{f.updated_by ? ` by ${f.updated_by}` : ""}</td>
              </tr>
            )}</For></tbody>
          </table></div>
        </Show>
      )}</Show>

      <Show when={creating()}>
        <FlagForm slug={slug()} onDone={(key) => { setMsg(`Created ${key}.`); setCreating(false); setOpen(key); void refetch(); }} onCancel={() => setCreating(false)} />
      </Show>
      <Show when={flag()} keyed>{(f) => (
        <>
          <p class="muted small">{f.description}</p>
          <FlagForm slug={slug()} flag={f} onDone={(key, changed) => { setMsg(changed ? `Changed ${key}.` : `${key}: nothing changed.`); void refetch(); }} onCancel={() => pick(null)} />
          <History slug={slug()} flagKey={f.key} version={f.version} />
        </>
      )}</Show>

      <Show when={slug()}><EvalBox slug={slug()} /></Show>
    </div>
  );
}

function FlagForm(props: { slug: string; flag?: any; onDone: (key: string, changed: boolean) => void; onCancel: () => void }) {
  const initial = formOf(props.flag);
  const [f, setF] = createSignal<Form>(initial);
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((cur) => ({ ...cur, [k]: v }));
  const setCond = (i: number, c: Partial<Condition>) => set("conditions", f().conditions.map((x, j) => (j === i ? { ...x, ...c } : x)));
  const setEnv = (i: number, e: Partial<EnvRow>) => set("environments", f().environments.map((x, j) => (j === i ? { ...x, ...e } : x)));
  const submit = async (e: Event) => {
    e.preventDefault();
    setErr("");
    let body: Record<string, unknown>;
    try {
      body = bodyOf(f());
    } catch (x) {
      setErr((x as Error).message);
      return;
    }
    const reason = f().reason.trim() ? { reason: f().reason.trim() } : {};
    setBusy(true);
    try {
      if (props.flag) {
        // Only what changed: the history row names those fields.
        const before = bodyOf(initial);
        const changed = Object.fromEntries(Object.entries(body).filter(([k, v]) => k === "targets" || canon(v) !== canon(before[k])));
        if (!Object.keys(changed).length) {
          props.onDone(props.flag.key, false);
          return;
        }
        const r = await api("flags.set", { slug: props.slug, key: props.flag.key }, { ...changed, ...reason });
        props.onDone(props.flag.key, r.changed);
      } else {
        const r = await api("flags.new", { slug: props.slug }, { key: f().key.trim(), ...body, ...reason });
        props.onDone(r.flag.key, true);
      }
    } catch (x) {
      setErr(refusal(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="card flag-form" aria-label={props.flag ? `Change ${props.flag.key}` : "New flag"} onSubmit={submit}>
      <h2 class="ops-subhead">{props.flag ? <>Change <span class="mono">{props.flag.key}</span> <span class="pill">v{props.flag.version}</span></> : "New flag"}</h2>
      <div class="flag-fields">
        <Show when={!props.flag}><label class="small">Key <input value={f().key} onInput={(e) => set("key", e.currentTarget.value)} required pattern="[A-Za-z0-9_.\-]{1,200}" class="mono" /></label></Show>
        <label class="small">Description <input value={f().description} onInput={(e) => set("description", e.currentTarget.value)} maxLength={500} /></label>
        <label class="check small"><input type="checkbox" checked={f().enabled} onChange={(e) => set("enabled", e.currentTarget.checked)} /> Enabled</label>
        <label class="small">Rollout % <input type="number" min="0" max="100" step="any" value={f().rollout} onInput={(e) => set("rollout", e.currentTarget.value)} required /></label>
        <label class="small">Variants <span class="muted">(key:percent, summing to 100; empty for on/off)</span><input value={f().variants} onInput={(e) => set("variants", e.currentTarget.value)} placeholder="control:50, test:50" /></label>
      </div>

      <fieldset class="small">
        <legend>Targets <span class="muted">(distinct ids that always get the flag)</span></legend>
        <Show when={props.flag}><label class="check"><input type="checkbox" checked={f().replaceTargets} onChange={(e) => set("replaceTargets", e.currentTarget.checked)} /> Replace its {props.flag.targets} targets with this list</label></Show>
        <textarea rows={2} value={f().targets} onInput={(e) => set("targets", e.currentTarget.value)} disabled={!f().replaceTargets} placeholder="One distinct id per line" aria-label="Targets" />
      </fieldset>

      <fieldset class="small">
        <legend>Conditions <span class="muted">(person properties, all must match)</span></legend>
        <Index each={f().conditions}>{(c, i) => (
          <div class="flag-row">
            <input value={c().property} onInput={(e) => setCond(i, { property: e.currentTarget.value })} placeholder="Property" aria-label={`Condition ${i + 1} property`} />
            <select value={c().op} onChange={(e) => setCond(i, { op: e.currentTarget.value as Condition["op"] })} aria-label={`Condition ${i + 1} test`}><option value="exact">is exactly</option><option value="is_set">is set</option></select>
            <Show when={c().op === "exact"}><input value={c().value} onInput={(e) => setCond(i, { value: e.currentTarget.value })} placeholder="Value (several: commas)" aria-label={`Condition ${i + 1} value`} /></Show>
            <button type="button" class="btn ghost small" onClick={() => set("conditions", f().conditions.filter((_, j) => j !== i))}>Remove</button>
          </div>
        )}</Index>
        <button type="button" class="btn ghost small" onClick={() => set("conditions", [...f().conditions, { property: "", op: "exact", value: "" }])}>Add a condition</button>
      </fieldset>

      <fieldset class="small">
        <legend>Per-environment overrides</legend>
        <Index each={f().environments}>{(x, i) => (
          <div class="flag-row">
            <input value={x().name} onInput={(e) => setEnv(i, { name: e.currentTarget.value })} placeholder="Environment" aria-label={`Override ${i + 1} environment`} />
            <select value={x().enabled} onChange={(e) => setEnv(i, { enabled: e.currentTarget.value as EnvRow["enabled"] })} aria-label={`Override ${i + 1} enabled`}><option value="">enabled as the flag</option><option value="on">enabled</option><option value="off">disabled</option></select>
            <input type="number" min="0" max="100" step="any" value={x().rollout} onInput={(e) => setEnv(i, { rollout: e.currentTarget.value })} placeholder="Rollout % (as the flag)" aria-label={`Override ${i + 1} rollout`} />
            <button type="button" class="btn ghost small" onClick={() => set("environments", f().environments.filter((_, j) => j !== i))}>Remove</button>
          </div>
        )}</Index>
        <button type="button" class="btn ghost small" onClick={() => set("environments", [...f().environments, { name: "", enabled: "", rollout: "" }])}>Add an override</button>
      </fieldset>

      <label class="small">Payload <span class="muted">(JSON, at most 4 KB; empty for none)</span><textarea rows={3} class="mono" value={f().payload} onInput={(e) => set("payload", e.currentTarget.value)} /></label>

      <fieldset class="small">
        <legend>Guard</legend>
        <label class="check"><input type="radio" name="guard" checked={!f().guard} onChange={() => set("guard", false)} /> None</label>
        <label class="check"><input type="radio" name="guard" checked={f().guard} onChange={() => set("guard", true)} /> Propose a rollback after</label>
        <input type="number" min="1" value={f().guardEvents} onInput={(e) => { set("guardEvents", e.currentTarget.value); set("guard", true); }} aria-label="Guard: new-issue error events" class="flag-narrow" />
        <span> new-issue error events with the flag on, within </span>
        <input type="number" min="1" max="1440" value={f().guardMinutes} onInput={(e) => { set("guardMinutes", e.currentTarget.value); set("guard", true); }} aria-label="Guard: window in minutes" class="flag-narrow" />
        <span> minutes (only while the rollout is between 0 and 100 %)</span>
      </fieldset>

      <label class="small">Reason <span class="muted">(optional, kept in the history)</span><input value={f().reason} onInput={(e) => set("reason", e.currentTarget.value)} maxLength={500} /></label>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <div class="actions">
        <button class="btn primary small" type="submit" disabled={busy()}>{props.flag ? "Save changes" : "Create flag"}</button>
        <button class="btn ghost small" type="button" onClick={props.onCancel}>{props.flag ? "Close" : "Cancel"}</button>
      </div>
    </form>
  );
}

function History(props: { slug: string; flagKey: string; version: number }) {
  const [h] = createResource(() => ({ slug: props.slug, key: props.flagKey, v: props.version }), (s) => api<{ changes: any[] }>("flags.history", { slug: s.slug, key: s.key }));
  return (
    <section aria-labelledby="flag-history">
      <h2 id="flag-history" class="section-heading">History of <span class="mono">{props.flagKey}</span></h2>
      <Show when={h.error}><p class="error">{refusal(h.error)}</p></Show>
      <Show when={loaded(h)}>{(r) => (
        <div class="list" aria-label="Changes, newest first"><For each={r().changes}>{(c) => (
          <div class="row">
            <span class="row-title">
              <span class="strong">v{c.version} <span class="muted small">by {c.actor}</span></span>
              <Show when={c.reason}><span class="small session-detail">{c.reason}</span></Show>
              <code class="small flag-diff">{JSON.stringify(c.diff)}</code>
            </span>
            <span class="muted small nowrap">{agoText(c.at)}</span>
          </div>
        )}</For></div>
      )}</Show>
    </section>
  );
}

function EvalBox(props: { slug: string }) {
  const [id, setId] = createSignal("");
  const [env, setEnv] = createSignal("");
  const [propsText, setPropsText] = createSignal("");
  const [res, setRes] = createSignal<any>(null);
  const [err, setErr] = createSignal("");
  const submit = async (e: Event) => {
    e.preventDefault();
    setErr(""); setRes(null);
    let person: unknown;
    if (propsText().trim()) {
      try {
        person = JSON.parse(propsText());
      } catch {
        setErr("Person properties are a JSON object.");
        return;
      }
    }
    try {
      setRes(await api("flags.eval", { slug: props.slug }, { distinct_id: id().trim(), ...(env().trim() ? { environment: env().trim() } : {}), ...(person ? { person_properties: person } : {}) }));
    } catch (x) {
      setErr(refusal(x));
    }
  };
  return (
    <section class="card" aria-labelledby="flag-eval">
      <h2 id="flag-eval" class="ops-subhead">Evaluate for a distinct id</h2>
      <p class="muted small">Mue's own evaluation, with the same module the gate runs. Nothing is tracked.</p>
      <form class="flag-fields" onSubmit={submit}>
        <label class="small">Distinct id <input value={id()} onInput={(e) => setId(e.currentTarget.value)} required maxLength={200} /></label>
        <label class="small">Environment <input value={env()} onInput={(e) => setEnv(e.currentTarget.value)} placeholder="(none)" /></label>
        <label class="small">Person properties <span class="muted">(JSON, optional)</span><input value={propsText()} onInput={(e) => setPropsText(e.currentTarget.value)} placeholder='{"plan": "pro"}' class="mono" /></label>
        <div class="actions"><button class="btn small" type="submit" disabled={!id().trim()}>Evaluate</button></div>
      </form>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={res()}>{(r) => (
        <Show when={Object.keys(r().flags).length} fallback={<p class="muted small">No flags.</p>}>
          <table class="tel-table" aria-label={`Flags for ${r().distinct_id}`}>
            <thead><tr><th scope="col">Flag</th><th scope="col">Value</th><th scope="col">Why</th><th scope="col">Version</th></tr></thead>
            <tbody><For each={Object.values(r().flags) as any[]}>{(x) => <tr><td>{x.key}</td><td>{String(x.value)}</td><td>{x.reason.replace(/_/g, " ")}</td><td class="tel-num">{x.version}</td></tr>}</For></tbody>
          </table>
        </Show>
      )}</Show>
    </section>
  );
}
