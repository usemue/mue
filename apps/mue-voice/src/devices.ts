// Paired devices: the phone app's one credential. `bun run pair` makes a pairing code (shown as a QR code, valid
// PAIR_MS); the app trades it once for a device token. Only SHA-256 hashes of codes and tokens are stored, in
// `devices.json` next to the state file. That file is apart from state.json and read on every check, so pairing and
// revoking work from the command line while the hub runs, and a revoke takes effect on the next request. Every change
// is made under `devices.json.lock` on a fresh read, so the hub and `bun run devices revoke` never undo each other.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

/** How long a pairing code can be traded for a device token. */
export const PAIR_MS = 15 * 60_000;
/** How long a change waits for the lock; a lock older than LOCK_STALE_MS was left by a crash and is taken over. */
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;

export interface Device { id: string; name: string; pairedAt: number }
interface Stored extends Device { hash: string }
interface Pairing { hash: string; expires: number }
interface DevicesFile { pairings: Pairing[]; devices: Stored[] }

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

export class Devices {
  readonly path: string;

  constructor(home: string, private readonly now: () => number = Date.now) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.path = `${home}/devices.json`;
  }

  private read(): DevicesFile {
    if (!existsSync(this.path)) return { pairings: [], devices: [] };
    const f = JSON.parse(readFileSync(this.path, "utf8")) as Partial<DevicesFile>;
    return { pairings: f.pairings ?? [], devices: f.devices ?? [] };
  }

  /**
   * Change the file: under the lock, `change` gets a fresh read and says whether it changed it; only then is it
   * written. The lock is a file opened with `wx`, so another process (the hub, `bun run devices`) waits its turn.
   */
  private update<T>(change: (f: DevicesFile) => { changed: boolean; result: T }): T {
    const lock = `${this.path}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(lock, "wx", 0o600));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
        } catch {
          // Gone already: try again.
        }
        if (Date.now() > deadline) throw new Error(`${lock} is held by another process`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try {
      const f = this.read();
      const { changed, result } = change(f);
      if (changed) this.write(f);
      return result;
    } finally {
      unlinkSync(lock);
    }
  }

  /** Written whole and renamed, so a crash leaves the old or the new file. */
  private write(f: DevicesFile): void {
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** A new pairing code, valid PAIR_MS. Expired codes are dropped. */
  newPairing(): { code: string; expires: number } {
    const now = this.now();
    const code = randomBytes(24).toString("base64url");
    const expires = now + PAIR_MS;
    return this.update((f) => {
      f.pairings = [...f.pairings.filter((p) => p.expires > now), { hash: hash(code), expires }];
      return { changed: true, result: { code, expires } };
    });
  }

  /**
   * Trade a live pairing code for a device token, once. Null for an unknown, used or expired code, and then nothing
   * is written: anyone can call `POST /pair`.
   */
  redeem(code: string, name: string): { device: Device; token: string } | null {
    if (!code) return null;
    const now = this.now();
    const h = hash(code);
    const live = (f: DevicesFile) => f.pairings.some((p) => p.hash === h && p.expires > now);
    if (!live(this.read())) return null;
    return this.update((f) => {
      // Checked again under the lock: another request may have used the code meanwhile.
      if (!live(f)) return { changed: false, result: null };
      f.pairings = f.pairings.filter((p) => p.hash !== h && p.expires > now);
      const token = `mvd_${randomBytes(32).toString("base64url")}`;
      const device: Device = { id: `dv_${randomBytes(6).toString("hex")}`, name: name.trim().slice(0, 60) || "phone", pairedAt: now };
      f.devices.push({ ...device, hash: hash(token) });
      return { changed: true, result: { device, token } };
    });
  }

  /** The paired device a token belongs to, or null (never paired, or revoked). */
  verify(token: string): Device | null {
    if (!token) return null;
    const h = hash(token);
    const d = this.read().devices.find((x) => x.hash === h);
    return d ? { id: d.id, name: d.name, pairedAt: d.pairedAt } : null;
  }

  /** Whether a device is still paired. */
  has(id: string): boolean {
    return this.read().devices.some((d) => d.id === id);
  }

  list(): Device[] {
    return this.read().devices.map(({ id, name, pairedAt }) => ({ id, name, pairedAt }));
  }

  revoke(id: string): boolean {
    return this.update((f) => {
      const before = f.devices.length;
      f.devices = f.devices.filter((d) => d.id !== id);
      const changed = f.devices.length !== before;
      return { changed, result: changed };
    });
  }
}

/** What the QR code holds: the hub's public URL and the pairing code. The app opens it as a link. */
export function pairingLink(publicUrl: string, code: string): string {
  return `mue-voice://pair?hub=${encodeURIComponent(publicUrl)}&code=${encodeURIComponent(code)}`;
}
