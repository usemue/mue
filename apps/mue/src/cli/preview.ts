// `mue preview` (ADR 0022): an agent asks its own wrapper, over its claim's socket, to run a server from its worktree. The
// command goes to the wrapper alone; Mue's server never sees it.
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { OFF_REASON } from "../domain/previews.ts";
import { SOCKET_POINTER } from "../host/previews.ts";
import { ApiError, type Client } from "./client.ts";

/** This claim's preview socket, while its wrapper keeps one. */
const socketOf = (tokenFile: string): string | null => {
  const pointer = `${dirname(tokenFile)}/${SOCKET_POINTER}`;
  return existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : null;
};

/** Ask this claim's wrapper; explains why it cannot when there is no socket to ask on. */
export async function askWrapper<T>(c: Client, what: "start" | "notes" | "stop", body: Record<string, unknown>): Promise<T> {
  const tokenFile = process.env["MUE_CLAIM_TOKEN_FILE"];
  if (!tokenFile) throw new ApiError(403, { code: "claim_only", title: `mue preview ${what} is for an agent working a claim: its wrapper runs the preview` });
  const unix = socketOf(tokenFile);
  if (!unix) {
    const { enabled } = await c.call<{ enabled: boolean }>("previews.list");
    if (!enabled) throw new ApiError(409, { code: "previews_off", title: OFF_REASON });
    throw new ApiError(409, { code: "no_previews_here", title: "This claim's wrapper runs no previews: it is older than them, allows none (previews: 0 in its host.yaml), or has not heard yet that they are on (up to 30 seconds)" });
  }
  const res = await fetch(`http://wrapper/${what}`, {
    unix, method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${c.token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(240_000),
  }).catch((e) => {
    throw new ApiError(503, { code: "wrapper_unreachable", title: `This claim's wrapper did not answer: ${e instanceof Error ? e.message : e}` });
  });
  const answer = await res.json() as Record<string, unknown>;
  if (!res.ok) throw new ApiError(res.status, answer);
  return answer as T;
}
