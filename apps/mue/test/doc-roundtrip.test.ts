// The document editor's round trip (ported from the playground proposal's tools/check-docs-roundtrip.mjs): every
// Markdown page, parsed by the editor's GFM engine (src/web/doc-editor/gfm.ts) and serialized again, gives back the
// stored text byte for byte, so opening and saving a page without edits writes no change. Over the page bodies (the
// Markdown after the front matter):
//   exact      every Markdown file in this app (its docs, seed, skill, examples and test fixtures): parse, then
//              serialize (unchanged blocks are written back as their source lines) === the stored body
//   canonical  test/fixtures/doc-pages (the proposal's sample pages, written in the editor's canonical GFM), every
//              block serialized afresh with no source to fall back on === the stored body
//   edit       one paragraph edited in the editor's document: only that paragraph's lines change
// plus the constructs those files may not use: raw HTML, footnotes, callout kinds, hard breaks and an aligned table.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { TagParseRule } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { joinFront, splitFront } from "../src/domain/doc-pages.ts";
import { COMMANDS, minimalApply, pageState } from "../src/web/doc-editor/editor.ts";
import { forgetOrigin, originCount, ownImage, parseMarkdown, safeHref, schema, serializeMarkdown } from "../src/web/doc-editor/gfm.ts";

const root = join(import.meta.dir, "..");
// The body region, by the one splitter the session uses (I9).
const body = (text: string) => splitFront(text).body;
function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) return [];
    const p = join(dir, e.name);
    return e.isDirectory() ? markdownFiles(p) : e.name.endsWith(".md") ? [p] : [];
  });
}
const own = join(root, "test/fixtures/doc-pages");
const pages = markdownFiles(root).map((p) => ({ where: relative(root, p), text: body(readFileSync(p, "utf8")), canonical: p.startsWith(own) }));

const EXTRA: [string, string, string][] = [
  ["raw HTML block", "Before.\n\n<details>\n<summary>More</summary>\n\nHidden *text*.\n</details>\n\nAfter.\n", "raw_block"],
  ["footnote", "A claim.[^1]\n\n[^1]: The source,\n    with a second line.\n", "raw_block"],
  ["inline HTML", "Press <kbd>Ctrl</kbd>+<kbd>S</kbd> to save.\n", "raw_inline"],
  ["callout kinds", "> [!TIP]\n> One.\n\n> [!IMPORTANT]\n> Two.\n\n> [!CAUTION]\n> Three.\n", "callout"],
  ["hard breaks", "Line one\\\nline two  \nline three\n", "hard_break"],
  ["aligned table", "| a | b | c |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |\n", "table"],
];
for (const [name, text] of EXTRA) pages.push({ where: `(${name})`, text, canonical: false });
// Every page again as a CRLF file (I9): the exact round trip holds for it too.
const crlf = pages.filter((p) => !p.canonical).map((p) => ({ where: `${p.where} (CRLF)`, text: p.text.replace(/\r?\n/g, "\r\n"), canonical: false }));
pages.push(...crlf);

const firstDiff = (a: string, b: string) => {
  const x = a.split("\n"), y = b.split("\n");
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return `line ${i + 1}: ${JSON.stringify(x[i])} → ${JSON.stringify(y[i])}`;
  return "";
};

