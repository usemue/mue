// The parser of configuration files: `yaml`'s `parse` and `parseDocument`, hardened against the texts known to cost far
// more than their size. Any member or claim may send any text to config.validate, and the library alone is quadratic in
// the keys of a map, the errors on a line, `!!omap` and nesting beside an alias, and far worse in aliases and in keys
// that are objects. It is no guarantee for every text. Pure: the server and the browser share it.
import { Composer, Document, isAlias, isCollection, isMap, isPair, isScalar, LineCounter, Parser, YAMLParseError, type CollectionTag, type CST } from "yaml";

/**
 * What a few characters stand for in new configuration: the values aliases name (`*a`), and those channels take from
 * their bases (`extends`) and parents, each counted wherever it is used, by the length of its text. One count for a whole compile,
 * so many small files cost no more than one large one.
 */
export interface Borrowed {
  size: number;
}
const MAX_BORROWED = 4_000_000;
/** What a value counts for beside its text. */
export const VALUE = 8;

export function borrow(from: Borrowed, size: number): void {
  if ((from.size += size) > MAX_BORROWED) throw new Error(`aliases, extends and what channels inherit stand for more than ${MAX_BORROWED / 1e6} MB in all: use fewer, or smaller values`);
}

/** The size of a parsed value, as `borrow` counts it. */
export function sizeOf(v: unknown): number {
  if (typeof v === "string") return VALUE + v.length;
  if (!v || typeof v !== "object") return VALUE;
  return Object.entries(v).reduce((n, [k, x]) => n + (Array.isArray(v) ? 0 : k.length) + sizeOf(x), VALUE);
}

/** The first key that repeats one of its map's, by one lookup per key. Equal as the library has it: by value, and NaN equals nothing. */
function repeatedKey(doc: Document.Parsed): number | null {
  let first: number | null = null;
  const todo: unknown[] = [doc.contents];
  while (todo.length) {
    const node = todo.pop();
    if (isPair(node)) todo.push(node.key, node.value);
    if (!isCollection(node)) continue;
    const seen = new Set<unknown>();
    for (const item of node.items) {
      todo.push(item);
      if (!isMap(node) || !isPair(item) || !isScalar(item.key) || Number.isNaN(item.key.value)) continue;
      const { value, range } = item.key;
      if (seen.has(value)) first = Math.min(first ?? Infinity, range![0]);
      seen.add(value);
    }
  }
  return first;
}

/**
 * Where an error is, and its line there (at a line's start, the line before too). Not the library's own, which copies
 * the whole line: at most 80 characters of it, with no `…` where it is cut and one `^` whatever the error's length.
 */
function placed(error: YAMLParseError, text: string, lines: LineCounter): void {
  const at = error.pos[0], { line, col } = lines.linePos(at);
  const cut = (from: number) => text.slice(from, from + 80).split(/[\r\n]/, 1)[0]!;
  const from = Math.max(at - col + 1, at - 40);
  const before = line > 1 && !text.slice(from, at).trim() ? `${cut(lines.lineStarts[line - 2]!)}\n` : "";
  const shown = before + cut(from);
  error.message += ` at line ${line}, column ${col}${shown.trim() ? `:\n\n${shown}\n${" ".repeat(at - from)}^\n` : ""}`;
}

/** `!!omap` in new configuration, which has none: the library's own looks each key up among all before it as it composes. */
const NO_OMAP: CollectionTag = {
  tag: "tag:yaml.org,2002:omap",
  collection: "seq",
  resolve: (_, onError) => onError("!!omap is not taken in configuration: write a map"),
};

/** The first document of `text`; `fresh`: it is new configuration. Throws at the first error: the library alone makes an object for each, and a hostile file is all errors. */
function compose(text: string, lines: LineCounter, fresh: boolean): Document.Parsed {
  // The first tag of a name is the one used.
  const composer = new Composer({ uniqueKeys: false, ...(fresh ? { customTags: (tags) => [NO_OMAP, ...tags] } : {}) });
  // Private in its types: where it reports the errors of a document, and where it keeps those between them.
  const inside = composer as unknown as { onError: (at: unknown, code: string, message: string, warning?: boolean) => void; errors: YAMLParseError[]; doc: Document.Parsed | null };
  const report = inside.onError;
  inside.onError = (at, code, message, warning) => {
    if (warning) return;
    report(at, code, message);
    throw inside.errors[0]!;
  };
  function* checked(tokens: Iterable<CST.Token>): Generator<CST.Token> {
    for (const token of tokens) {
      yield token; // composed when this resumes
      const error = inside.errors[0] ?? inside.doc?.errors[0];
      if (error) throw error;
    }
  }
  let doc: Document.Parsed | null = null;
  for (const next of composer.compose(checked(new Parser(lines.addNewLine).parse(text)), true, text.length)) {
    if (doc) throw new YAMLParseError([next.range[0], next.range[1]], "MULTIPLE_DOCS", "Source contains multiple documents; please use YAML.parseAllDocuments()");
    doc = next;
  }
  return doc!;
}

