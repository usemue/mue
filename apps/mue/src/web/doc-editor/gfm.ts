// The GFM Markdown engine the document editor runs on (ported from its design prototype). One ProseMirror schema, a markdown-it parser and a serializer that give back the stored Markdown
// byte for byte for everything the schema knows: headings, paragraphs (with their soft line breaks), bold, italic,
// strikethrough, inline code, links and autolinks, images, bullet / numbered / task lists, block quotes, callouts as
// GitHub alerts (> [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION]), fenced code with its info string, pipe tables
// (their delimiter row as written), horizontal rules and hard breaks (backslash or two spaces, as written). Anything
// else (raw HTML, footnotes, a quote or list holding a link reference definition or raw HTML, a table row with more
// cells than its header) becomes an uneditable raw node holding the source lines, written back as they were.
//
// It touches no DOM at import, so it runs in `bun test` (test/doc-roundtrip.test.ts) as well as in the page.
//
//   serializeMarkdown(parseMarkdown(text)) === text   for every page (the round-trip test)
//
// markdown-it's tokens and prosemirror-markdown's serializer state are loosely typed (the serializer's `out` and
// `atBlockStart` are not in its declarations), so this file types them as `any`, as the libraries' own code does.
import MarkdownIt from "markdown-it";
import { Schema, type Node as PMNode, type NodeSpec } from "prosemirror-model";
import { defaultMarkdownSerializer, MarkdownParser, MarkdownSerializer, MarkdownSerializerState } from "prosemirror-markdown";
import { tableNodes } from "prosemirror-tables";
import { lineEnding } from "../../domain/doc-pages.ts";

export const CALLOUTS = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] as const;

/**
 * Whether a link target may become a link: http(s), mailto, or relative (a path, `#anchor`, `?query`). Stored Markdown
 * is safe already (markdown-it's validateLink drops `javascript:` and the like); this guards what comes in another way,
 * pasted HTML and the Link field. Browsers drop tabs, newlines and leading controls from a URL, so the scheme is read
 * as they read it.
 */