describe("the editor's Markdown round trip", () => {
  test("covers this app's Markdown files, the proposal's sample pages and CRLF copies", () => {
    expect(pages.filter((p) => p.canonical).length).toBeGreaterThanOrEqual(25);
    expect(pages.length).toBeGreaterThan(60);
    expect(crlf.length).toBeGreaterThan(30);
  });

  test("each extra construct parses to its node", () => {
    for (const [name, text, type] of EXTRA) {
      let has = false;
      parseMarkdown(text).descendants((n) => { if (n.type.name === type) has = true; });
      expect([name, has]).toEqual([name, true]);
    }
  });

  test("exact: parse then serialize gives back every page", () => {
    const failed = pages.flatMap((p) => { const out = serializeMarkdown(parseMarkdown(p.text)); return out === p.text ? [] : [`${p.where} ${firstDiff(p.text, out)}`]; });
    expect(failed).toEqual([]);
  });

  test("canonical: the sample pages serialize afresh to themselves", () => {
    const failed = pages.filter((p) => p.canonical).flatMap((p) => { const out = serializeMarkdown(parseMarkdown(p.text), { preserve: false }); return out === p.text ? [] : [`${p.where} ${firstDiff(p.text, out)}`]; });
    expect(failed).toEqual([]);
  });

  test("edit: one edited paragraph changes only its own lines", () => {
    let edits = 0;
    const failed = pages.flatMap((p) => {
      const doc = parseMarkdown(p.text);
      let index = -1;
      doc.forEach((node, _, i) => { if (index < 0 && node.type.name === "paragraph" && node.textContent) index = i; });
      if (index < 0) return [];
      edits++;
      const para = doc.child(index);
      const edited = doc.copy(doc.content.replaceChild(index, para.copy(para.content.addToEnd(schema.text(" Edited.")))));
      const after = serializeMarkdown(edited);
      // A CRLF file stays CRLF: the edited block is written with the file's line ending.
      if (p.text.includes("\r\n") && after.replace(/\r\n/g, "").includes("\n")) return [`${p.where} wrote LF into a CRLF file`];
      const a = p.text.split("\n"), b = after.split("\n");
      const diff = b.map((line, i) => (line !== a[i] ? i : -1)).filter((i) => i >= 0);
      const contiguous = diff.every((d, i) => !i || d === diff[i - 1]! + 1);
      return a.length === b.length && diff.length && contiguous && b[diff.at(-1)!]!.replace(/\r$/, "").endsWith(" Edited.") ? [] : [`${p.where} ${firstDiff(p.text, after)}`];
    });
    expect(failed).toEqual([]);
    expect(edits).toBeGreaterThan(40);
  });
});

test("a link is http(s), mailto or relative: javascript: and the like are refused in the Link field and in pasted HTML", () => {
  for (const ok of ["https://example.com/a", "http://x", "mailto:robin@example.com", "/docs?path=a.md", "#goals", "rollout.md", "../x.md", "?q=1", ""]) expect([ok, safeHref(ok)]).toEqual([ok, true]);
  for (const bad of ["javascript:alert(1)", "JavaScript:alert(1)", " javascript:x", "java\tscript:x", "\u0001javascript:x", "vbscript:x", "data:text/html,x", "file:///etc/passwd"]) expect([bad, safeHref(bad)]).toEqual([bad, false]);
  // The Link field's command: refused, the text stays unlinked.
  const doc = parseMarkdown("Some words.\n");
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 1, 5) });
  let next = state;
  expect(COMMANDS["link"]!("javascript:alert(1)")(state, (tr) => { next = state.apply(tr); })).toBe(false);
  expect(COMMANDS["link"]!("https://example.com")(state, (tr) => { next = state.apply(tr); })).toBe(true);
  expect(serializeMarkdown(next.doc)).toBe("[Some](https://example.com) words.\n");
  // Pasted HTML: the link mark's parse rule drops an unsafe href.
  const rule = schema.marks["link"]!.spec.parseDOM![0] as TagParseRule;
  const a = (href: string) => ({ getAttribute: (k: string) => (k === "href" ? href : null) }) as unknown as HTMLElement;
  expect(rule.getAttrs!(a("javascript:alert(1)"))).toBe(false);
  expect(rule.getAttrs!(a("https://example.com"))).toEqual({ href: "https://example.com", title: null });
});