/** A document to edit, comments kept. One with an error is empty, and `errors` holds its first one, saying where it is. */
export function parseDocument(text: string, fresh = false): Document.Parsed {
  const lines = new LineCounter();
  let error: unknown, doc: Document.Parsed;
  try {
    doc = compose(text, lines, fresh);
    const repeated = repeatedKey(doc);
    if (repeated !== null) error = new YAMLParseError([repeated, repeated + 1], "DUPLICATE_KEY", "Map keys must be unique");
  } catch (e) {
    error = e;
  }
  if (!error) return doc!;
  if (!(error instanceof YAMLParseError)) throw error;
  placed(error, text, lines);
  doc = new Document(null) as unknown as Document.Parsed;
  doc.errors.push(error);
  return doc;
}

/**
 * How often one anchor's value may stand in a file, itself included, times how often one within it does: the library's
 * own limit, never looser, so that a server from before this one still reads what this accepts.
 */
const MAX_USES = 100;
/**
 * The aliases of one file, one within an aliased value counted again at each use of it: `toJS` looks each up among all
 * of them and all anchors, and a merge key does so again at each use.
 */
const MAX_ALIASES = 1_000;
/** The anchors of one file: a merge key (`<<: *a`, `!!str <<` too) reads its source again, with every such look-up in it. */
const MAX_ANCHORS = 2_000;
/** Lists and maps in one another: where a file has an alias, `toJS` copies the path to each value. The seed's deepest file has 6. */
const MAX_DEPTH = 20;

interface Anchored {
  node: unknown;
  /** Its own text and values, without what aliases in it stand for; null while still inside it. */
  size: number | null;
  /** How often it stands in the file with every alias written out: one inside a value used 5 times is 5 more. */
  uses: number;
  aliases: Anchored[];
  /** The most uses of a value in it, times the `nested` of that one. */
  nested: number;
}

/**
 * Refuses what would make a new file cost far more than its text, before `toJS`: too many anchors or aliases, or
 * aliases for too much; deep nesting; and a key that is an object (a list, a map, a date, binary data), which no
 * configuration has and `toJS` writes out as text, going through every anchor for each.
 */
function checkNew(doc: Document.Parsed, borrowed: Borrowed): void {
  const named = new Map<string, Anchored>(), open: Anchored[] = [], closed: Anchored[] = [];
  let aliases = 0, anchors = 0;
  const tooMany = () => new Error(`the value of one anchor stands more than ${MAX_USES} times in the file, counting the aliases within aliased values: write it out, or share it with extends`);
  const use = (a: Anchored): void => {
    if (++aliases > MAX_ALIASES) throw new Error(`more than ${MAX_ALIASES} aliases in one file`);
    if (++a.uses > MAX_USES) throw tooMany();
    borrow(borrowed, a.size!);
    a.aliases.forEach(use);
  };
  const visit = (node: unknown, depth: number): number => {
    if (isAlias(node)) {
      const to = named.get(node.source);
      if (!to) return 0; // names nothing: `toJS` refuses it
      if (to.size === null) throw new Error(`the alias *${node.source} is inside the value it names`);
      use(to);
      for (const a of open) a.aliases.push(to);
      return 0;
    }
    if (isPair(node)) {
      const key = isAlias(node.key) ? named.get(node.key.source)?.node : node.key;
      if (isCollection(key)) throw new Error("a key of a map is a list or a map: a key is text");
      if (isScalar(key) && key.value !== null && typeof key.value === "object") throw new Error("a key of a map is a date or binary data: a key is text");
      return visit(node.key, depth) + visit(node.value, depth);
    }
    if (!isScalar(node) && !isCollection(node)) return 0;
    if (isCollection(node) && ++depth > MAX_DEPTH) throw new Error(`lists and maps are more than ${MAX_DEPTH} deep in one another`);
    const a: Anchored | null = node.anchor ? { node, size: null, uses: 1, aliases: [], nested: 1 } : null;
    if (a) {
      if (++anchors > MAX_ANCHORS) throw new Error(`more than ${MAX_ANCHORS} anchors in one file`);
      named.set(node.anchor!, a);
      open.push(a);
    }
    let size = VALUE;
    if (isScalar(node)) size += node.source?.length ?? 0;
    else for (const item of node.items) size += visit(item, depth);
    if (a) {
      a.size = size;
      closed.push(open.pop()!);
    }
    return size;
  };
  visit(doc.contents, 0);
  for (const a of closed) {
    for (const b of a.aliases) a.nested = Math.max(a.nested, b.uses * b.nested);
    if (a.uses * a.nested > MAX_USES) throw tooMany();
  }
}

/**
 * The value a file holds; throws its first error. `borrowed`: it is new configuration, read for the compile with that
 * count. Without, it was accepted before, here or by a server with the library's limits, and is read whatever it holds.
 */
export function parse(text: string, borrowed?: Borrowed): unknown {
  const doc = parseDocument(text, !!borrowed);
  if (doc.errors[0]) throw doc.errors[0];
  if (borrowed) checkNew(doc, borrowed);
  // The library counts an anchor's uses by searching the whole document for each alias within it.
  return doc.toJS({ maxAliasCount: -1 });
}
