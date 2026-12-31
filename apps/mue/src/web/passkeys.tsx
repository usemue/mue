// Passkeys in the browser: sign in, and add or remove your own (Settings). HTTPS only.
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { createResource, createSignal, For, Show } from "solid-js";
import { afterSignIn } from "../domain/after-sign-in.ts";
import { ago, api, problemText } from "./api.ts";

export const passkeysAvailable = () => window.isSecureContext && "PublicKeyCredential" in window;

export function PasskeySignIn(props: { second?: boolean }) {
  const [err, setErr] = createSignal("");
  const signIn = async () => {
    setErr("");
    try {
      const { flow, options } = await api("passkeys.login.options");
      const response = await startAuthentication({ optionsJSON: options });
      await api("passkeys.login.verify", {}, { flow, response });
      location.href = afterSignIn(location);
    } catch (e) {
      setErr(problemText(e));
    }
  };
  return (
    <Show when={passkeysAvailable()} fallback={<p class="muted small">Passkeys work on Mue's HTTPS address (Tailscale); here, use a login link.</p>}>
      <button class={`btn ${props.second ? "" : "primary"}`} onClick={signIn}>Sign in with a passkey</button>
      <Show when={err()}><div class="error">{err()}</div></Show>
    </Show>
  );
}

export function PasskeySettings() {
  const [list, { refetch }] = createResource(() => api("passkeys.list"));
  const [err, setErr] = createSignal("");
  const add = async () => {
    setErr("");
    try {
      const { flow, options } = await api("passkeys.register.options");
      const response = await startRegistration({ optionsJSON: options });
      const name = prompt("Name this passkey (e.g. phone, laptop)", "") ?? "";
      await api("passkeys.register.verify", {}, { flow, response, name });
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  return (
    <>
      <h2 class="section-heading">Your passkeys</h2>
      <div class="list">
        <For each={list() ?? []}>{(p: any) => (
          <div class="row"><span class="strong">{p.name}</span><span class="muted small">{p.rp_id}</span>
            <span class="muted small">{p.last_used_at ? `used ${ago(p.last_used_at)} ago` : "never used"}</span><span class="spacer" />
            <button class="btn ghost small" aria-label={`Remove passkey ${p.name}`} onClick={async () => { if (confirm(`Remove ${p.name}?`)) { await api("passkeys.revoke", { id: p.id }); void refetch(); } }}>Remove</button>
          </div>
        )}</For>
      </div>
      <Show when={passkeysAvailable()} fallback={<p class="muted small">Open Mue at its https://…ts.net address to add a passkey.</p>}>
        <div class="actions"><button class="btn" onClick={add}>Add a passkey on this device</button></div>
      </Show>
      <Show when={err()}><div class="error">{err()}</div></Show>
    </>
  );
}
