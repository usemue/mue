// Shared resources: who I am, the channel tree, the Needs me count. Refetched on live changes.
import { createEffect, createResource, createRoot, createSignal, on } from "solid-js";
import { api, ApiError, changes, held, justActed, startTelemetry } from "./api.ts";
import { grouped } from "./grouped.ts";

export interface ChannelRow {
  id: string;
  path: string;
  title: string;
  parent_id: string | null;
  counts: Record<string, number>;
  works: boolean;
  can_post: boolean;
  has_process: boolean;
  admin: boolean;
  run_key: string | null;
  description?: string;
  dispatch?: "auto" | "manual" | "off";
  paused?: boolean;
  restricted?: boolean;
  for_me?: number;
}

export const [conversation, setConversation] = createSignal<{ channel: string; title: string } | null>(null);

export const { me, refetchMe, channels, inboxCount, failedCount, refetchFailed } = createRoot(() => {
  // Mue's own telemetry (D13) starts with the bootstrap that names its public DSN, before any page asks for anything.
  const [me, { refetch: refetchMe }] = createResource(() => api("me").then((m) => {
    if (m?.telemetry?.dsn) void startTelemetry(m.telemetry, m.member?.id);
    return m;
  }).catch((e) => (e instanceof ApiError && e.status === 401 ? null : Promise.reject(e))));
  const [version, setVersion] = createSignal(0);
  const [channels] = createResource(version, () => api<ChannelRow[]>("channels.list"));
  const [inboxCount, { refetch: refetchInbox }] = createResource(version, async () => (await api("needs-me", {}, undefined, { count: "1" })).count as number);
  // Failed threads across every channel you can see (ADR 0010): any thread change may be one failing or retried.
  const [failedCount, { refetch: refetchFailed }] = createResource(version, async () => (await api("threads.failed", {}, undefined, { limit: "1" })).total as number);
  // The sidebar follows every channel you can see, so while they are busy it refreshes every 2 s, not on each change;
  // what you did yourself shows at once.
  let due = { all: false, inbox: false, failed: false };
  const refresh = grouped(() => {
    if (held()) return;
    const d = due;
    due = { all: false, inbox: false, failed: false };
    if (d.all) return setVersion((v) => v + 1);
    if (d.inbox) void refetchInbox();
    if (d.failed) void refetchFailed();
  }, 2_000);
  createEffect(on(changes, (c) => {
    if (c.n === 0) return;
    if (c.config) void refetchMe();
    if (c.channels.length || c.config) due.all = true;
    if (c.inbox) due.inbox = true;
    if (c.threads.length) due.failed = true;
    if (due.all || due.inbox || due.failed) refresh(c.all || justActed());
  }));
  return { me, refetchMe, channels, inboxCount, failedCount, refetchFailed };
});