describe("applying the session's text (minimalApply)", () => {
  const text = "# Title\n\nFirst paragraph.\n\nSecond paragraph, where the caret is.\n\n- a\n- b\n\nLast *one*.\n";
  const caretIn = (doc: ReturnType<typeof parseMarkdown>, words: string) => {
    let at = -1;
    doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text!.includes(words)) at = pos + n.text!.indexOf(words); });
    return at;
  };

  test("a merge landing elsewhere replaces only its blocks; the caret and selection stay on their words", () => {
    const doc = parseMarkdown(text);
    const from = caretIn(doc, "where"), to = from + "where the caret".length;
    const st = EditorState.create({ schema, doc, selection: TextSelection.create(doc, from, to) });
    const merged = text.replace("First paragraph.", "First paragraph, edited by Maya,\nover two lines.").replace("Last *one*.", "Last _one_ (theirs).");
    const tr = minimalApply(st, merged);
    const next = st.apply(tr);
    expect(serializeMarkdown(next.doc)).toBe(merged);
    expect(next.doc.textBetween(next.selection.from, next.selection.to)).toBe("where the caret");
    // The untouched blocks are the same node objects (the view redraws nothing there), and keep their bytes.
    expect(next.doc.child(0)).toBe(st.doc.child(0));
    expect(next.doc.child(2)).toBe(st.doc.child(2));
    expect(next.doc.child(3)).toBe(st.doc.child(3));
    expect(tr.getMeta("addToHistory")).toBe(false);
  });

  test("untouched blocks keep their source bytes, written in a non-canonical way", () => {
    const odd = "Title\n=====\n\n*  loose   bullet\n\nKeep   these   spaces.\n";
    const st = EditorState.create({ schema, doc: parseMarkdown(odd) });
    const next = st.apply(minimalApply(st, odd.replace("Keep", "Kept")));
    expect(serializeMarkdown(next.doc)).toBe(odd.replace("Keep", "Kept"));
    expect(serializeMarkdown(next.doc).startsWith("Title\n=====\n\n*  loose   bullet\n")).toBe(true);
  });

  test("a CRLF file stays CRLF through an apply and an edit", () => {
    const c = text.replace(/\n/g, "\r\n");
    const st = EditorState.create({ schema, doc: parseMarkdown(c) });
    const next = st.apply(minimalApply(st, c.replace("Second", "2nd")));
    expect(serializeMarkdown(next.doc)).toBe(c.replace("Second", "2nd"));
    const typed = next.apply(next.tr.insertText(" More.", caretIn(next.doc, "paragraph.") + "paragraph.".length));
    expect(serializeMarkdown(typed.doc)).toBe(c.replace("First paragraph.", "First paragraph. More.").replace("Second", "2nd"));
  });

  test("origins do not grow across applies (health-gfm-origin-leak)", () => {
    let st = EditorState.create({ schema, doc: parseMarkdown(text) });
    const before = originCount();
    for (let i = 0; i < 50; i++) st = st.apply(minimalApply(st, text.replace("First", `First ${i}`)));
    expect(originCount()).toBe(before);
    forgetOrigin(st.doc);
    expect(originCount()).toBe(before - 1);
  });
});

describe("gate round 30", () => {
  const endOf = (doc: ReturnType<typeof parseMarkdown>, words: string) => {
    let at = -1;
    doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text!.includes(words)) at = pos + n.text!.indexOf(words) + words.length; });
    return at;
  };

  test("#5: typing in a paragraph keeps a link reference definition that stood before it, used by another paragraph", () => {
    const text = "See [plan][p].\n\n[p]: /plan\n\nNotes.\n";
    const st = EditorState.create({ schema, doc: parseMarkdown(text) });
    const typed = st.apply(st.tr.insertText("!", endOf(st.doc, "Notes.")));
    expect(serializeMarkdown(typed.doc)).toBe("See [plan][p].\n\n[p]: /plan\n\nNotes.!\n");
  });

  test("#8: editing beside an image keeps its whole description, emphasis and all", () => {
    const text = "See ![map of *the old town* and station](map.png) here.\n";
    const doc = parseMarkdown(text);
    const alts: string[] = [];
    doc.descendants((n) => { if (n.type.name === "image") alts.push(n.attrs["alt"] as string); });
    expect(alts).toEqual(["map of the old town and station"]);
    const st = EditorState.create({ schema, doc });
    const typed = st.apply(st.tr.insertText("!", endOf(st.doc, "here.")));
    expect(serializeMarkdown(typed.doc)).toBe("See ![map of *the old town* and station](map.png) here.!\n");
  });
});

describe("gate round 31", () => {
  const endOf = (doc: ReturnType<typeof parseMarkdown>, words: string) => {
    let at = -1;
    doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text!.includes(words)) at = pos + n.text!.indexOf(words) + words.length; });
    return at;
  };
  const linkOf = (doc: ReturnType<typeof parseMarkdown>, words: string) => {
    const hrefs: string[] = [];
    doc.descendants((n) => { const m = n.isText && n.text === words ? n.marks.find((x) => x.type.name === "link") : undefined; if (m) hrefs.push(m.attrs["href"] as string); });
    return hrefs[0] ?? null;
  };

  test("#7: a quote holding a link reference definition another paragraph uses is kept as written, and the link still resolves", () => {
    const text = "See [plan][p].\n\n> [p]: /plan\n>\n> Notes.\n";
    const doc = parseMarkdown(text);
    expect(doc.child(1).type.name).toBe("raw_block");
    const st = EditorState.create({ schema, doc });
    // Typing in the other paragraph: the quote, definition and all, keeps its bytes.
    const typed = st.apply(st.tr.insertText(" Soon", endOf(st.doc, "plan")));
    const out = serializeMarkdown(typed.doc);
    expect(out.endsWith("\n\n> [p]: /plan\n>\n> Notes.\n")).toBe(true);
    expect(linkOf(parseMarkdown(out), "plan")).toBe("/plan");
  });

  test("#8: a table with a row of more cells than its header is kept as written; editing elsewhere leaves it byte for byte", () => {
    const table = "| First | Second |\n| --- | --- |\n| First | Second | Extra notes |\n";
    const text = `Intro.\n\n${table}`;
    const doc = parseMarkdown(text);
    expect(doc.child(1).type.name).toBe("raw_block");
    const st = EditorState.create({ schema, doc });
    const typed = st.apply(st.tr.insertText("!", endOf(st.doc, "Intro.")));
    expect(serializeMarkdown(typed.doc)).toBe(`Intro.!\n\n${table}`);
    // A table whose rows fit its header stays an editable table.
    expect(parseMarkdown("| A | B |\n| --- | --- |\n| 1 | 2 |\n").child(0).type.name).toBe("table");
  });
});

