// The wall (ADR 0019, E5, §5.8), pinned statically: the transport side (email-send.ts, email-ses.ts) imports nothing that
// renders threads, prompts or work, its SQL never reads `messages`, its one `messages` statement is the `external`
// insert, and no other module calls the transport's `send`.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const src = join(import.meta.dir, "../src");
const read = (p: string) => readFileSync(join(src, p), "utf8");
const WALL = ["server/email-send.ts", "server/email-ses.ts"];
const FORBIDDEN_IMPORTS = ["./work.ts", "./leadlane.ts", "./views.ts", "../domain/prompt.ts", "./email.ts", "./content.ts", "./swarm-core.ts", "./http.ts"];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
}

describe("the wall", () => {
  test("the transport side imports nothing that reads threads, prompts or work", () => {
    for (const f of WALL) {
      const imports = [...read(f).matchAll(/^import[^;]*?from\s+"([^"]+)"/gms)].map((m) => m[1]!);
      const bad = imports.filter((i) => FORBIDDEN_IMPORTS.includes(i));
      expect(`${f}: ${bad.join(", ")}`).toBe(`${f}: `);
    }
  });

  test("its SQL never reads messages; its only messages statement inserts the external record", () => {
    for (const f of WALL) {
      const text = read(f);
      expect(`${f}: ${/\b(from|join)\s+messages\b/i.test(text)}`).toBe(`${f}: false`);
      const statements = [...text.matchAll(/\b(insert\s+into|update|delete\s+from)\s+messages\b[^`]*/gi)].map((m) => m[0]);
      if (f.endsWith("email-send.ts")) {
        expect(statements.length).toBe(1);
        expect(statements[0]).toMatch(/^insert into messages/i);
        expect(statements[0]).toContain("'external'");
      } else expect(statements).toEqual([]);
    }
  });

  test("the drain reads only email_outbound rows, the files they name and the thread's channel", () => {
    // Every table a select reads, on its line (`select … from x`, `join x`).
    const text = read("server/email-send.ts");
    const tables = new Set([...text.matchAll(/\bselect\b[^`\n]*?\bfrom\s+([a-z_]+)|\bjoin\s+([a-z_]+)/g)].map((m) => (m[1] ?? m[2])!));
    expect([...tables].sort()).toEqual(["email_outbound", "email_suppressions", "files", "threads"]);
  });

  test("P2a: a follow-up's wait is set outside the wall: the drain writes no thread state, question or follow-up", () => {
    const text = read("server/email-send.ts");
    expect(/\bfollow_up/.test(text)).toBe(false);
    expect(/\b(insert\s+into|update)\s+(questions|threads|claims)\b/i.test(text)).toBe(false);
    expect(/\bsetState\b|\bendClaim\b/.test(text)).toBe(false);
  });

  test("only the drain calls the transport's send", () => {
    const callers = files(src).filter((f) => !f.endsWith("email-send.ts") && !f.endsWith("email-ses.ts"))
      .filter((f) => /from\s+"\.\/email-ses\.ts"|from\s+"\.\.\/server\/email-ses\.ts"/.test(readFileSync(f, "utf8")) && /\.send\(/.test(readFileSync(f, "utf8")));
    expect(callers.map((f) => f.slice(src.length + 1))).toEqual([]);
  });
});
