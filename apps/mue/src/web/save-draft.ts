// Saving configuration from a form (the flow canvas's A/B tests, the Secrets page): one draft, merged or proposed.
import { api, ApiError } from "./api.ts";

/** A draft over `files`, based on `base` (the revision they were read at): merged when `merge` (a 403 proposes it
 *  instead), otherwise proposed. A draft that could be neither is closed, never left open. */
export async function saveDraft(files: Record<string, string | null>, o: { title: string; merge: boolean; base?: string | undefined; expect?: Record<string, "absent"> }): Promise<{ status: "saved" | "proposed"; warnings: string[] }> {
  const d = await api<{ id: string; version: number; diff_hash: string }>("config.drafts.create", {}, { files, title: o.title, ...(o.base ? { base_rev: o.base } : {}), ...(o.expect ? { expect: o.expect } : {}) });
  try {
    if (o.merge) {
      try {
        const r = await api<{ warnings?: string[] }>("config.drafts.merge", { id: d.id }, { expected_version: d.version, diff_hash: d.diff_hash });
        return { status: "saved", warnings: r.warnings ?? [] };
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 403)) throw e;
      }
    }
    await api("config.drafts.propose", { id: d.id });
    return { status: "proposed", warnings: [] };
  } catch (e) {
    await api("config.drafts.close", { id: d.id }).catch(() => {});
    throw e;
  }
}
