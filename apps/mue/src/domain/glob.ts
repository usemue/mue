/**
 * A glob (channel and handle globs in the configuration, a swarm seat's target): `*` within one segment (never `/`),
 * `**` (or any longer run of stars) across them; every other character stands for itself. Matched without
 * backtracking, in O(glob × value) time and O(glob) space, so neither side (a target, member text) can stall the server.
 * `zeroDirs` (a swarm target, not the configuration's globs): a `**` segment followed by `/` matches zero or more
 * folders, so `src`, `**`, `x.ts` joined by slashes matches `src/x.ts` as well as `src/a/x.ts`.
 */
export function globMatch(glob: string, value: string, zeroDirs = false): boolean {
  // The glob as steps: a character, "*" (within a segment) or "**" (across segments).
  const steps: string[] = [];
  for (let i = 0; i < glob.length; ) {
    let j = i;
    while (glob[j] === "*") j++;
    steps.push(j === i ? glob[j++]! : j - i > 1 ? "**" : "*");
    i = j;
  }
  const n = steps.length;
  // at[k]: the glob's first k steps match the value read so far. A star may match nothing, so it passes its mark on;
  // with zeroDirs, a segment-starting `**` followed by `/` passes it past that `/` too, but only at a segment boundary
  // of the value (`edge`: its start or just after a `/`), so `**/b` never matches the tail of a name like `xb`.
  let at = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  const close = (a: Uint8Array, edge: boolean) => {
    for (let k = 0; k < n; k++) {
      if (!a[k] || steps[k]![0] !== "*") continue;
      a[k + 1] = 1;
      if (zeroDirs && edge && steps[k] === "**" && steps[k + 1] === "/" && (k === 0 || steps[k - 1] === "/")) a[k + 2] = 1;
    }
  };
  at[0] = 1;
  close(at, true);
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    next.fill(0);
    let live = false;
    for (let k = 0; k < n; k++) {
      if (!at[k]) continue;
      const s = steps[k]!;
      if (s === "**" || (s === "*" && c !== "/")) (next[k] = 1), (live = true);
      else if (s === c) (next[k + 1] = 1), (live = true);
    }
    if (!live) return false;
    close(next, c === "/");
    [at, next] = [next, at];
  }
  return at[n] === 1;
}