export function safeHref(href: string): boolean {
  const url = href.replace(/[\u0000-\u0020\u007f]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  return scheme === undefined || ["http", "https", "mailto"].includes(scheme);
}

/**
 * Whether the page loads an image from `src`: this server's own, or one written into the document (`data:`). Another
 * site's address would tell it who reads the page and when, and could carry the page's text away in its query. Read as
 * a browser reads it: `//host`, `/\\host` and a scheme split by a tab are other sites too.
 */
export function ownImage(src: string, here: string = globalThis.location?.origin ?? "http://mue.invalid"): boolean {
  if (!URL.canParse(src, here)) return false;
  const url = new URL(src, here);
  return url.origin === new URL(here).origin || /^data:image\//i.test(url.href);
}

// ---- Schema ----
const tableSpec: Record<string, NodeSpec> = tableNodes({ tableGroup: "block", cellContent: "inline*", cellAttributes: { align: { default: null } } });
tableSpec["table"]!.attrs = { delimRow: { default: null } };
for (const name of ["table_cell", "table_header"]) {
  const base = tableSpec[name]!;
  const toDOM = base.toDOM!;
  base.marks = "_";
  base.toDOM = (node) => {
    const out = toDOM(node) as any;
    if (node.attrs["align"]) out[1] = { ...out[1], style: `text-align: ${node.attrs["align"]}` };
    return out;
  };
}
tableSpec["table"]!.toDOM = () => ["div", { class: "md-table" }, ["table", ["tbody", 0]]];
tableSpec["table"]!.parseDOM = [{ tag: "table" }];

export const schema = new Schema({
  nodes: {
    // leading / trailing: the page's blank lines before its first block and after its last; origin: the parse it came
    // from (see serializeMarkdown).
    // eol: the file's dominant line ending, which blocks written afresh take (a CRLF file stays CRLF).
    doc: { content: "block+", attrs: { leading: { default: "" }, trailing: { default: "\n" }, origin: { default: null }, eol: { default: "\n" } } },
    paragraph: { content: "inline*", group: "block", parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
    heading: {
      attrs: { level: { default: 1 } }, content: "inline*", group: "block", defining: true,
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
      toDOM: (node) => [`h${node.attrs["level"]}`, 0],
    },
    blockquote: { content: "block+", group: "block", defining: true, parseDOM: [{ tag: "blockquote" }], toDOM: () => ["blockquote", 0] },
    callout: {
      attrs: { kind: { default: "NOTE" } }, content: "block+", group: "block", defining: true,
      parseDOM: [{ tag: "aside.callout", getAttrs: (dom) => ({ kind: (dom as HTMLElement).dataset["kind"] || "NOTE" }) }],
      toDOM: (node) => {
        const kind = node.attrs["kind"] as string;
        return ["aside", { class: `callout callout-${kind.toLowerCase()}`, "data-kind": kind, "data-label": kind[0] + kind.slice(1).toLowerCase() }, 0];
      },
    },
    code_block: {
      attrs: { info: { default: "" }, fence: { default: "```" } }, content: "text*", marks: "", group: "block", code: true, defining: true,
      parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
      toDOM: (node) => ["pre", { "data-language": (node.attrs["info"] as string).split(/\s/)[0] || "" }, ["code", 0]],
    },
    horizontal_rule: { attrs: { markup: { default: "---" } }, group: "block", parseDOM: [{ tag: "hr" }], toDOM: () => ["div", { class: "hr" }, ["hr"]] },
    bullet_list: {
      attrs: { bullet: { default: "-" }, tight: { default: true } }, content: "list_item+", group: "block",
      parseDOM: [{ tag: "ul" }], toDOM: (node) => ["ul", { class: node.content.firstChild?.attrs["checked"] != null ? "task-list" : "" }, 0],
    },
    ordered_list: {
      attrs: { order: { default: 1 }, delim: { default: "." }, tight: { default: true } }, content: "list_item+", group: "block",
      parseDOM: [{ tag: "ol" }], toDOM: (node) => ["ol", node.attrs["order"] === 1 ? {} : { start: node.attrs["order"] }, 0],
    },
    list_item: {
      attrs: { checked: { default: null } }, content: "paragraph block*", defining: true,
      parseDOM: [{ tag: "li" }],
      toDOM: (node) => ["li", node.attrs["checked"] == null ? {} : { class: "task", "data-checked": String(node.attrs["checked"]) }, 0],
    },
    raw_block: {
      attrs: { text: { default: "" } }, group: "block", atom: true, selectable: true,
      toDOM: (node) => ["pre", { class: "raw-block", contenteditable: "false" }, node.attrs["text"]],
    },
    ...tableSpec,
    text: { group: "inline" },
    image: {
      inline: true, group: "inline", draggable: true, attrs: { src: {}, alt: { default: null }, title: { default: null }, altSrc: { default: null } },
      parseDOM: [{ tag: "span[data-image-src]", getAttrs: (dom) => ({ src: (dom as HTMLElement).dataset["imageSrc"], title: (dom as HTMLElement).dataset["imageTitle"] ?? null, alt: (dom as HTMLElement).dataset["imageAlt"] ?? null }) },
        { tag: "img[src]", getAttrs: (dom) => ({ src: (dom as HTMLElement).getAttribute("src"), title: (dom as HTMLElement).getAttribute("title"), alt: (dom as HTMLElement).getAttribute("alt") }) }],
      // Another site's image is a link to it (`ownImage`): nothing is fetched until someone opens it.
      toDOM: (node) => {
        const { src, alt, title } = node.attrs as { src: string; alt: string | null; title: string | null };
        if (ownImage(src)) return ["img", { src, alt, title }];
        const label = `Image: ${alt || src}`;
        return ["span", { class: "image-link", "data-image-src": src, "data-image-alt": alt, "data-image-title": title }, safeHref(src) ? ["a", { href: src, title, target: "_blank", rel: "noopener noreferrer" }, label] : label];
      },
    },
    hard_break: { attrs: { markup: { default: "\\" } }, inline: true, group: "inline", selectable: false, parseDOM: [{ tag: "br" }], toDOM: () => ["br"] },
    // A line break inside a paragraph's source: a space to read, a newline to write.
    soft_break: { inline: true, group: "inline", selectable: false, toDOM: () => ["span", { class: "soft-break" }, " "] },
    raw_inline: {
      attrs: { text: { default: "" } }, inline: true, group: "inline", atom: true,
      toDOM: (node) => ["code", { class: "raw-inline", contenteditable: "false" }, node.attrs["text"]],
    },
  },
  marks: {
    em: { attrs: { markup: { default: "*" } }, parseDOM: [{ tag: "em" }, { tag: "i" }], toDOM: () => ["em", 0] },
    strong: { attrs: { markup: { default: "**" } }, parseDOM: [{ tag: "strong" }, { tag: "b" }], toDOM: () => ["strong", 0] },
    strike: { attrs: { markup: { default: "~~" } }, parseDOM: [{ tag: "s" }, { tag: "del" }], toDOM: () => ["s", 0] },
    link: {
      attrs: { href: {}, title: { default: null } }, inclusive: false,
      parseDOM: [{ tag: "a[href]", getAttrs: (dom) => (safeHref((dom as HTMLElement).getAttribute("href") ?? "") ? { href: (dom as HTMLElement).getAttribute("href"), title: (dom as HTMLElement).getAttribute("title") } : false) }],
      toDOM: (mark) => ["a", { href: mark.attrs["href"], title: mark.attrs["title"], rel: "noreferrer" }, 0],
    },
    code: { code: true, excludes: "_", parseDOM: [{ tag: "code" }], toDOM: () => ["code", 0] },
  },
});

// ---- Tokenizer: markdown-it as GFM, plus the editor's own rules ----
const md = new MarkdownIt("commonmark", { html: true }).enable(["table", "strikethrough"]);
const lines = (src: string, [from, to]: [number, number]) => src.split("\n").slice(from, to).join("\n");

// Footnote definitions ([^1]: …, with indented continuation lines) are kept as raw source.
md.block.ruler.before("reference", "footnote_raw", (state: any, startLine: number, endLine: number, silent: boolean) => {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  if (!/^\[\^[^\]\s]+\]:/.test(state.src.slice(start, state.eMarks[startLine]))) return false;
  if (silent) return true;
  let next = startLine + 1;
  while (next < endLine) {
    if (state.isEmpty(next)) {
      if (next + 1 < endLine && state.sCount[next + 1] >= state.blkIndent + 4) { next++; continue; }
      break;
    }
    if (state.sCount[next] < state.blkIndent + 4 && /^\[\^[^\]\s]+\]:/.test(state.src.slice(state.bMarks[next] + state.tShift[next], state.eMarks[next]))) break;
    next++;
  }
  const token = state.push("raw_block", "", 0);
  token.map = [startLine, next];
  token.block = true;
  state.line = next;
  return true;
}, { alt: ["paragraph", "reference"] });

