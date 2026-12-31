/**
 * Fence untrusted text as data: the one fence for prompts and for stored outside text (webhooks, chat connectors). The
 * fence is longer than any backtick run in the text, so the text cannot close it early.
 */
export function fenceUntrusted(text: string): string {
  let n = 3;
  for (const m of text.matchAll(/`+/g)) n = Math.max(n, m[0].length + 1);
  const ticks = "`".repeat(n);
  return `${ticks}untrusted\n${text}\n${ticks}`;
}
