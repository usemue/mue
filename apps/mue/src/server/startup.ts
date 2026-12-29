/**
 * How long each phase of startup took, for the one line `serve` logs when it listens. `now` is milliseconds since the
 * process started, so the first phase holds what ran before the clock was made (loading the modules).
 */
export function startupClock(now: () => number = () => performance.now()) {
  let last = 0;
  const phases: string[] = [];
  return {
    /** The phase that ran since the previous `done` is over. */
    done(name: string): void {
      const at = now();
      phases.push(`${name} ${Math.round(at - last)}`);
      last = at;
    },
    line: (): string => `mue-server started in ${Math.round(last)} ms (${phases.join(", ")})`,
  };
}