// Footnote references ([^1]) inline are kept as raw source.
md.inline.ruler.before("link", "footnote_ref_raw", (state: any, silent: boolean) => {
  if (state.src.charCodeAt(state.pos) !== 0x5b || state.src.charCodeAt(state.pos + 1) !== 0x5e) return false;
  const m = /^\[\^[^\]\s]+\]/.exec(state.src.slice(state.pos));
  if (!m) return false;
  if (!silent) state.push("raw_inline", "", 0).content = m[0];
  state.pos += m[0].length;
  return true;
});

// Raw blocks take their source lines exactly; hard breaks remember how they were written; task items and callouts
// are recognised; tables remember their delimiter row.
// What the schema cannot hold becomes a raw block, its source kept byte for byte (gate 31 #7, #8): a container (a quote,
// a list) holding a link reference definition, which markdown-it gives no node, so writing the container afresh would
// drop it while another block uses it; and a table with a row of more cells than its header, which markdown-it drops.
const refsMd = new MarkdownIt("commonmark");
/** A line without its containers' markers: quote `>`s, a list item's marker, their indentation (gate 33 #6, #11). */
const unprefix = (l: string) => l.replace(/^(?:\s*>|\s*(?:[-*+]|\d{1,9}[.)])(?=\s))*\s*/, "");
const definesRefs = (source: string): boolean => {
  const env: any = {};
  refsMd.parse(source, env);
  return Object.keys(env.references ?? {}).length > 0;
};
const cells = (row: string) => row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).length;
/** An `&` that would read as the start of an HTML entity. */
const ENTITY_AMP = /&(?=(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);)/gi;
/** Set while `exact` writes a block again with every literal punctuation mark escaped. */
let escapeAll = false;
const tableSurplus = (source: string): boolean => {
  const rows = source.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.trim());
  const head = rows[0] ? cells(rows[0]) : 0;
  return rows.slice(2).some((r) => cells(r) > head);
};
md.core.ruler.push("mue_raw_unheld", (state: any) => {
  const src: string = state.src, toks: any[] = state.tokens;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.level !== 0 || t.nesting !== 1 || !t.map) continue;
    const source = lines(src, t.map);
    let close = i + 1;
    while (close < toks.length && !(toks[close].level === 0 && toks[close].nesting === -1)) close++;
    // A table inside a quote or a list counts too, read without the container's markers (gate 32 #9).
    const nestedSurplus = () => toks.slice(i + 1, close).some((x) => x.type === "table_open" && x.map && tableSurplus(lines(src, x.map).split("\n").map(unprefix).join("\n")));
    // Raw HTML or a footnote inside a container: its source lines carry the container's markers, which writing the
    // container afresh would add again (gate 34 #11).
    const nestedRaw = () => toks.slice(i + 1, close).some((x) => x.type === "html_block" || x.type === "raw_block");
    // A list item whose first block is not a paragraph (`- # Title`): the schema would put an empty paragraph first,
    // and writing it back would move the item's content out of the list (gate 36 #10).
    const itemStartsOtherwise = () => toks.slice(i, close).some((x, j, all) => x.type === "list_item_open" && all[j + 1] && all[j + 1].type !== "paragraph_open" && all[j + 1].type !== "list_item_close");
    const unheld = t.type === "table_open" ? tableSurplus(source) : t.type !== "paragraph_open" && t.type !== "heading_open" && (definesRefs(source) || nestedSurplus() || nestedRaw() || itemStartsOtherwise());
    if (!unheld) continue;
    const raw = new state.Token("raw_block", "", 0);
    raw.block = true;
    raw.map = t.map;
    raw.content = source;
    toks.splice(i, close - i + 1, raw);
  }
});

