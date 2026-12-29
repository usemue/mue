// T3 access levels (runtime modes) and the wrapper's ceiling (ADR 0020, S2).

/** T3's runtime modes, least access first. */
export const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;

/**
 * Why a step asking for runtime mode `asked` may not run on a wrapper whose own `runtime_mode` is `cap`, or null when it
 * may: a wrapper's mode is a ceiling, so a channel step never runs a person's machine at more access than they set.
 * No ask (the wrapper's own mode) or no known cap (an older wrapper's advert) passes; a mode this list does not rank
 * passes only when it is the cap itself.
 */
export function runtimeAboveCap(asked: string | undefined, cap: string | undefined): string | null {
  if (!asked || !cap || asked === cap) return null;
  const a = (RUNTIME_MODES as readonly string[]).indexOf(asked);
  const c = (RUNTIME_MODES as readonly string[]).indexOf(cap);
  if (a >= 0 && c >= 0 && a <= c) return null;
  return `its wrapper caps runtime_mode at ${cap}, and this step asks for ${asked}`;
}
