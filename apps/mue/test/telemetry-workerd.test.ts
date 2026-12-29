// The gate's Worker entry under local workerd (plan Step 4, S1): scripts/gate-worker-smoke.ts runs
// `bunx wrangler@<pinned> dev --local`, which downloads wrangler and workerd, so it runs only when asked.
import { expect, test } from "bun:test";
import { join } from "node:path";

const APP = join(import.meta.dir, "..");
const on = process.env["TELEMETRY_WORKERD"] === "1";

test.skipIf(!on)(`workerd smoke: an envelope reaches Mue via ctx.waitUntil, unsupported encodings 415, 50 concurrent requests all posted or counted; a PostHog capture, /flags at the edge and /v1/m${on ? "" : " (skipped: set TELEMETRY_WORKERD=1; it downloads wrangler)"}`, () => {
  const r = Bun.spawnSync(["bun", join(APP, "scripts/gate-worker-smoke.ts")], { cwd: APP, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString().trim();
  const result = JSON.parse(out.split("\n").at(-1) ?? "{}") as Record<string, unknown>;
  // exit 3 is a recorded skip (wrangler could not be fetched or started), which is not a pass
  expect({ exit: r.exitCode, result }).toMatchObject({ exit: 0, result: { ok: true, envelope: 200, zstd: 415, cross_request_io: 0, capture: [200, { status: 1 }], metrics: 200 } });
}, 180_000);