md.core.ruler.push("mue_gfm", (state: any) => {
  const src: string = state.src, toks: any[] = state.tokens;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "html_block" || t.type === "raw_block") { t.type = "raw_block"; t.content = lines(src, t.map); }
    else if (t.type === "table_open") {
      // As written, without a container's markers: the serializer writes those itself (gate 33 #11).
      const row = src.split("\n")[t.map[0] + 1] ?? "";
      t.meta = { delimRow: t.level > 0 ? unprefix(row) : row };
    } else if (t.type === "inline" && t.children) {
      // Hard breaks, in order: the source line ends with a backslash or with two or more spaces.
      const ends = (t.content as string).split("\n").slice(0, -1).map((l) => (/\\$/.test(l) ? "\\" : /( {2,})$/.exec(l)?.[1]));
      let n = 0;
      for (const c of t.children) if (c.type === "hardbreak") { c.meta = { markup: ends.filter(Boolean)[n++] ?? "\\" }; }
    } else if (t.type === "list_item_open" && toks[i + 1]?.type === "paragraph_open" && toks[i + 2]?.type === "inline") {
      const inline = toks[i + 2];
      const m = /^\[([ xX])\](?: |$)/.exec(inline.content);
      if (m) { t.meta = { checked: m[1] !== " ", mark: m[1] }; strip(inline, m[0].length); }
    } else if (t.type === "blockquote_open" && toks[i + 1]?.type === "paragraph_open" && toks[i + 2]?.type === "inline") {
      const inline = toks[i + 2];
      const m = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/.exec(inline.content);
      if (!m) continue;
      let depth = 0, close = i;
      for (let j = i; j < toks.length; j++) {
        if (toks[j].type === "blockquote_open") depth++;
        else if (toks[j].type === "blockquote_close" && --depth === 0) { close = j; break; }
      }
      t.type = "callout_open"; t.meta = { kind: m[1] };
      toks[close].type = "callout_close";
      strip(inline, m[0].length);
      if (!inline.content) toks.splice(i + 1, 3);
    }
  }
});
/** Drop the first `n` characters of an inline token's source and of its children (text, then a soft break). */
function strip(inline: any, n: number) {
  inline.content = inline.content.slice(n);
  let left = n;
  while (left > 0 && inline.children.length) {
    const c = inline.children[0];
    if (c.type === "text") {
      if (c.content.length <= left) { left -= c.content.length; inline.children.shift(); }
      else { c.content = c.content.slice(left); left = 0; }
    } else if (c.type === "softbreak") { left -= 1; inline.children.shift(); }
    else break;
  }
  while (inline.children[0]?.type === "text" && inline.children[0].content === "") inline.children.shift();
}

/** An image description's plain text, as markdown-it renders it into `alt`. */
const altText = (children: any[]): string => children.map((c) => (c.type === "image" ? altText(c.children ?? []) : c.type === "softbreak" || c.type === "hardbreak" ? "\n" : c.content ?? "")).join("");
const listIsTight = (tokens: any[], i: number) => { while (++i < tokens.length) if (tokens[i].type !== "list_item_open") return tokens[i].hidden; return false; };
const align = (tok: any) => /text-align:\s*(left|center|right)/.exec(tok.attrGet("style") ?? "")?.[1] ?? null;

