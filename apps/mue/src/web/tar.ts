// A ustar archive of text files, for the Configuration page's download (config.export): the same files `mue
// config-export` writes to its directory, under one folder, so `tar -xf` gives a directory `mue config-import` reads.
// A path too long for the ustar header gets a PAX extended header (POSIX.1-2001) carrying it whole.

const enc = new TextEncoder();

function put(h: Uint8Array, at: number, len: number, s: string): void {
  const b = enc.encode(s);
  if (b.length > len) throw new Error(`tar: '${s}' is too long`);
  h.set(b, at);
}
const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";

/** ustar keeps a path in `name` (100 bytes) plus `prefix` (155), split at a slash; null when it cannot. */
function splitPath(path: string): [prefix: string, name: string] | null {
  if (enc.encode(path).length <= 100) return ["", path];
  for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) {
    const prefix = path.slice(0, i), name = path.slice(i + 1);
    if (enc.encode(prefix).length <= 155 && enc.encode(name).length <= 100) return [prefix, name];
  }
  return null;
}

/** The longest start of `s` that is at most `max` UTF-8 bytes, cut between characters. */
function clip(s: string, max: number): string {
  let out = "";
  for (const ch of s) {
    if (enc.encode(out + ch).length > max) break;
    out += ch;
  }
  return out;
}

function header(prefix: string, name: string, size: number, mtime: number, type = "0"): Uint8Array {
  const h = new Uint8Array(512);
  put(h, 0, 100, name);
  put(h, 100, 8, "0000644\0");
  put(h, 108, 8, "0000000\0");
  put(h, 116, 8, "0000000\0");
  put(h, 124, 12, octal(size, 12));
  put(h, 136, 12, octal(mtime, 12));
  put(h, 148, 8, "        ");
  put(h, 156, 1, type);
  put(h, 257, 8, "ustar\u000000");
  put(h, 345, 155, prefix);
  put(h, 148, 8, octal(h.reduce((s, b) => s + b, 0), 7) + " ");
  return h;
}

/** A PAX record, `<length> path=<path>\n`, where the length counts every byte including its own digits. */
function paxRecord(path: string): Uint8Array {
  const rest = enc.encode(` path=${path}\n`).length;
  let n = rest + 1;
  while (String(n).length + rest !== n) n = String(n).length + rest;
  return enc.encode(`${n} path=${path}\n`);
}

const pad = (n: number) => new Uint8Array((512 - (n % 512)) % 512);

/** The headers for one file: a ustar header, preceded by a PAX extended header (`x`) when the path does not fit it. */
function headers(path: string, size: number, mtime: number): Uint8Array[] {
  const split = splitPath(path);
  if (split) return [header(split[0], split[1], size, mtime)];
  const pax = paxRecord(path);
  const name = clip(path, 100);
  return [header("", clip(`PaxHeader/${name}`, 100), pax.length, mtime, "x"), pax, pad(pax.length), header("", name, size, mtime)];
}

/** Every file under `folder/`, in path order. */
export function tarball(folder: string, files: Record<string, string>, mtime = Math.floor(Date.now() / 1000)): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const path of Object.keys(files).sort()) {
    const body = enc.encode(files[path]!);
    parts.push(...headers(`${folder}/${path}`, body.length, mtime), body, pad(body.length));
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
