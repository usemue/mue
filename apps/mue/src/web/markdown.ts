// A small, escaping Markdown renderer: fences, inline code, bold, italics, links, lists, headings, tables.
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Inline tokens, matched on the raw text in one pass (leftmost first), so emitted HTML is never parsed again.
const U = String.raw`[^\s<>"()]`;

const TOKEN = new RegExp(
  [
    "`([^`]+)`", // 1 code
    String.raw`\*\*([^*]+)\*\*`, // 2 bold
    String.raw`\*([^*\s][^*]*)\*`, // 3 italics
    String.raw`\[([^[\]]+)\]\((https?:\/\/${U}*(?:\(${U}*\)${U}*)*)\)`, // 4 label (stops at the next "[", so linear), 5 href
    String.raw`(?<=^|[\s(])(https?:\/\/(?:[^\s<>"\x60*]|\*(?!\*))+)`, // 6 bare URL, ending before a code span or "**"
    String.raw`(?<=^|[\s(])@([a-z0-9][a-z0-9-]*)`, // 7 mention
    String.raw`\b(th_[0-9a-z]{26})\b`, // 8 thread
  ].join("|"),
  "g",
);

const anchor = (href: string, text: string) => `<a href="${esc(href)}" target="_blank" rel="noreferrer">${text}</a>`;

// Sentence punctuation, "*", "_" and an unmatched ")" after a bare URL are not part of it; one pass, linear.
function trimUrl(url: string): string {
  let opens = 0;
  let closes = 0;

  for (const c of url) {
    if (c === "(") {
      opens++;
    } else if (c === ")") {
      closes++;
    }
  }

  let end = url.length;

  while (end > 0) {
    const c = url.charAt(end - 1);

    if (c === ")" && closes > opens) {
      closes--;
    } else if (!".,;:!?'*_".includes(c)) {
      break;
    }

    end--;
  }

  return url.slice(0, end);
}

// One token's HTML and how much of the source it used; inside a link label, links stay plain text.
function token(m: RegExpExecArray, links: boolean): [string, number] {
  const [raw, code, bold, em, label, href = "", url, mention, thread] = m;

  if (code !== undefined) {
    return [`<code>${esc(code)}</code>`, raw.length];
  }

  if (bold !== undefined || em !== undefined) {
    const tag = bold === undefined ? "em" : "strong";

    return [`<${tag}>${inline(bold ?? em ?? "", links)}</${tag}>`, raw.length];
  }

  if (mention !== undefined) {
    return [`<span class="mention">@${mention}</span>`, raw.length];
  }

  if (!links) {
    return [esc(raw), raw.length];
  }

  if (label !== undefined) {
    return [anchor(href, inline(label, false)), raw.length];
  }

  if (url === undefined) {
    return [`<a href="/t/${thread}">${thread}</a>`, raw.length];
  }

  const kept = trimUrl(url);

  return [anchor(kept, esc(kept)), kept.length];
}

function inline(s: string, links = true): string {
  const re = new RegExp(TOKEN);
  let out = "";
  let at = 0;

  for (let m = re.exec(s); m; m = re.exec(s)) {
    const [html, used] = token(m, links);

    out += esc(s.slice(at, m.index)) + html;
    at = re.lastIndex = m.index + used;
  }

  return out + esc(s.slice(at));
}

// Trimmed first: a pattern that also skips the blanks tries every split of a long run of them.
const isRow = (line: string): boolean => /^\|.*\|$/.test(line.trim());
const cells = (row: string): string[] => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

export function markdown(src: string): string {
  const out: string[] = [];
  const lines = src.replace(/\r/g, "").split("\n");
  let list: "ul" | "ol" | null = null;
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // A fence opens on a line of three or more backticks and an optional info string with no backtick (`c++`, `ts
    // title="a.ts"`; its first word names it), and closes only on a line of at least as many backticks (CommonMark): a
    // shorter run inside, such as a mail's own ``` line, stays inside (`fenceUntrusted` makes its fence longer than any
    // run in the text).
    const fence = /^(`{3,})([^`]*)$/.exec(line);
    if (fence) {
      close();
      const body: string[] = [];
      const closer = new RegExp(`^\`{${fence[1]!.length},}\\s*$`);
      while (++i < lines.length && !closer.test(lines[i]!)) body.push(lines[i]!);
      out.push(`<pre class="${fence[2]!.trim().split(/\s/)[0] === "untrusted" ? "untrusted" : ""}"><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    // A GFM table: a header row, a separator row (| --- | :-: |), then body rows.
    if (isRow(line) && cells(lines[i + 1] ?? "").every((c) => /^:?-+:?$/.test(c))) {
      close();
      const head = cells(line);
      const rows: string[][] = [];
      i++;
      while (i + 1 < lines.length && isRow(lines[i + 1]!)) rows.push(cells(lines[++i]!));
      out.push(`<div class="md-table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)/.exec(line);
    const ul = /^\s*[-*]\s+(.*)/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)/.exec(line);
    if (h) {
      close();
      out.push(`<h${h[1]!.length + 2}>${inline(h[2]!)}</h${h[1]!.length + 2}>`);
    } else if (ul || ol) {
      const kind = ul ? "ul" : "ol";
      if (list !== kind) {
        close();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${inline((ul ?? ol)![1]!)}</li>`);
    } else if (!line.trim()) {
      close();
    } else {
      close();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  close();
  return out.join("");
}
