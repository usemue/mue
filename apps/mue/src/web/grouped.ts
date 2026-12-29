/**
 * Runs `run` for a stream of calls: at once after a quiet spell, then at most every `everyMs` with one more run for
 * whatever came meanwhile. An `urgent` call never waits.
 */
export function grouped(run: () => void, everyMs: number): (urgent?: boolean) => void {
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    clearTimeout(timer);
    timer = undefined;
    last = performance.now();
    run();
  };
  return (urgent = false) => {
    const wait = last + everyMs - performance.now();
    if (urgent || wait <= 0) fire();
    else timer ??= setTimeout(fire, wait);
  };
}
