// `mue host service`: the wrapper as a service of the person's own account, so it starts by itself and needs no sudo. A
// systemd user unit on Linux, a launchd agent (a login item) on macOS. One per wrapper home (`MUE_HOST_HOME`).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface ServiceSpec {
  /** The wrapper's home, which names the service. */
  home: string;
  /** What starts the CLI: the compiled `mue`, or bun and its source. */
  command: string[];
  platform: NodeJS.Platform;
  userHome: string;
  uid: number;
}
export type Exec = (cmd: string[]) => { ok: boolean; out: string };

export const exec: Exec = (cmd) => {
  try {
    const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    return { ok: p.exitCode === 0, out: (p.stdout.toString() + p.stderr.toString()).trim() };
  } catch (e) {
    // No such program here.
    return { ok: false, out: e instanceof Error ? e.message : String(e) };
  }
};

/** `mue-host` for the default home, `mue-<folder>` for another (`~/.mue/host-own` is `mue-host-own`), like the server's own `mue-host@<agent>`. */
const nameOf = (home: string) => `mue-${home.split("/").at(-1)!.replace(/[^A-Za-z0-9_-]/g, "-")}`;

/** One word of a unit file: quoted, with systemd's `%` specifiers and `$` variables taken as text. */
const unitWord = (s: string) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** `setsHome`: the line of `text` that says which wrapper home it runs. */
interface ServiceFile { name: string; path: string; text: string; setsHome: string }

/** The Linux unit is like the server's own `mue-host@.service` (`install-units`, src/server/main.ts): change both together. */
export function serviceFile(s: ServiceSpec): ServiceFile {
  const home = resolve(s.home), name = nameOf(home);
  if (s.platform === "linux") {
    const setsHome = `Environment=${unitWord(`MUE_HOST_HOME=${home}`)}`;
    return {
      name, setsHome, path: `${s.userHome}/.config/systemd/user/${name}.service`,
      text: `[Unit]
Description=Mue agent wrapper (${name})

[Service]
${setsHome}
ExecStart=${s.command.map((w) => unitWord(w).replaceAll("$", "$$$$")).join(" ")} host run
# Draining keeps T3 runs going: only the wrapper process is stopped.
KillMode=process
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`,
    };
  }
  if (s.platform === "darwin") {
    const label = `com.usemue.${name}`;
    const setsHome = `<key>MUE_HOST_HOME</key><string>${xml(home)}</string>`;
    return {
      name: label, setsHome, path: `${s.userHome}/Library/LaunchAgents/${label}.plist`,
      text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array>${[...s.command, "host", "run"].map((w) => `<string>${xml(w)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict>${setsHome}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xml(`${s.home}/host.log`)}</string>
  <key>StandardErrorPath</key><string>${xml(`${s.home}/host.log`)}</string>
</dict></plist>
`,
    };
  }
  throw new Error(`no service on ${s.platform}: keep \`mue host run\` running yourself`);
}

/**
 * Why the service file there is not this wrapper's, or null: somebody wrote it by hand, or it runs another wrapper home
 * whose folder has the same name. It is neither replaced nor deleted, nor reported as this one's.
 */
function whyNotOurs(f: ServiceFile): string | null {
  if (!existsSync(f.path)) return null;
  const text = readFileSync(f.path, "utf8");
  if (!/Mue agent wrapper|com\.usemue\./.test(text)) return `${f.path} was not made by \`mue host service\`, so it is left as it is. Rename or remove it, or use another MUE_HOST_HOME; until then, keep \`mue host run\` running yourself`;
  if (!text.includes(f.setsHome)) return `${f.path} runs the Mue agent of another MUE_HOST_HOME, so it is left as it is. Use a MUE_HOST_HOME whose last folder has another name; until then, keep \`mue host run\` running yourself`;
  return null;
}
function mustBeOurs(f: ServiceFile): void {
  const why = whyNotOurs(f);
  if (why) throw new Error(why);
}

/** Write the service and start it, afresh when it already runs (it may have a new session to read). Says what it did. */
export function installService(s: ServiceSpec, run: Exec = exec): string {
  const f = serviceFile(s);
  mustBeOurs(f);
  mkdirSync(dirname(f.path), { recursive: true });
  writeFileSync(f.path, f.text);
  const must = (cmd: string[]) => {
    const r = run(cmd);
    if (!r.ok) throw new Error(`the service could not start (${cmd.join(" ")}: ${r.out.slice(0, 300) || "failed"}): keep \`mue host run\` running yourself, or try again with: mue host service install`);
  };
  if (s.platform === "linux") {
    must(["systemctl", "--user", "daemon-reload"]);
    must(["systemctl", "--user", "enable", f.name]);
    must(["systemctl", "--user", "restart", f.name]);
    // Without lingering it stops when the person logs out. Most systems let people turn that on for themselves.
    const lingers = run(["loginctl", "--no-ask-password", "enable-linger"]).ok;
    return `${f.name} runs in the background and starts by itself${lingers ? "" : " when you log in (it stops when you log out)"}. Its log: journalctl --user -u ${f.name}`;
  }
  // Not loaded is not a failure: there was nothing to replace.
  run(["launchctl", "bootout", `gui/${s.uid}/${f.name}`]);
  // launchd may still be stopping the one it replaces, and refuses this one until it has.
  for (let tries = 1; ; tries++) {
    if (tries === 5) must(["launchctl", "bootstrap", `gui/${s.uid}`, f.path]);
    else if (!run(["launchctl", "bootstrap", `gui/${s.uid}`, f.path]).ok) {
      Bun.sleepSync(1_000);
      continue;
    }
    break;
  }
  return `${f.name} runs in the background and starts when you log in. Its log: ${s.home}/host.log`;
}

export function serviceStatus(s: ServiceSpec, run: Exec = exec): string {
  const f = serviceFile(s);
  if (!existsSync(f.path)) return `${f.name}: not installed (mue host service install)`;
  const why = whyNotOurs(f);
  if (why) return `${f.name}: not installed for ${s.home}. ${why}`;
  const on = s.platform === "linux" ? run(["systemctl", "--user", "is-active", f.name]).ok : run(["launchctl", "print", `gui/${s.uid}/${f.name}`]).out.includes("state = running");
  return `${f.name}: ${on ? "running" : "installed, not running"} (${f.path})`;
}

/** How systemctl and launchctl say there is nothing to stop. */
const NOT_LOADED = /not loaded|No such process|Could not find (?:specified )?service/i;

/** Stop the service and delete its file. Throws, with the file kept, when it could not be stopped. */
export function removeService(s: ServiceSpec, run: Exec = exec): string {
  const f = serviceFile(s);
  if (!existsSync(f.path)) return `${f.name}: not installed`;
  mustBeOurs(f);
  const stop = s.platform === "linux" ? ["systemctl", "--user", "disable", "--now", f.name] : ["launchctl", "bootout", `gui/${s.uid}/${f.name}`];
  const r = run(stop);
  // Not loaded is stopped already. After any other failure it may still run, so its file stays and nobody is told it is gone.
  if (!r.ok && !NOT_LOADED.test(r.out)) throw new Error(`${f.name} could not be stopped, and may still run (${stop.join(" ")}: ${r.out.slice(0, 300) || "failed"}). Nothing was removed: try again, or stop \`mue host run\` yourself and then delete ${f.path}`);
  rmSync(f.path, { force: true });
  if (s.platform === "linux") run(["systemctl", "--user", "daemon-reload"]);
  return `${f.name}: stopped and removed`;
}
