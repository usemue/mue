import { describe, expect, test } from "bun:test";
import { markdown } from "../src/web/markdown.ts";
import { cpuMs } from "./cpu-time.ts";

describe("markdown tables", () => {
  test("renders a GFM table with a header and body rows", () => {
    const html = markdown("| Exit | What happens |\n| --- | :-: |\n| approve | Starts a **merge** |\n| changes |");
    expect(html).toBe('<div class="md-table"><table><thead><tr><th>Exit</th><th>What happens</th></tr></thead><tbody><tr><td>approve</td><td>Starts a <strong>merge</strong></td></tr><tr><td>changes</td><td></td></tr></tbody></table></div>');
  });

  test("leaves a lone pipe line as a paragraph and escapes cells", () => {
    expect(markdown("| not a table |\nplain")).toBe("<p>| not a table |</p><p>plain</p>");
    expect(markdown("| a |\n| --- |\n| <b> |")).toContain("<td>&lt;b&gt;</td>");
  });

  test("100,000 spaces cost milliseconds wherever a table row might be", () => {
    const blank = " ".repeat(100_000);
    for (const text of [blank, `|${blank}`, `|${blank}x`, `${blank}|${blank}x`, `| a |\n|${blank}x`, `| a |\n| ---${blank}x`, `| a |\n| --- |\n|${blank}x`]) {
      expect(cpuMs(() => markdown(text))).toBeLessThan(200);
    }
    expect(markdown(`${blank}| a |${blank}\n${blank}| - |\n| b${blank}|`)).toContain("<tbody><tr><td>b</td></tr></tbody>");
  });
});

const TH = "th_01jq7zk3v9w2x4y6b8c0d1e2f3";
const TURL = `https://mue.example.com/t/${TH}`;
const ext = (href: string, text = href) => `<a href="${href}" target="_blank" rel="noreferrer">${text}</a>`;
const anchors = (html: string) => html.match(/<a /g)?.length ?? 0;

describe("markdown links", () => {
  test("a bare thread URL in parentheses is one clean link", () => {
    expect(markdown(`(${TURL})`)).toBe(`<p>(${ext(TURL)})</p>`);
  });

  test("a Markdown link to a thread is one link, whatever its label", () => {
    expect(markdown(`[open thread](${TURL})`)).toBe(`<p>${ext(TURL, "open thread")}</p>`);
    expect(markdown(`[${TH}](${TURL})`)).toBe(`<p>${ext(TURL, TH)}</p>`);
    expect(markdown(`[see https://a.com/x](${TURL})`)).toBe(`<p>${ext(TURL, "see https://a.com/x")}</p>`);
  });

  test("a URL keeps *, @ and & and leaves sentence punctuation outside", () => {
    const href = "https://example.com/a*b/@c?x=1&amp;y=2";
    expect(markdown("https://example.com/a*b/@c?x=1&y=2.")).toBe(`<p>${ext(href)}.</p>`);
    expect(markdown("[x](https://example.com/a*b/@c?x=1&y=2)")).toBe(`<p>${ext(href, "x")}</p>`);

    for (const p of [",", ";", ":", "!", "?"]) {
      expect(markdown(`see https://a.com/b${p}`)).toBe(`<p>see ${ext("https://a.com/b")}${p}</p>`);
    }
  });

  test("balanced parentheses stay inside a URL", () => {
    const wiki = "https://en.wikipedia.org/wiki/Mue_(bird)";
    expect(markdown(`(${wiki})`)).toBe(`<p>(${ext(wiki)})</p>`);
    expect(markdown(`[bird](${wiki})`)).toBe(`<p>${ext(wiki, "bird")}</p>`);
  });

  test("inline code stays literal", () => {
    for (const c of [TURL, TH, "@robin", "**bold**", "*em*", "[a](https://b.com)"]) {
      expect(markdown(`\`${c}\``)).toBe(`<p><code>${c}</code></p>`);
    }
  });

  test("thread IDs and mentions still render in plain text", () => {
    expect(markdown(`see ${TH} @robin`)).toBe(`<p>see <a href="/t/${TH}">${TH}</a> <span class="mention">@robin</span></p>`);
    expect(markdown("mail a@b.com")).toBe("<p>mail a@b.com</p>");
  });

  test("bold and italics keep working around links", () => {
    expect(markdown(`**${TURL}** and *${TH}*`)).toBe(`<p><strong>${ext(TURL)}</strong> and <em><a href="/t/${TH}">${TH}</a></em></p>`);
    expect(markdown("**bold** *em* `code`")).toBe("<p><strong>bold</strong> <em>em</em> <code>code</code></p>");
  });

  test("never nests anchors", () => {
    for (const s of [`(${TURL})`, `[${TURL}](${TURL})`, `[**${TH}**](${TURL})`, `${TURL}.`]) {
      expect(anchors(markdown(s))).toBe(1);
    }
  });

  test("injection stays escaped and unlinked", () => {
    expect(markdown("[x](javascript:alert(1))")).toBe("<p>[x](javascript:alert(1))</p>");
    expect(markdown("<script>alert(1)</script>")).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
    const quoted = markdown('[x](https://a.com/"onclick="alert(1))');
    expect(quoted).not.toContain('"onclick');
    expect(quoted).toContain("&quot;onclick=&quot;");
    expect(markdown('https://a.com/?q="><b>')).toBe(`<p>${ext("https://a.com/?q=")}&quot;&gt;&lt;b&gt;</p>`);
    expect(markdown("[x](data:text/html,hi)")).not.toContain("<a");
  });
});

