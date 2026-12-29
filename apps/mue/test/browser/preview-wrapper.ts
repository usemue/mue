// The wrapper of preview.mjs and rolodex.mjs: the real one (`serve`), with T3 stubbed. SIGUSR1 ends the turn its runs are in; SIGTERM stops it.
//   bun test/browser/preview-wrapper.ts <server> <host ticket> <home> <workspace directory>
import { Client } from "../../src/cli/client.ts";
import { serve, type HostT3 } from "../../src/host/main.ts";

const [server, ticket, home, workspaceRoot] = process.argv.slice(2) as [string, string, string, string];
const { token } = await new Client(server, undefined).call("host.enrol", {}, { ticket }) as { token: string };
const running = new Set<string>();
const drain = new AbortController();
process.on("SIGUSR1", () => running.clear()).on("SIGTERM", () => drain.abort());
const t3 = {
  projects: async () => [{ id: "p1", title: "site", workspaceRoot }],
  providers: async () => [{ id: "claudeAgent", runtimeModes: null, models: [{ slug: "claude-opus-5-5", effortOption: "effort", efforts: ["high"] }] }],
  runState: async (id: string) => ({ running: running.has(id), runId: "run", failed: false, usageLimited: false }),
  transcript: async () => ({ summary: "s", text: "t" }), fullTranscript: async () => "[]",
  createThread: async () => {}, settle: async () => {},
  sendMessage: async (id: string) => void running.add(id), interrupt: async (id: string) => void running.delete(id),
} as unknown as HostT3;
await serve({ conf: { server, t3: { url: "http://t3.test" }, runtime_mode: "full-access", capacity: 4 }, c: new Client(server, token), t3, home, scratch: `${home}/s`, signal: drain.signal, timing: { beat: 500 } });
process.exit(0);
