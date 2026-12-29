// Voice in a conversation, with the browser's own speech features: dictation into a composer and reading a message
// aloud. One implementation for the thread page and the project (lead) conversation.
import { createSignal, onCleanup, Show } from "solid-js";
import { Icon } from "./icons.tsx";
import { speakable } from "./speech.ts";

/** Browser dictation, where the browser offers it. One tap starts; it stops by itself after a phrase, or on a second tap. */
export function Dictate(props: { onText: (t: string) => void; label?: string }) {
  const SR = (globalThis as unknown as { SpeechRecognition?: new () => any; webkitSpeechRecognition?: new () => any }).SpeechRecognition
    ?? (globalThis as unknown as { webkitSpeechRecognition?: new () => any }).webkitSpeechRecognition;
  const [on, setOn] = createSignal(false);
  if (!SR) return null;
  let rec: any = null;
  // Never keep listening after leaving the conversation; late results are dropped.
  onCleanup(() => {
    if (rec) {
      rec.onresult = null;
      rec.abort();
    }
  });
  const toggle = () => {
    if (on()) return rec?.stop();
    rec = new SR();
    rec.lang = navigator.language || "en-CA";
    rec.interimResults = false;
    rec.onresult = (e: any) => props.onText(Array.from(e.results as ArrayLike<any>).map((r) => r[0].transcript).join(" "));
    rec.onend = () => setOn(false);
    rec.start();
    setOn(true);
  };
  const label = () => props.label ?? "Dictate reply";
  return <button type="button" class={`btn ghost ${on() ? "primary" : ""}`} onClick={toggle} aria-label={on() ? "Stop dictation" : label()} aria-pressed={on()} title={on() ? "Stop dictation" : label()}><Icon name="mic" /><Show when={on()}><span class="dictate-label">Listening</span></Show></button>;
}

/** Reads text aloud; a second press while speaking stops. */
export function readAloud(text: string): void {
  if (speechSynthesis.speaking) return speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(speakable(text));
  u.lang = navigator.language || "en-CA";
  speechSynthesis.speak(u);
}

/** Whether this browser can read aloud. */
export const canReadAloud = () => "speechSynthesis" in globalThis;