describe("gate round 32", () => {
  const textNode = (doc: ReturnType<typeof parseMarkdown>, words: string) => {
    let at = -1;
    doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text!.includes(words)) at = pos + n.text!.indexOf(words); });
    return at;
  };
  const hrefs = (doc: ReturnType<typeof parseMarkdown>) => {
    const out: string[] = [];
    doc.descendants((n) => { const m = n.isText ? n.marks.find((x) => x.type.name === "link") : undefined; if (m) out.push(m.attrs["href"] as string); });
    return out;
  };

  test("#9: a table with a surplus cell inside a quote keeps the quote as written", () => {
    const text = "Intro.\n\n> | A | B |\n> | --- | --- |\n> | 1 | 2 | SURPLUS |\n";
    const doc = parseMarkdown(text);
    expect(doc.child(1).type.name).toBe("raw_block");
    const st = EditorState.create({ schema, doc });
    const typed = st.apply(st.tr.insertText("!", textNode(st.doc, "Intro.") + "Intro.".length));
    expect(serializeMarkdown(typed.doc)).toBe(text.replace("Intro.", "Intro.!"));
  });

  test("#10: deleting the paragraph a link reference definition stood before keeps the definition for the others", () => {
    const text = "See [ref].\n\n[ref]: /important\n\nMiddle.\n\nAnd [ref] again.\n";
    const st = EditorState.create({ schema, doc: parseMarkdown(text) });
    const mid = st.doc.child(1);
    let from = 0;
    st.doc.forEach((n, pos) => { if (n === mid) from = pos; });
    const out = serializeMarkdown(st.apply(st.tr.delete(from, from + mid.nodeSize)).doc);
    expect(out).toBe("See [ref].\n\n[ref]: /important\n\nAnd [ref] again.\n");
    expect(hrefs(parseMarkdown(out))).toEqual(["/important", "/important"]);
    // The first block deleted: the definition before the next one stays too.
    const first = "Gone.\n\n[ref]: /important\n\nUses [ref].\n";
    const s1 = EditorState.create({ schema, doc: parseMarkdown(first) });
    expect(hrefs(parseMarkdown(serializeMarkdown(s1.apply(s1.tr.delete(0, s1.doc.child(0).nodeSize)).doc)))).toEqual(["/important"]);
  });

  test("#11: typing into a page of only link reference definitions keeps them", () => {
    const text = "[ref]: https://example.org/important\n";
    const st = EditorState.create({ schema, doc: parseMarkdown(text) });
    expect(serializeMarkdown(st.doc)).toBe(text);
    const typed = st.apply(st.tr.insertText("See [ref]", 1));
    const out = serializeMarkdown(typed.doc);
    expect(out.startsWith("[ref]: https://example.org/important\n\n")).toBe(true);
    expect(out).toContain("See");
  });
});

