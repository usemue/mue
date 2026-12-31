// Edits to configuration YAML that keep comments and untouched keys, and the relative channel references the
// hand-written files use. Pure: the server (channel moves) and the browser (channel edits) share them.
import type { Document } from "yaml";
import { parseDocument } from "./config-yaml.ts";

export function edit(source: string, fn: (doc: Document) => void, format?: { lineWidth: number }): string {
  const doc = parseDocument(source);
  if (doc.errors.length) throw new Error("This channel file has YAML errors. Fix it in Configuration first.");
  fn(doc);
  return doc.toString(format);
}

/** Channel files pad flow maps (`{ a: 1 }`) but not flow lists (`[a, b]`); the serializer pads both. Un-pad
 *  one-line lists of plain values, never inside a block scalar (prompt or body text). */
export function unpadLists(text: string): string {
  let block = -1;
  return text.split("\n").map((line) => {
    const indent = line.search(/\S/);
    if (block >= 0 && (indent < 0 || indent > block)) return line;
    block = /[:-]\s*[|>][-+0-9]*\s*(#.*)?$/.test(line) ? indent : -1;
    return line.replace(/^(\s*(?:- )?[\w.-]+: )\[ ([^[\]{}]*) \](\s*(#.*)?)$/, "$1[$2]$3");
  }).join("\n");
}

/** A channel reference from one channel path to another, relative like the hand-written ones ("../review"). */
export function relativeChannel(from: string, to: string): string {
  if (from === to) return ".";
  const a = from.split("/"), b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const ups = a.length - i;
  return `${ups ? "../".repeat(ups) : "./"}${b.slice(i).join("/")}`.replace(/\/$/, "");
}
