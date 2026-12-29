/**
 * CPU milliseconds this process spent in the synchronous `f`. A time bound on a busy host measures this, not the wall
 * clock: under a full `bun run check` the scheduler may pause the process for 50-200 ms, which no code under test caused.
 */
export function cpuMs(f: () => unknown): number {
  const t = process.cpuUsage();
  f();
  const { user, system } = process.cpuUsage(t);
  return (user + system) / 1000;
}
