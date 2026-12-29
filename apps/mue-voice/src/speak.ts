// Text for the ear: Mue posts are Markdown written for a screen. On the phone, code and tables are noise, so they
// are dropped, and a long post is cut to its first paragraph with the rest kept for "more".

/** Markdown → plain sentences a voice can read. */
export function speakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, " (code left out) ")
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]{0,3}>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p && p !== "(code left out)")
    .join("\n\n");
}

const SUMMARY_MAX = 400;
const DETAIL_MAX = 1500;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  return `${end > max / 2 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(" "))}…`}`;
}

/** The first paragraph to read now, and the whole (clipped) text when there is more to offer. */
export function brief(markdown: string): { summary: string; more: string | null } {
  const text = speakable(markdown);
  const first = text.split("\n\n")[0] ?? "";
  const summary = clip(first, SUMMARY_MAX);
  return { summary, more: summary.length < text.length ? clip(text, DETAIL_MAX) : null };
}

/**
 * The whole utterances that count as a plain yes, after normalising (lower case, no punctuation or apostrophes).
 * An utterance may chain at most three of them ("yes, do it", "yeah, that's right"), and nothing else.
 */
const YES_PHRASES = [
  "yes", "yeah", "yep", "yup", "ya", "yes please", "correct", "thats correct", "that is correct",
  "confirm", "confirmed", "i confirm", "affirmative", "thats right", "that is right", "do it", "go ahead",
  "go for it", "sure", "ok", "okay", "send it",
].map((p) => p.split(" "));
/** Words that are themselves an answer: a yes only to a read-back of that very answer, never to another one. */
const ANSWER_YES: Record<string, string[][]> = { approve: [["approve"], ["approved"]] };
const MAX_PHRASES = 3;

/**
 * Whether the member's last words are a plain yes to the read-back of `answer`. Strict on purpose: the whole utterance
 * must be made of the phrases above, so anything conditional, hedged, negated or about something else ("yes if the
 * tests pass", "sure, after lunch", "yes for the other one") is not a yes. "Approve" counts only when the answer read
 * back is approve. This narrows what a mishearing or a lead's post read aloud could decide; it can't rule it out.
 */
export function affirmative(said: string, answer = ""): boolean {
  const phrases = [...YES_PHRASES, ...(ANSWER_YES[answer.trim().toLowerCase()] ?? [])];
  const words = said.toLowerCase().replace(/['\u2019]/g, "").replace(/[^a-z]+/g, " ").trim().split(" ").filter(Boolean);
  const from = (i: number, left: number): boolean => {
    if (i === words.length) return true;
    if (left === 0) return false;
    return phrases.some((p) => p.every((w, k) => words[i + k] === w) && from(i + p.length, left - 1));
  };
  return words.length > 0 && from(0, MAX_PHRASES);
}