const fast = (s: string) => {
  const t = performance.now();
  markdown(s);
  expect(performance.now() - t).toBeLessThan(100);
};

const n = 100_000;

describe("markdown inline rendering is linear in line length", () => {
  test("a bare URL with a 100k trailing tail", () => {
    fast(`https://a.com/x${")".repeat(n)}`);
    fast(`https://a.com/x${".".repeat(n)}`);
    fast(`https://a.com/x${".,;:!?')".repeat(n / 8)}`);
  });

  test("100k unclosed link labels", () => {
    fast("[".repeat(n));
  });

  test("the linear trim still keeps balanced parentheses and drops the rest", () => {
    expect(markdown("https://en.wikipedia.org/wiki/Foo_(bar)).")).toBe(`<p>${ext("https://en.wikipedia.org/wiki/Foo_(bar)")}).</p>`);
    expect(markdown(`https://a.com/x${")".repeat(3)}`)).toBe(`<p>${ext("https://a.com/x")})))</p>`);
  });
});

describe("a bare URL stops at code and bold", () => {
  test("a code span after a URL stays code", () => {
    expect(markdown("https://a.com/x`code`")).toBe(`<p>${ext("https://a.com/x")}<code>code</code></p>`);
  });

  test("bold markers are not part of the href", () => {
    const html = markdown("https://a.com/**x**");
    expect(html).not.toMatch(/href="[^"]*\*/);
    expect(html).toBe(`<p>${ext("https://a.com/")}<strong>x</strong></p>`);
    expect(markdown("see https://a.com/x_*")).toBe(`<p>see ${ext("https://a.com/x")}_*</p>`);
  });
});

describe("fences (correctness-web-markdown-fence-info)", () => {
  const code = (info: string) => markdown(`before\n\`\`\`${info}\nx = 1 < 2\n\`\`\`\nafter`);
  test.each(["c++", "shell-session", 'ts title="a.ts"', "sh "])("an info string %p still opens a fence, and the text after it stays outside", (info) => {
    expect(code(info)).toBe('<p>before</p><pre class=""><code>x = 1 &lt; 2</code></pre><p>after</p>');
  });
  test("the class comes from the info string's first word", () => {
    expect(markdown("````untrusted mail\nhi\n````")).toBe('<pre class="untrusted"><code>hi</code></pre>');
    expect(markdown("```untrusted\nhi\n```")).toBe('<pre class="untrusted"><code>hi</code></pre>');
  });
  test("a shorter backtick run inside a longer fence stays inside", () => {
    expect(markdown("````untrusted\n```c++\nint x;\n```\n````\nafter")).toBe('<pre class="untrusted"><code>```c++\nint x;\n```</code></pre><p>after</p>');
  });
  test("an info string holding a backtick does not open a fence", () => {
    expect(markdown("```a`b\ntext")).not.toContain("<pre");
  });
});
