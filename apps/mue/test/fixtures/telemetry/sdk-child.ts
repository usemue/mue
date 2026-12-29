// A CLI-like child process using @mue/telemetry: it continues its parent's trace from TRACEPARENT / SENTRY_TRACE /
// SENTRY_BAGGAGE at init.
// Usage: bun sdk-child.ts <dsn> <capture|throw|unserialisable|crumb-bigint|crumb-cycle>
// `capture` reports one handled error and exits 0; `throw` throws uncaught (autoCapture reports it, the process exits 1);
// `unserialisable` reports errors whose `extra`, tags and user hold a BigInt or a cycle, then a plain one, and exits 0;
// `crumb-bigint` / `crumb-cycle` add one breadcrumb whose data holds a BigInt / a cycle, then report 5 plain errors.
import { init } from "../../../src/sdk/telemetry.ts";

const [dsn, mode] = process.argv.slice(2);
const client = init({ dsn: dsn!, release: "child@1", environment: "test" });
if (mode === "throw") {
  setTimeout(() => {
    throw new TypeError("child crashed");
  }, 0);
} else if (mode === "unserialisable") {
  const cycle: Record<string, unknown> = {};
  cycle["self"] = cycle;
  client.captureException(new Error("bigint"), { extra: { n: 10n } });
  await client.flush(5000);
  client.captureException(new Error("circular"), { extra: { cycle } });
  await client.flush(5000);
  client.captureException(new Error("tags"), { tags: { cycle } as never });
  await client.flush(5000);
  client.setTag("n", 10n as never);
  client.setUser({ id: "u1", segment: cycle as never });
  client.captureException(new Error("stored"));
  await client.flush(5000);
  client.setTag("n", "plain");
  client.setUser(null);
  client.captureException(new Error("plain"));
  await client.flush(5000);
} else if (mode === "crumb-bigint" || mode === "crumb-cycle") {
  const req: Record<string, unknown> = { url: "/x" };
  req["self"] = req;
  client.addBreadcrumb({ category: "http", data: mode === "crumb-bigint" ? { n: 10n } : { req } });
  for (let i = 0; i < 5; i++) client.captureException(new Error(`plain ${i}`));
  await client.flush(5000);
} else {
  client.captureException(new Error("child failed"));
  await client.flush(5000);
}
