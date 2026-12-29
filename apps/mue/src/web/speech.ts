// What the browser's speech features hear and say (no server speech worker): shared by every conversation.

/** A message as read aloud: code blocks become "(code)", markdown marks are dropped, at most 8000 characters. */
export function speakable(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " (code) ").replace(/[#*`_>-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 8000);
}

/** A composer's text with what dictation heard added after it, one space apart. */
export function withDictation(text: string, heard: string): string {
  const h = heard.trim();
  if (!h) return text;
  return text && !/\s$/.test(text) ? `${text} ${h}` : `${text}${h}`;
}
