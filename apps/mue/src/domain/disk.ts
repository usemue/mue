// A wrapper's free disk as People, Operations Health and the CLI show it: one wording everywhere (web/CLI parity).

/** Below this a wrapper's disk is low: builds, test databases and transcripts start failing on a full disk. */
export const LOW_DISK_BYTES = 5 * 1024 ** 3;

/** What a wrapper last reported (`people.list` wrapper, `ops.doctor` hosts): null until it reports, and from older wrappers. */
export interface DiskReport { disk_free_bytes?: number | null; disk_total_bytes?: number | null }

/** A disk size for people, in binary units: 512 MB, 3.2 GB, 42 GB, 1.8 TB. */
export function diskSize(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  // Rounded before it is shown, carrying to the next unit: 1023.6 MB reads 1.0 GB, 9.96 GB reads 10 GB.
  const round = (x: number) => (i && x < 10 ? Math.round(x * 10) / 10 : Math.round(x));
  let r = round(v);
  if (r >= 1024 && i < units.length - 1) {
    i++;
    r = round(v / 1024);
  }
  return `${i && r < 10 ? r.toFixed(1) : r} ${units[i]}`;
}

/** The free-disk line (`42 GB free`), its exact figures for a tooltip, and whether it is low; null when nothing was reported. */
export function diskFree(r: DiskReport | null | undefined): { text: string; title: string; low: boolean } | null {
  const free = r?.disk_free_bytes;
  const total = r?.disk_total_bytes;
  if (free == null || total == null) return null;
  const exact = (n: number) => n.toLocaleString("en-CA");
  return {
    text: `${diskSize(free)} free`,
    title: `${diskSize(free)} free of ${diskSize(total)} (${exact(free)} of ${exact(total)} bytes)`,
    low: free < LOW_DISK_BYTES,
  };
}

/** The CLI's form: `42 GB free`, `3.2 GB free (low)`; empty when nothing was reported. */
export function diskText(r: DiskReport | null | undefined): string {
  const f = diskFree(r);
  return f ? `${f.text}${f.low ? " (low)" : ""}` : "";
}
