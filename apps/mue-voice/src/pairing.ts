// Pairing the phone app with the hub (README: "Pair the app"). Runs next to a running hub: devices.json is read on
// every request, so a new device or a revoke counts at once.
//   bun run pair                    print a QR code for the app, valid 15 minutes
//   bun run devices                 list the paired devices
//   bun run devices revoke <id>     unpair one (a lost phone)
import { renderUnicodeCompact } from "uqr";
import { loadConfig } from "./config.ts";
import { Devices, pairingLink } from "./devices.ts";

const path = process.env["MUE_VOICE_ENV"];
if (!path) {
  console.error("usage: MUE_VOICE_ENV=<env file> bun run pair | bun run devices [revoke <id>]");
  process.exit(2);
}
const cfg = await loadConfig(path);
const devices = new Devices(cfg.home);
const [command, sub, id] = process.argv.slice(2);
const when = (ms: number) => new Intl.DateTimeFormat("en-CA", { dateStyle: "medium", timeStyle: "short", timeZone: cfg.callHours.timeZone }).format(ms).replace(/\.$/, "");

if (command === "pair") {
  const { code, expires } = devices.newPairing();
  const link = pairingLink(cfg.publicUrl, code);
  console.log(renderUnicodeCompact(link, { border: 2 }));
  console.log(`\nScan this with the Mue walk app. It works once, until ${when(expires)}.`);
  console.log(`Or enter it by hand: ${link}`);
} else if (command === "devices" && !sub) {
  const list = devices.list();
  if (!list.length) console.log("no paired devices; pair one with `bun run pair`");
  for (const d of list) console.log(`${d.id}  ${d.name}  paired ${when(d.pairedAt)}`);
} else if (command === "devices" && sub === "revoke" && id) {
  console.log(devices.revoke(id) ? `revoked ${id}: its token no longer works` : `no paired device ${id}`);
} else {
  console.error("usage: bun run pair | bun run devices [revoke <id>]");
  process.exit(2);
}