const parser = new MarkdownParser(schema, md, {
  blockquote: { block: "blockquote" },
  callout: { block: "callout", getAttrs: (tok: any) => ({ kind: tok.meta.kind }) },
  paragraph: { block: "paragraph" },
  list_item: { block: "list_item", getAttrs: (tok: any) => ({ checked: tok.meta?.checked ?? null }) },
  bullet_list: { block: "bullet_list", getAttrs: (tok: any, toks: any[], i: number) => ({ bullet: tok.markup, tight: listIsTight(toks, i) }) },
  ordered_list: { block: "ordered_list", getAttrs: (tok: any, toks: any[], i: number) => ({ order: +(tok.attrGet("start") ?? 1), delim: tok.markup || ".", tight: listIsTight(toks, i) }) },
  heading: { block: "heading", getAttrs: (tok: any) => ({ level: +tok.tag.slice(1) }) },
  code_block: { block: "code_block", noCloseToken: true, getAttrs: () => ({ fence: "" }) },
  fence: { block: "code_block", noCloseToken: true, getAttrs: (tok: any) => ({ info: tok.info, fence: tok.markup }) },
  hr: { node: "horizontal_rule", getAttrs: (tok: any) => ({ markup: tok.markup }) },
  // The alt text is the whole description, as plain text (every child token, not the first: gate 30 #8); its source
  // (`*emphasis*` and all) is kept to be written back as it was.
  image: { node: "image", getAttrs: (tok: any) => ({ src: tok.attrGet("src"), title: tok.attrGet("title") || null, alt: altText(tok.children ?? []) || null, altSrc: tok.content || null }) },
  hardbreak: { node: "hard_break", getAttrs: (tok: any) => ({ markup: tok.meta?.markup ?? "\\" }) },
  softbreak: { node: "soft_break" },
  raw_block: { node: "raw_block", getAttrs: (tok: any) => ({ text: tok.content }) },
  html_inline: { node: "raw_inline", getAttrs: (tok: any) => ({ text: tok.content }) },
  raw_inline: { node: "raw_inline", getAttrs: (tok: any) => ({ text: tok.content }) },
  table: { block: "table", getAttrs: (tok: any) => ({ delimRow: tok.meta?.delimRow ?? null }) },
  thead: { ignore: true },
  tbody: { ignore: true },
  tr: { block: "table_row" },
  th: { block: "table_header", getAttrs: (tok: any) => ({ align: align(tok) }) },
  td: { block: "table_cell", getAttrs: (tok: any) => ({ align: align(tok) }) },
  em: { mark: "em", getAttrs: (tok: any) => ({ markup: tok.markup }) },
  strong: { mark: "strong", getAttrs: (tok: any) => ({ markup: tok.markup }) },
  s: { mark: "strike", getAttrs: (tok: any) => ({ markup: tok.markup }) },
  link: { mark: "link", getAttrs: (tok: any) => ({ href: tok.attrGet("href"), title: tok.attrGet("title") || null }) },
  code_inline: { mark: "code", noCloseToken: true },
});

// ---- Serializer ----
const base = defaultMarkdownSerializer;
/** A table cell's inline content as one line of Markdown (pipes escaped). */
function cellText(state: any, cell: PMNode): string {
  // Its constructor is not in its declarations (the library makes one per serialize call).
  const s: any = new (MarkdownSerializerState as any)(state.nodes, state.marks, state.options);
  s.renderInline(cell);
  return (s.out as string).replace(/\n/g, " ").replace(/\|/g, "\\|");
}
const delimFor = (a: string | null) => (a === "left" ? ":---" : a === "center" ? ":---:" : a === "right" ? "---:" : "---");
/** The alignment a written delimiter row gives each column, to tell whether it still describes the table. */
const delimAligns = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => {
  const t = c.trim();
  return t.startsWith(":") && t.endsWith(":") ? "center" : t.startsWith(":") ? "left" : t.endsWith(":") ? "right" : null;
});

