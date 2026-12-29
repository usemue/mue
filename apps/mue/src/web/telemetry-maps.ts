/** What `telemetry.sourcemaps` says of one release's stored maps. */
export interface MapTotals { release: string; artifacts: number; bytes: number }
export interface Registered { version: string; sha: string | null; registered_at: string; fixes: string[] }
export interface ReleaseRow { version: string; registered?: Registered; maps?: MapTotals | undefined }

/**
 * The Releases table: the registered releases, then every release that has maps but no registered row here (never
 * registered, or past the newest 50), so no stored map is out of reach.
 */
export function releaseRows(registered: Registered[], maps: MapTotals[]): ReleaseRow[] {
  const shown = new Set(registered.map((r) => r.version));
  return [
    ...registered.map((r) => ({ version: r.version, registered: r, maps: maps.find((m) => m.release === r.version) })),
    ...maps.filter((m) => !shown.has(m.release)).map((m) => ({ version: m.release, maps: m })),
  ];
}