describe("gate round 33", () => {
  const at = (doc: ReturnType<typeof parseMarkdown>, words: string) => {
    let p = -1;
    doc.descendants((n, pos) => { if (p < 0 && n.isText && n.text!.includes(words)) p = pos + n.text!.indexOf(words) + words.length; });
    return p;
  };
  const hasTable = (doc: ReturnType<typeof parseMarkdown>) => { let t = false; doc.descendants((n) => { if (n.type.name === "table") t = true; }); return t; };

  test("#6: a table in a list item with a surplus cell keeps the item as written", () => {
    const text = "- | A | B |\n  | --- | --- |\n  | V | W | EXTRA |\n";
    const doc = parseMarkdown(text);
    expect(doc.child(0).type.name).toBe("raw_block");
    expect(serializeMarkdown(doc)).toBe(text);
  });

  test("#11: editing a cell of a quoted table keeps it a table inside the quote", () => {
    const text = "> A | B\n> --- | ---\n> V | W\n";
    const st = EditorState.create({ schema, doc: parseMarkdown(text) });
    expect(hasTable(st.doc)).toBe(true);
    const out = serializeMarkdown(st.apply(st.tr.insertText("!", at(st.doc, "V"))).doc);
    expect(out).not.toContain("> >");
    const back = parseMarkdown(out);
    expect([back.child(0).type.name, hasTable(back)]).toEqual(["blockquote", true]);
  });
});

describe("option B (after gate round 34) and gate round 34", () => {
  test("rule 5: joinFront starts a body on its own line after a closing --- with no line break, in the file's line ending", () => {
    expect(joinFront("---\ntitle: T\n---", "Body.\n")).toBe("---\ntitle: T\n---\nBody.\n");
    expect(joinFront("---\r\ntitle: T\r\n---", "Body.\r\n")).toBe("---\r\ntitle: T\r\n---\r\nBody.\r\n");
    expect(joinFront("---\ntitle: T\n---\n", "Body.\n")).toBe("---\ntitle: T\n---\nBody.\n");
    expect([joinFront("", "Body.\n"), joinFront("---\ntitle: T\n---", "")]).toEqual(["Body.\n", "---\ntitle: T\n---"]);
  });

  test("#11: a quote holding raw HTML is kept as written: editing beside it never re-quotes the HTML", () => {
    const text = "> Intro.\n>\n> <div>KEEP</div>\n\nAfter.\n";
    const doc = parseMarkdown(text);
    expect(doc.child(0).type.name).toBe("raw_block");
    const st = EditorState.create({ schema, doc });
    let at = -1;
    st.doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text!.includes("After.")) at = pos + "After.".length; });
    expect(serializeMarkdown(st.apply(st.tr.insertText("!", at)).doc)).toBe(text.replace("After.", "After.!"));
  });
});

describe("gate round 36", () => {
  test("#10: a list item whose first block is a heading is kept as written: editing elsewhere never moves its content out", () => {
    const text = "- # Title\n\n  Text.\n\nAfter.\n";
    const doc = parseMarkdown(text);
    expect(doc.child(0).type.name).toBe("raw_block");
    const st = EditorState.create({ schema, doc });
    let at = -1;
    st.doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text!.includes("After.")) at = pos + "After.".length; });
    expect(serializeMarkdown(st.apply(st.tr.insertText("!", at)).doc)).toBe(text.replace("After.", "After.!"));
  });
});

describe("gate round 37", () => {
  test("#9: literal text that reads as an entity is written back so it reads the same; inline code is left as is", () => {
    const text = "Text &amp;copy; and `&copy;`.\n";
    const st = EditorState.create({ schema, doc: parseMarkdown(text) });
    let at = -1;
    st.doc.descendants((n, pos) => { if (n.isText && n.text!.endsWith(".")) at = pos + n.text!.length; });
    const out = serializeMarkdown(st.apply(st.tr.insertText(" next", at)).doc);
    expect(out).toBe("Text &amp;copy; and `&copy;`. next\n");
    expect(parseMarkdown(out).textContent).toBe("Text &copy; and &copy;. next");
  });
});

describe("gate round 38", () => {
  const typeAtStart = (text: string, words: string) => {
    const st = EditorState.create({ schema, doc: parseMarkdown(text) });
    let at = -1;
    st.doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text!.includes(words)) at = pos + n.text!.indexOf(words); });
    const next = st.apply(st.tr.insertText("New ", at));
    return { out: serializeMarkdown(next.doc), edited: next.doc };
  };
  const visible = (doc: ReturnType<typeof parseMarkdown>) => doc.textContent;

  test("#6: link and autolink addresses with entity-like text read back the same after an edit beside them", () => {
    for (const text of ["See [here](https://sample.test/?a=&amp;copy;) now.\n", "See <https://sample.test/?a=&copy;> now.\n"]) {
      const { out, edited } = typeAtStart(text, "See");
      const hrefs = (d: ReturnType<typeof parseMarkdown>) => { const h: string[] = []; d.descendants((n) => { const m = n.marks.find((x) => x.type.name === "link"); if (m) h.push(m.attrs["href"] as string); }); return h; };
      expect([text, hrefs(parseMarkdown(out))]).toEqual([text, hrefs(edited)]);
    }
  });

  test("#7: literal text that would read as syntax (a tag, a heading's last #, a line of ---) reads back the same after an edit", () => {
    for (const [text, words] of [["See &lt;label&gt; here.\n", "See"], ["# Version \\#\n", "Version"], ["Line one\n\\---\n", "Line"]] as const) {
      const { out, edited } = typeAtStart(text, words);
      const back = parseMarkdown(out);
      expect([text, back.child(0).type.name, visible(back)]).toEqual([text, edited.child(0).type.name, visible(edited)]);
    }
  });
});

