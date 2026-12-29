// Where a managed database may be (ADR 0012). Mue's bundled Postgres lets this server's OS user in over its Unix
// socket (`peer`) as a superuser: a `databases/*.yaml` entry pointing there would let an installation admin rewrite Mue's own rows and become
// an owner. So Mue never opens a socket for one, nor anything of a cluster it runs itself.
import { lookup } from "node:dns/promises";
import { realpathSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { endpointsOf, hostProblem, type Database } from "../domain/databases.ts";
import { invalid } from "../domain/problem.ts";
import { ownClusters } from "./pgcluster.ts";

const OWN = "this is Mue's own bundled Postgres, which a database entry never reaches";

function isLocal(address: string): boolean {
  const a = address.toLowerCase().replace(/^::ffff:/, "").replace(/\.$/, "");
  return a === "localhost" || a.endsWith(".localhost") || a.startsWith("127.") || ["0.0.0.0", "::", "::1"].includes(a)
    || Object.values(networkInterfaces()).some((list) => list?.some((i) => i.address === a));
}

/** The path with its symbolic links followed, as far as it exists. */
function realPath(path: string): string {
  const at = resolve(path);
  try {
    return realpathSync(at);
  } catch {
    return dirname(at) === at ? at : join(realPath(dirname(at)), basename(at));
  }
}

/** Every address a name has; none when it is unknown, which the driver then says itself. */
const addressesOf = (host: string): Promise<string[]> => lookup(host, { all: true }).then((l) => l.map((a) => a.address), () => []);

const onOwnPort = (port: number) => ownClusters().some((c) => c.port === port);

/** Why this entry is a cluster Mue runs, by what it says alone (no name is resolved), or null. For new configuration. */
export function ownClusterProblem(db: Database): string | null {
  if (db.engine === "sqlite") {
    const path = realPath(db.path);
    return ownClusters().some((c) => `${path}${sep}`.startsWith(`${realPath(c.dir)}${sep}`)) ? `connection.path: ${OWN}` : null;
  }
  return endpointsOf(db).some((e) => onOwnPort(e.port) && isLocal(e.host)) ? `connection.host and port: ${OWN}` : null;
}

/**
 * Before every connection: the entry's target is one Mue may open. Stored revisions are checked only here, so an entry
 * from before this rule loads but does not connect. At the cluster's port names are resolved: one may be this machine's.
 */
export async function checkTarget(db: Database, resolved = addressesOf): Promise<void> {
  const problem = (db.engine === "sqlite" ? null : hostProblem(db.engine, db.host)) ?? ownClusterProblem(db);
  if (problem) throw invalid("db_target_refused", `databases/${db.name}.yaml: ${problem}`);
  if (db.engine === "sqlite") return;
  for (const e of endpointsOf(db)) {
    if (onOwnPort(e.port) && (await resolved(e.host)).some(isLocal)) throw invalid("db_target_refused", `databases/${db.name}.yaml: connection.host and port: ${OWN}`);
  }
}
