// The voice platform: ElevenLabs Agents on the member's imported Twilio number (README: "Platform facts"), and
// ElevenLabs speech-to-text for walk-mode clips. The phone line needs one thing from it, ringing the member; everything
// else comes to the relay as webhooks.
import type { Transcriber } from "../transcriber.ts";

export interface Provider {
  /** Ring `to` with the agent; `vars` become the call's dynamic variables. */
  startCall(to: string, vars: Record<string, string>): Promise<{ conversationId: string | null }>;
}

export interface ElevenLabsOptions { apiKey: string; agentId: string; phoneNumberId: string; base?: string; fetcher?: typeof fetch }

export const ELEVENLABS_API = "https://api.elevenlabs.io";

export function elevenLabs(o: ElevenLabsOptions): Provider {
  const fetcher = o.fetcher ?? fetch;
  return {
    async startCall(to, vars) {
      const res = await fetcher(`${o.base ?? ELEVENLABS_API}/v1/convai/twilio/outbound-call`, {
        method: "POST",
        headers: { "xi-api-key": o.apiKey, "content-type": "application/json" },
        body: JSON.stringify({
          agent_id: o.agentId,
          agent_phone_number_id: o.phoneNumberId,
          to_number: to,
          conversation_initiation_client_data: { dynamic_variables: vars },
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; conversation_id?: string | null };
      if (!res.ok || json.success === false) throw new Error(`outbound call failed: ${res.status} ${json.message ?? ""}`.trim());
      return { conversationId: json.conversation_id ?? null };
    },
  };
}

/** The speech-to-text model. */
export const STT_MODEL = "scribe_v2";

/**
 * ElevenLabs speech-to-text: `POST /v1/speech-to-text`, multipart `model_id` + `file`, the transcript in `text`
 * (https://elevenlabs.io/docs/api-reference/speech-to-text/convert). The language is detected.
 */
export function elevenLabsTranscriber(o: { apiKey: string; base?: string; fetcher?: typeof fetch }): Transcriber {
  const fetcher = o.fetcher ?? fetch;
  return {
    async transcribe(audio, type) {
      const form = new FormData();
      form.append("model_id", STT_MODEL);
      form.append("file", new Blob([audio], { type: type || "application/octet-stream" }), "clip");
      const res = await fetcher(`${o.base ?? ELEVENLABS_API}/v1/speech-to-text`, { method: "POST", headers: { "xi-api-key": o.apiKey }, body: form });
      const json = (await res.json().catch(() => ({}))) as { text?: unknown; detail?: unknown };
      if (!res.ok || typeof json.text !== "string") throw new Error(`speech-to-text failed: ${res.status} ${JSON.stringify(json.detail ?? "")}`);
      return json.text.trim();
    },
  };
}

/**
 * A post-call webhook, reduced to what the watcher needs. An ended call says whether the member spoke in it (a
 * `user` turn with words in the transcript) and whether it reached voicemail. The docs name no voicemail field in
 * the webhook, so that is read from what is there: a `voicemail_detection` tool call in the transcript, or a
 * termination reason mentioning voicemail.
 */
export type CallEvent =
  | { type: "missed"; conversationId: string; reason: string }
  | { type: "ended"; conversationId: string; memberSpoke: boolean; voicemail: boolean }
  | { type: "other" };

type Turn = { role?: unknown; message?: unknown; tool_calls?: unknown };

export function callEvent(payload: unknown): CallEvent {
  const p = payload as { type?: string; data?: { conversation_id?: string; failure_reason?: string; transcript?: unknown; metadata?: { termination_reason?: unknown } } };
  const id = p.data?.conversation_id;
  if (!id) return { type: "other" };
  if (p.type === "call_initiation_failure") return { type: "missed", conversationId: id, reason: p.data?.failure_reason ?? "unknown" };
  if (p.type === "post_call_transcription") {
    const turns = (Array.isArray(p.data?.transcript) ? p.data.transcript : []) as Turn[];
    const memberSpoke = turns.some((t) => t?.role === "user" && typeof t.message === "string" && /\w/.test(t.message));
    const voicemailTool = turns.some((t) => Array.isArray(t?.tool_calls) && (t.tool_calls as { tool_name?: unknown; name?: unknown }[])
      .some((c) => c?.tool_name === "voicemail_detection" || c?.name === "voicemail_detection"));
    const reason = p.data?.metadata?.termination_reason;
    return { type: "ended", conversationId: id, memberSpoke, voicemail: voicemailTool || (typeof reason === "string" && /voicemail/i.test(reason)) };
  }
  return { type: "other" };
}
