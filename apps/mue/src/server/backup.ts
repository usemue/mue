// `mue-server admin backup`: everything a restore needs, in one folder.
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";

/**
 * Telemetry's bulk (ADR 0018): events (every daily partition), per-issue user hashes and the gate batch log. Their
 * tables are in the dump, empty; issue rows, transitions, releases and drop counts are kept.
 */
/**
 * Telemetry tables whose data never goes into a dump (their schema does): raw events, user and actor hashes, feedback and
 * metric minutes are personal or high-volume data that must not outlive their retention in a backup. Flags, their
 * changes, issues and rollups are kept.
 */
export const TELEMETRY_EXCLUDED = [
  "telemetry.error_events*", "telemetry.error_issue_users", "telemetry.ingest_batches",
  "telemetry.analytics_events*", "telemetry.analytics_actors_daily", "telemetry.analytics_actors_first", "telemetry.metrics_minute*", "telemetry.feedback",
];

/**
 * Writes `mue.dump` (pg_dump of the database `pg` names), `repos.tar.gz` (the Git repos), the
 * installation key when there is one, and `uploads.tar.gz` when the file store is a local folder
 * (`uploads`: `MUE_UPLOADS`, unset for `<home>/uploads`). An S3 store is not copied: its files stay
 * in the bucket. Returns what the command prints.
 */
export function backup(home: string, dest: string, pg: string[], uploads: string | undefined): string {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  // Masked views (ADR 0012) are made again by the next provisioning pass, and a restore would leave them to another owner.
  const p = Bun.spawnSync(["pg_dump", "-Fc", "--exclude-schema=*__masked", "-f", `${dest}/mue.dump`, ...TELEMETRY_EXCLUDED.map((t) => `--exclude-table-data=${t}`), ...pg], { stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`pg_dump: ${p.stderr.toString()}`);
  const r = Bun.spawnSync(["tar", "-C", home, "-czf", `${dest}/repos.tar.gz`, "repos"], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`tar repos: ${r.stderr.toString()}`);
  const key = Bun.spawnSync(["cp", "-p", `${home}/installation.key`, `${dest}/installation.key`]).exitCode === 0;
  const listed = ["mue.dump", "repos.tar.gz"];
  let note = "";
  if (uploads?.startsWith("s3://")) {
    note = `\nuploaded files live in the bucket (${uploads}) and are not in this backup`;
  } else {
    const dir = uploads || `${home}/uploads`;
    if (existsSync(dir)) {
      const t = Bun.spawnSync(["tar", "-C", dirname(dir), "-czf", `${dest}/uploads.tar.gz`, basename(dir)], { stderr: "pipe" });
      if (t.exitCode !== 0) throw new Error(`tar ${dir}: ${t.stderr.toString()}`);
      listed.push(`uploads.tar.gz (${dir}: tar -C ${dirname(dir)} -xzf uploads.tar.gz)`);
    } else {
      note = `\nno uploaded files yet (${dir} does not exist)`;
    }
  }
  listed.push(key ? "installation.key (keep it private)" : "no installation key yet (no secret values to protect)");
  return `backup in ${dest}: ${listed.join(", ")}${note}\nrestore: see "Backup and restore" in apps/mue/docs/self-hosting.md`;
}
