// `bun run login --server <name> --ticket <cli-login ticket>`: exchange a ticket the member made on that server
// (`mue ticket cli-login <handle>`) for a CLI session with device `voice`, and write it to the server's token file
// (MUE_VOICE_SERVERS), mode 0600. That server's Sessions page lists it; revoke it there.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ownerOnly, parseEnv, parseServers } from "./config.ts";

const path = process.env["MUE_VOICE_ENV"];
const flag = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const ticket = flag("--ticket");
const name = flag("--server");
if (!path || !ticket || !name) {
  console.error("usage: MUE_VOICE_ENV=<env file> bun run login --server <name> --ticket <cli-login ticket>");
  process.exit(2);
}
ownerOnly(path);
const servers = parseServers(parseEnv(await Bun.file(path).text())["MUE_VOICE_SERVERS"]);
const server = servers.find((s) => s.name === name);
if (!server) throw new Error(`no server "${name}" in MUE_VOICE_SERVERS (${servers.map((s) => s.name).join(", ") || "none"})`);
const res = await fetch(`${server.url}/v1/auth/exchange`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ ticket, device: "voice" }),
});
const json = (await res.json()) as { token?: string; message?: string };
if (!res.ok || !json.token) throw new Error(`login failed: ${json.message ?? res.status}`);
mkdirSync(dirname(server.tokenFile), { recursive: true, mode: 0o700 });
writeFileSync(server.tokenFile, `${json.token}\n`, { mode: 0o600 });
chmodSync(server.tokenFile, 0o600);
console.log(`logged in to ${name}: a CLI session with device "voice" is in ${server.tokenFile}`);
