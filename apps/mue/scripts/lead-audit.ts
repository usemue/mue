// One-off, read-only: list the live projects whose current `lead:` and `owner:` would
// fail the lead-assignment rule if their owner wrote them now. The rule is checked only when a project.yaml is written,
// so nothing is migrated: an administrator fixes or accepts each line.
//
//   bun scripts/lead-audit.ts                       # the running server's cluster under MUE_HOME (default ~/.mue)
//   MUE_DATABASE_URL=<database URL> bun scripts/lead-audit.ts
//
// It only connects to a running cluster (it never starts one), read-only (default_transaction_read_only).
import { leadAssignmentProblem } from "../src/domain/access.ts";
import { leadChannel } from "../src/domain/config.ts";
import { active } from "../src/server/config.ts";
import { makeCtx } from "../src/server/context.ts";
import { connect } from "../src/server/db.ts";
import { defaultOwner } from "../src/server/work.ts";

const url = process.env["MUE_DATABASE_URL"];
const home = process.env["MUE_HOME"] ?? `${process.env["HOME"]}/.mue`;
const sql = url ? connect({ url, max: 1 }) : connect({ host: `${home}/pg/sock`, port: Number(process.env["MUE_PG_PORT"] ?? 54329), database: "mue", max: 1 });
try {
  await sql`set default_transaction_read_only = on`;
  const snap = await active(makeCtx(sql, `${process.env["TMPDIR"] ?? "/tmp"}/mue-lead-audit`));
  const rows = await sql<{ slug: string; lead_id: string; owner_id: string | null; lead_channel: string | null }[]>`
    select slug, lead_id, owner_id, lead_channel from projects where repo = 'workspace' and not paused and lead_id is not null order by slug`;
  const handle = (id: string | null) => (id ? snap.members.get(id)?.handle ?? id : null);
  let failing = 0;
  for (const p of rows) {
    // The owner stands in for the writer: the member the project says is accountable for its lead.
    const writer = p.owner_id ?? defaultOwner(snap);
    const owner = handle(p.owner_id);
    const problem = !writer ? "no owner, and no default owner" : leadAssignmentProblem(snap, { memberId: writer, sessionKind: "system" }, { lead: handle(p.lead_id)!, ...(owner ? { owner } : {}) }, leadChannel(snap, p.lead_channel));
    if (problem) failing++;
    console.log(`${p.slug}\tlead @${handle(p.lead_id)}\towner ${owner ? `@${owner}` : "(none)"}\t${problem ?? "ok"}`);
  }
  console.log(`${rows.length} projects with a lead; ${failing} would be refused if written now`);
} finally {
  await sql.end();
}
