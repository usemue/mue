// `bun run unlock`: turn calls in back on after the relay switched them off for wrong PINs. Run it with the relay
// stopped: a running relay keeps its state in memory and would write the lock back.
import { loadConfig } from "./config.ts";
import { fileStore } from "./state.ts";

const path = process.env["MUE_VOICE_ENV"];
if (!path) {
  console.error("usage: MUE_VOICE_ENV=<env file> bun run unlock");
  process.exit(2);
}
const cfg = await loadConfig(path);
const running = await fetch(`http://127.0.0.1:${cfg.port}/health`).then((r) => r.ok, () => false);
if (running) {
  console.error(`the relay is running on 127.0.0.1:${cfg.port}: stop it, run unlock, then start it again`);
  process.exit(1);
}
const store = fileStore(cfg.home);
const was = store.state.pin.lockedAt;
store.state.pin = { failures: [], lockedAt: null, alertPending: null };
store.save();
console.log(was === null ? "calls in were already on; the wrong-PIN count is reset" : `calls in are back on (they were off since ${new Date(was).toISOString()})`);
