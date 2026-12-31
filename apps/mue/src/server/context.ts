import type { Snapshot } from "../domain/config.ts";
import type { Reroute } from "../domain/reroute.ts";
import type { Sql } from "./db.ts";
import type { SesOptions } from "./email-ses.ts";
import { localStore, type FileStore } from "./files.ts";

/** Per-node server state. Snapshots are immutable, keyed by revision ID. */
export interface Ctx {
  sql: Sql;
  /** The telemetry pool (ADR 0018, D8): ingest and telemetry state only. The work pool when none is given. */
  tsql: Sql;
  snapshots: Map<string, Snapshot>;
  /** The active channel reroutes (ADR 0023) as last read, under the `config_active.reroutes` they were read at. */
  reroutes?: { at: string; list: ReadonlyMap<string, Reroute> };
  dataDir: string;
  publicUrl: string;
  /** Where uploaded files' bytes live (ADR 0011): `<dataDir>/uploads` unless the server picks another store. */
  files: FileStore;
  /** Node-local wake-ups after commit (long-polls, sockets). Never authority. */
  wake: (reason: string) => void;
  /** Node-local: an ingest committed a `new` or `regressed` transition, so the emitter looks now (D5). */
  telemetryWake: () => void;
  /** Email's SES adapter options (ADR 0019): set by tests to reach the mock; production leaves them unset (the real AWS). */
  emailOptions?: SesOptions;
  /** How sign-in providers are reached (ADR 0030): set by tests, to answer as one; production leaves it unset. */
  ssoFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The domain live previews are served from (ADR 0022, `MUE_PREVIEW_DOMAIN`); unset, previews are off. */
  previewDomain?: string;
  /** The port the preview gateway listens on, once it does. */
  previewPort?: number;
}

export function makeCtx(sql: Sql, dataDir: string, publicUrl = "http://localhost:7420", files: FileStore = localStore(`${dataDir}/uploads`), tsql: Sql = sql): Ctx {
  return { sql, tsql, snapshots: new Map(), dataDir, publicUrl, files, wake: () => {}, telemetryWake: () => {} };
}
