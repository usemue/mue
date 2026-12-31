// `mue login`: a person signs this terminal in from a browser, here or on another device (ADR 0030). The terminal keeps a
// verifier and prints a link with its hash; the person confirms there and brings a short code back. With nobody at the
// keyboard (an agent), the command prints the link and ends, and `mue login --code <code>` finishes, in the same configuration.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { randomToken, sha256 } from "../domain/ids.ts";
import { ApiError, Client, CONFIG_DIR, saveConfig } from "./client.ts";

const PENDING = `${CONFIG_DIR}/login.json`;
interface Pending { server: string; verifier: string }

/** What a session signed in from this terminal is called. */
export const deviceName = () => `cli on ${process.env["HOSTNAME"] ?? hostname()}`;

/** The link a person opens. `port`: where this terminal listens, only in the one it opens in a browser on this computer. */
export function loginUrl(server: string, verifier: string, port?: number): string {
  const q = new URLSearchParams({ challenge: sha256(verifier), name: hostname(), ...(port ? { port: String(port) } : {}) });
  return `${server.replace(/\/+$/, "")}/login/terminal?${q}`;
}

/** Trade the code for this terminal's session, and keep it. */
async function finish(p: Pending, code: string): Promise<void> {
  const r = await new Client(p.server, undefined).call("auth.exchange", {}, { code, verifier: p.verifier, device: deviceName() });
  saveConfig({ server: p.server, token: r.token });
  rmSync(PENDING, { force: true });
  console.log(`logged in to ${p.server}`);
}

/** `mue login --code <code>`: the second half, for a link this configuration printed before. */
export async function loginWithCode(code: string, server: string | undefined): Promise<void> {
  const p = existsSync(PENDING) ? (JSON.parse(readFileSync(PENDING, "utf8")) as Pending) : null;
  if (!p || (server && server !== p.server)) throw new Error(`no sign-in${server ? ` to ${server}` : ""} is waiting for a code here: run mue login --server <url> first, and open the link it prints`);
  await finish(p, code);
}

/** What opens a link in a browser on this computer, or null where there is none to see (a server, SSH). */
export function browserCommand(env: Record<string, string | undefined> = process.env, platform: string = process.platform): string[] | null {
  if (env["SSH_CONNECTION"] || env["SSH_TTY"]) return null;
  if (platform === "darwin") return ["open"];
  if (platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler"];
  return env["DISPLAY"] || env["WAYLAND_DISPLAY"] ? ["xdg-open"] : null;
}

export async function login(server: string, o: { browser: boolean }): Promise<void> {
  if (!URL.canParse(server) || !/^https?:$/.test(new URL(server).protocol)) throw new Error(`--server is an address such as https://mue.example.com, not '${server}'`);
  const p: Pending = { server, verifier: randomToken() };
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(PENDING, JSON.stringify(p), { mode: 0o600 });
  console.log(`Open this link on any device, sign in, and bring back the code it shows:\n\n  ${loginUrl(server, p.verifier)}\n`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log("Then finish here with that code:\n\n  mue login --code <code>");
    return;
  }

  const command = o.browser ? browserCommand() : null;
  let listener: ReturnType<typeof Bun.serve> | undefined;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await new Promise<void>((resolve, reject) => {
      if (command) {
        // The browser on this computer brings the code back by itself. Any page could call this address: a wrong code changes nothing.
        listener = Bun.serve({
          hostname: "127.0.0.1", port: 0,
          fetch: async (req) => {
            const code = new URL(req.url).searchParams.get("code");
            if (!code) return new Response("not found", { status: 404 });
            try {
              await finish(p, code);
            } catch (e) {
              return new Response(`Not signed in: ${e instanceof Error ? e.message : "it failed"}. Run mue login again.`, { status: 400 });
            }
            setTimeout(resolve, 100); // once this answer is out
            return new Response("Your terminal is signed in. You can close this page.", { headers: { "referrer-policy": "no-referrer" } });
          },
        });
        try {
          Bun.spawn([...command, loginUrl(server, p.verifier, listener.port)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
          console.log("A browser is opening here too: confirm there, and there is no code to type.\n");
        } catch {} // no such program: the link above does
      }
      const ask = () => rl.question("Code: ", (code) => {
        if (!code.trim()) return ask();
        finish(p, code).then(resolve, (e) => {
          if (!(e instanceof ApiError) || e.status !== 401) return reject(e);
          console.log(e.message);
          ask();
        });
      });
      rl.on("close", () => reject(new Error("not signed in; the link still works: mue login --code <code>")));
      ask();
    });
  } finally {
    rl.removeAllListeners("close");
    rl.close();
    void listener?.stop(true);
  }
}