test("a paragraph typed with a leading space is written plainly: whitespace Markdown cannot hold never triggers escaping", () => {
  const st = EditorState.create({ schema, doc: parseMarkdown("") });
  const typed = st.apply(st.tr.insertText(" Typed at once.", 1));
  expect(serializeMarkdown(typed.doc).trim()).toBe("Typed at once.");
});

// PR #261 fix round 2, #1: a page visited, left, changed by a live read and visited again shows the new text. The
// editor's `load` takes its state from pageState, tested here without a DOM (`load` below stands in for it; the browser
// suite's R2-1 rows drive the real one); a kept state that says older text was shown, and the next keystroke saved it
// over the read with no conflict.
describe("pageState: a kept page state is brought to the session's text on every visit", () => {
  const create = (md: string) => EditorState.create({ schema, doc: parseMarkdown(md) });
  const states = new Map<string, EditorState>();
  const load = (path: string, md: string) => { states.set(path, pageState(states.get(path), md, create)); return states.get(path)!; };

  test("load(A, x), load(B, y), load(A, x') shows x' on A", () => {
    const x = "# One\n\nFirst line.\n", x2 = "# One\n\nFirst line.\n\nREMOTE-MUST-SURVIVE\n";
    load("A", x);
    load("B", "# Two\n");
    expect(serializeMarkdown(load("A", x2).doc)).toBe(x2);
    expect(serializeMarkdown(states.get("B")!.doc)).toBe("# Two\n");
  });

  test("the unchanged case keeps the very state (selection, undo); a change keeps the caret in an untouched block", () => {
    const md = "First.\n\nSecond.\n";
    const kept = create(md);
    const at = kept.apply(kept.tr.setSelection(TextSelection.create(kept.doc, 3)));
    expect(pageState(at, md, create)).toBe(at);
    const next = pageState(at, md + "\nThird.\n", create);
    expect(serializeMarkdown(next.doc)).toBe(md + "\nThird.\n");
    expect(next.selection.from).toBe(3);
  });
});

describe("images from other sites", () => {
  const here = "https://mue.example.com";

  test("only this server's images and those written into the page load", () => {
    for (const src of ["/v1/files/fl_1", "fl_1.png", `${here}/v1/files/fl_1`, "data:image/png;base64,AA"]) expect([src, ownImage(src, here)]).toEqual([src, true]);
    for (const src of ["https://evil.example/x.png?q=1", "//evil.example/x.png", "/\\evil.example/x.png", "ht\ttps://evil.example/x.png", "http://mue.example.com/x.png", "data:text/html,x", "javascript:alert(1)", "blob:https://evil.example/1", "http://["]) {
      expect([src, ownImage(src, here)]).toEqual([src, false]);
    }
  });

  test("one shows as a link, and its Markdown stays as it was", () => {
    const md = "See ![a chart](https://evil.example/x.png \"T\") and ![own](/v1/files/fl_1).\n";
    const doc = parseMarkdown(md);
    const shown: unknown[] = [];
    doc.descendants((n) => void (n.type.name === "image" && shown.push(schema.nodes["image"]!.spec.toDOM!(n))));
    expect(JSON.stringify(shown[0])).not.toContain('"img"');
    expect(shown[0]).toEqual(["span", { class: "image-link", "data-image-src": "https://evil.example/x.png", "data-image-alt": "a chart", "data-image-title": "T" },
      ["a", { href: "https://evil.example/x.png", title: "T", target: "_blank", rel: "noopener noreferrer" }, "Image: a chart"]]);
    expect(shown[1]).toEqual(["img", { src: "/v1/files/fl_1", alt: "own", title: null }]);
    expect(serializeMarkdown(doc)).toBe(md);
  });
});