const serializer = new MarkdownSerializer({
  ...base.nodes,
  blockquote: base.nodes["blockquote"]!,
  callout(state: any, node) {
    state.wrapBlock("> ", null, node, () => {
      state.write(`[!${node.attrs["kind"]}]`);
      state.out += "\n";
      state.renderContent(node);
    });
  },
  code_block(state: any, node) {
    if (!node.attrs["fence"]) {
      state.wrapBlock("    ", null, node, () => state.text(node.textContent, false));
      return;
    }
    const fenceAttr = node.attrs["fence"] as string;
    const longest = Math.max(0, ...(node.textContent.match(/`{3,}|~{3,}/g) ?? []).map((s) => s.length));
    const fence = fenceAttr.length > longest ? fenceAttr : fenceAttr[0]!.repeat(longest + 1);
    state.write(fence + node.attrs["info"] + "\n");
    state.text(node.textContent, false);
    if (node.textContent) state.ensureNewLine();
    state.write(fence);
    state.closeBlock(node);
  },
  bullet_list(state: any, node) {
    state.renderList(node, "  ", () => `${node.attrs["bullet"] || "-"} `);
  },
  ordered_list(state: any, node) {
    const start = (node.attrs["order"] as number) ?? 1;
    const maxW = String(start + node.childCount - 1).length;
    const space = state.repeat(" ", maxW + 2);
    state.renderList(node, space, (i: number) => { const n = String(start + i); return state.repeat(" ", maxW - n.length) + n + (node.attrs["delim"] || ".") + " "; });
  },
  list_item(state: any, node) {
    if (node.attrs["checked"] != null) state.write(node.attrs["checked"] ? "[x] " : "[ ] ");
    state.renderContent(node);
  },
  heading(state: any, node) {
    state.write(state.repeat("#", node.attrs["level"]) + (node.childCount ? " " : ""));
    state.renderInline(node, false);
    state.closeBlock(node);
  },
  horizontal_rule(state: any, node) { state.write(node.attrs["markup"] || "---"); state.closeBlock(node); },
  raw_block(state: any, node) { state.text(node.attrs["text"], false); state.closeBlock(node); },
  raw_inline(state: any, node) { state.text(node.attrs["text"], false); },
  // The description's source as it was parsed (gate 30 #8); one set another way is escaped.
  image(state: any, node) {
    const alt = (node.attrs["altSrc"] as string | null) ?? state.esc((node.attrs["alt"] as string | null) || "");
    state.write(`![${alt}](${(node.attrs["src"] as string).replace(/[()]/g, "\\$&")}${node.attrs["title"] ? ` "${(node.attrs["title"] as string).replace(/"/g, '\\"')}"` : ""})`);
  },
  hard_break(state: any, node, parent, index) {
    for (let i = index + 1; i < parent.childCount; i++) if (parent.child(i).type !== node.type) { state.write(`${node.attrs["markup"]}\n`); return; }
  },
  soft_break(state: any) { state.write("\n"); state.atBlockStart = true; },
  // Literal text that reads as an entity (`&copy;`, `&#169;`) has its `&` written as `&amp;`, so it reads back as
  // the same text, never as the character (gate 37 #9).
  // Not in inline code or an autolink, where entities are not read (gate 38 #6). Written again with every ASCII
  // punctuation mark escaped when the plain form would not read back as the same text (`fresh`, gate 38 #7).
  text(state: any, node) {
    const verbatim = node.marks.some((m) => m.type.name === "code") || state.inAutolink;
    const t = verbatim ? node.text! : escapeAll ? node.text!.replace(/[!-/:-@[-`{}~]/g, "\\$&") : node.text!.replace(ENTITY_AMP, "&amp;");
    state.text(t, !state.inAutolink && !escapeAll);
  },
  table(state: any, node) {
    const rows: PMNode[][] = [];
    node.forEach((row) => { const cells: PMNode[] = []; row.forEach((cell) => cells.push(cell)); rows.push(cells); });
    const head = rows[0] ?? [];
    const line = (cells: PMNode[]) => `| ${cells.map((c) => cellText(state, c)).join(" | ")} |`;
    const aligns = head.map((c) => c.attrs["align"] as string | null);
    const written = node.attrs["delimRow"] as string | null;
    const delim = written && JSON.stringify(delimAligns(written)) === JSON.stringify(aligns) ? written : `| ${aligns.map(delimFor).join(" | ")} |`;
    state.write(line(head));
    state.ensureNewLine();
    state.write(delim);
    for (const cells of rows.slice(1)) { state.ensureNewLine(); state.write(line(cells)); }
    state.closeBlock(node);
  },
  table_row() {}, table_cell() {}, table_header() {},
}, {
  em: { open: (_s, m) => m.attrs["markup"], close: (_s, m) => m.attrs["markup"], mixable: true, expelEnclosingWhitespace: true },
  strong: { open: (_s, m) => m.attrs["markup"], close: (_s, m) => m.attrs["markup"], mixable: true, expelEnclosingWhitespace: true },
  strike: { open: (_s, m) => m.attrs["markup"], close: (_s, m) => m.attrs["markup"], mixable: true, expelEnclosingWhitespace: true },
  // A destination's `&` before an entity name is written `&amp;`, so it reads back as the same address (gate 38 #6).
  link: { ...base.marks["link"]!, close: (state: any, mark: any, parent: any, index: number) => (base.marks["link"]!.close as any)(state, { ...mark, attrs: { ...mark.attrs, href: String(mark.attrs["href"]).replace(ENTITY_AMP, "&amp;") } }, parent, index) },
  code: base.marks["code"]!,
}, { hardBreakNodeName: "hard_break", strict: true });

// ---- Exact write-back ----
// A page is written back as it was stored, block for block: every top-level block that is unchanged since the page
// was parsed is written as its own source lines, with the blank lines (and anything markdown-it gives no node, such
// as a link reference definition) that stood before it. Only blocks that were edited, added or moved in from
// elsewhere are serialized afresh, in the canonical GFM above. So opening and saving a page never reformats the
// parts nobody touched, and a save's diff (and a stale-base merge) is only the edited blocks.
// "Unchanged" is the same node object (ProseMirror shares untouched nodes between states) or, after undo, an equal
// node from the parse.
export type Origin = Map<PMNode, { src: string; sep: string }>;
const origins = new Map<number, Origin>();
let nextOrigin = 1;

/** How many parses' sources are kept (the leak test: replaces and closed pages give theirs back). */
export const originCount = () => origins.size;
/** A parse's sources, by node (editor.ts builds the record of a document a minimal apply leaves). */
export const originOf = (doc: PMNode): Origin | undefined => origins.get(doc.attrs["origin"] as number);
/** Keep a record for a document built from pieces of others; returns its origin number. */
export function keepOrigin(record: Origin): number {
  const origin = nextOrigin++;
  origins.set(origin, record);
  return origin;
}

/** Markdown (a page's body, after its front matter) → a ProseMirror document. */
export function parseMarkdown(text: string): PMNode {
  const parsed = parser.parse(text);
  const tokens = md.parse(text, {});
  const eol = lineEnding(text);
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  // A line ends before its line break, `\r\n` or `\n`: a block's source never ends in a stray `\r`.
  const lineEnd = (n: number) => {
    if (n + 1 >= starts.length) return text.length;
    const nl = starts[n + 1]! - 1;
    return text[nl - 1] === "\r" ? nl - 1 : nl;
  };
  const spans = tokens.filter((t) => t.level === 0 && t.block && t.nesting !== -1 && t.map).map((t) => {
    const map = t.map!;
    let last = map[1] - 1;
    while (last > map[0] && !text.slice(starts[last], lineEnd(last)).trim()) last--;
    return [starts[map[0]]!, lineEnd(last)] as const;
  });
  const blocks: PMNode[] = [];
  parsed.forEach((node) => blocks.push(node));
  if (spans.length !== blocks.length || !spans.length) {
    // No block at all (only link reference definitions, say): that source is kept ahead of what is typed (gate 32 #11).
    const trailing = /(\r?\n)*$/.exec(text)![0];
    return schema.node("doc", { leading: spans.length ? "" : text.slice(0, text.length - trailing.length), trailing, origin: null, eol }, parsed.content);
  }
  const record: Origin = new Map();
  blocks.forEach((node, i) => record.set(node, { src: text.slice(spans[i]![0], spans[i]![1]), sep: i ? text.slice(spans[i - 1]![1], spans[i]![0]) : "" }));
  const origin = keepOrigin(record);
  return schema.node("doc", { leading: text.slice(0, spans[0]![0]), trailing: text.slice(spans.at(-1)![1]), origin, eol }, parsed.content);
}

/** Stop keeping a parse's source (a page closed): its document then serializes afresh. */
export function forgetOrigin(doc: PMNode): void {
  origins.delete(doc.attrs["origin"] as number);
}

/** Text written afresh, in the file's line ending. */
const inEol = (text: string, eol: string) => (eol === "\n" ? text : text.replace(/\r?\n/g, eol));
/**
 * Serialized afresh (canonical GFM, no trailing newline), and read back to check it is the same content: when it is
 * not (literal `<tag>`, a heading's last `#`, a line of `---` in a paragraph), written again with every literal ASCII
 * punctuation mark backslash-escaped (gate 38 #7).
 */
function exact(doc: PMNode): string {
  const plain = serializer.serialize(doc);
  if (shape(parser.parse(plain)) === shape(doc)) return plain;
  escapeAll = true;
  let escaped: string;
  try { escaped = serializer.serialize(doc); } finally { escapeAll = false; }
  // Only when escaping is what makes it read back the same (whitespace Markdown cannot hold is not).
  return shape(parser.parse(escaped)) === shape(doc) ? escaped : plain;
}
/** One block, serialized afresh, checked (see `exact`). */
const fresh = (node: PMNode, eol = "\n") => inEol(exact(schema.node("doc", null, [node])), eol);
/** A document's content as a reader sees it: node types, the attributes that change meaning, text and marks. */
const STYLE_ATTRS = new Set(["markup", "delimRow", "altSrc", "bullet", "delim", "tight", "fence", "eol", "leading", "trailing", "origin"]);
function shape(n: PMNode): string {
  const attrs = Object.entries(n.attrs).filter(([k]) => !STYLE_ATTRS.has(k));
  const marksOf = (x: PMNode) => JSON.stringify(x.marks.map((m) => [m.type.name, ...Object.entries(m.attrs).filter(([k]) => !STYLE_ATTRS.has(k))]));
  // Adjacent text with the same marks reads as one run, however it is split into nodes.
  const kids: string[] = [];
  let run: { marks: string; text: string } | null = null;
  const flush = () => { if (run) kids.push(JSON.stringify(["text", run.text, run.marks])); run = null; };
  n.forEach((c) => {
    if (c.isText) {
      const m = marksOf(c);
      if (run && run.marks === m) run.text += c.text;
      else { flush(); run = { marks: m, text: c.text! }; }
    } else { flush(); kids.push(shape(c)); }
  });
  flush();
  // A text block's leading and trailing whitespace is not Markdown's to keep: not a difference.
  if (n.isTextblock && kids.length) {
    const first = JSON.parse(kids[0]!), last = JSON.parse(kids.at(-1)!);
    if (first[0] === "text") kids[0] = JSON.stringify(["text", first[1].replace(/^\s+/, ""), first[2]]);
    if (last[0] === "text") kids[kids.length - 1] = JSON.stringify(["text", JSON.parse(kids.at(-1)!)[1].replace(/\s+$/, ""), last[2]]);
  }
  return JSON.stringify([n.type.name, attrs, kids]);
}

/**
 * A ProseMirror document → Markdown. preserve: false serializes every block afresh (the canonical form). Blocks written
 * afresh take the file's line ending (`eol`); untouched ones keep their bytes.
 */
export function serializeMarkdown(doc: PMNode, { preserve = true } = {}): string {
  const record = preserve ? origins.get(doc.attrs["origin"] as number) : null;
  const leading = doc.attrs["leading"] as string, trailing = doc.attrs["trailing"] as string, eol = (doc.attrs["eol"] as string) || "\n";
  if (!record) {
    const out = inEol(exact(doc), preserve ? eol : "\n");
    if (preserve && leading) return out ? leading + eol + eol + out + (trailing || eol) : leading + trailing;
    return out ? out + (preserve ? trailing || eol : "\n") : preserve ? leading + trailing.replace(/^\r?\n$/, "") : "";
  }
  const used = new Set<{ src: string; sep: string }>();
  const hits: ({ src: string; sep: string } | null)[] = [];
  doc.forEach((node) => {
    let hit = record.get(node) ?? null;
    if (!hit || used.has(hit)) { hit = null; for (const [orig, r] of record) if (!used.has(r) && orig.eq(node)) { hit = r; break; } }
    if (hit) used.add(hit);
    hits.push(hit);
  });
  // A block written afresh in the place of a source block (that block edited) keeps the separator that stood before
  // it: what markdown-it gives no node, a link reference definition another block uses, stays (gate 30 #5). The record
  // is in source order (a parse's, or editor.ts's rebuilt one).
  const entries = [...record.values()];
  // What the separators of deleted source blocks held (a link reference definition another block uses) stays, ahead
  // of the next block kept in place (gate 32 #10).
  const lostBetween = (from: number, to: number) => entries.slice(from, to).filter((e) => !used.has(e)).map((e) => e.sep.trim()).filter(Boolean);
  let out = leading, at = -1, last = -1;
  hits.forEach((hit, i) => {
    const next = entries[at + 1];
    at = hit ? entries.indexOf(hit) : next && !used.has(next) ? at + 1 : -2;
    const sep = hit ? hit.sep : at >= 0 ? entries[at]!.sep : "";
    const lost = at >= 0 ? lostBetween(last + 1, at) : [];
    // The first block written: its own separator (the text before it) is not, so what it held is kept too.
    if (!i && at > 0 && sep.trim()) lost.push(sep.trim());
    if (lost.length) out += (i ? eol + eol : "") + lost.join(eol + eol) + (i ? "" : eol + eol);
    if (i) out += sep || eol + eol;
    out += hit ? hit.src : fresh(doc.child(i), eol);
    if (at >= 0) last = at;
  });
  const tail = lostBetween(last + 1, entries.length);
  if (tail.length) out += eol + eol + tail.join(eol + eol);
  return out + trailing;
}

/** The page's H1–H3, in order, with their positions (for the Outline). */
export function outline(doc: PMNode): { level: number; text: string; pos: number }[] {
  const out: { level: number; text: string; pos: number }[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "heading") { if ((node.attrs["level"] as number) <= 3) out.push({ level: node.attrs["level"] as number, text: node.textContent, pos }); return false; }
    return node.type.name !== "paragraph";
  });
  return out;
}
