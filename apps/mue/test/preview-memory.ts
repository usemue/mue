// The other processes of preview-memory.test.ts, by role. An app and a viewer that share a process with what reads them
// cannot send faster than it reads, so they would never show what it keeps. Each prints the port it listens on.
//   bun test/preview-memory.ts app | wrapper <server> <app's port> | gateway | viewer <port> [<how many>]
import { PREVIEW_BUN } from "../src/domain/previews.ts";
import type { Ctx } from "../src/server/context.ts";
import { tunnelTo } from "../src/host/tunnel.ts";
import { previewGateway, Tunnels } from "../src/server/preview-gateway.ts";

const [role, a, b] = process.argv.slice(2) as [string, string, string?];
const piece = new Uint8Array(1024 * 1024);
/** Send without end, as fast as the other side takes it. */
const flood = (s: Bun.Socket) => {
  while (s.write(piece) === piece.length);
};
const socket = { data: () => {}, drain: flood, error: () => {}, close: () => {} };

switch (role) {
  case "app":
    console.log(Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { ...socket, open: flood } }).port);
    break;
  case "wrapper":
    tunnelTo({ server: a, token: () => "x", portOf: () => Number(b), log: () => {} }).want(true);
    break;
  case "gateway":
    // Nobody is signed in, so it never gets as far as the database.
    console.log((await previewGateway({ previewDomain: "preview.localhost" } as Ctx, new Tunnels(), { port: 0, bun: PREVIEW_BUN })).port);
    break;
  case "viewer":
    for (let i = 0; i < Number(b ?? 1); i++) await Bun.connect({ hostname: "127.0.0.1", port: Number(a), socket: { ...socket, open: (s) => {
      s.write("POST / HTTP/1.1\r\nHost: nobody\r\nContent-Length: 999999999999\r\n\r\n");
      flood(s);
    } } });
    break;
}
