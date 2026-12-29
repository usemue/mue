// H-P2-2's faster scrub: each value rule carries `may`, a cheap condition every match needs, and key words are judged
// once per key name. These must never change what is scrubbed: the guarded `text` equals the unguarded rules, value by
// value, over the seeded secret corpus, PostHog-shaped properties and random strings.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseStack } from "../src/sdk/core.ts";
import { cutText, hexId, safeText, withCutRules } from "../src/telemetry/normalize.ts";
import { BUILTIN_VALUES, EMAIL, FILTERED, scrubber, scrubItem } from "../src/telemetry/scrub.ts";
import { cpuMs } from "./cpu-time.ts";

const CORPUS = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/telemetry/scrub-corpus.json"), "utf8")) as { secrets: { id: string; value: string }[]; event: Record<string, unknown> };

/** The rules without their guards: what `text` did before H-P2-2. */
function unguarded(s: string): string {
  let out = s;
  for (const r of BUILTIN_VALUES) {
    r.re.lastIndex = 0;
    out = out.replace(r.re, r.replace as (m: string, ...g: string[]) => string);
  }
  return out;
}

/** A deterministic generator (mulberry32). */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("guarded value rules scrub exactly what the unguarded rules did", () => {
  const s = scrubber();
  const strings = (v: unknown, out: string[] = []): string[] => {
    if (typeof v === "string") out.push(v);
    else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
    return out;
  };

  test("every string of the seeded corpus, and each secret alone and embedded", () => {
    for (const v of [...strings(CORPUS.event), ...CORPUS.secrets.flatMap((x) => [x.value, `before ${x.value} after`, `?q=1&token=${x.value}`])]) expect([v, s.text(v)]).toEqual([v, unguarded(v)]);
  });

  test("PostHog-shaped values", () => {
    for (const v of ["https://app.test/checkout?token=abc123def456&step=2", "Chrome", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36", "0193a8f2-1c3e-7b4d-9e5f-6a7b8c9d0e1f",
      "ada@example.com", "Bearer abcdefghijklmnop", "4111 1111 1111 1111", "4111-1111-1111-1111", "ghp_" + "a".repeat(36), "github_pat_" + "b".repeat(30), "AKIAABCDEFGHIJKLMNOP", "xoxb-1234567890-abc", "whsec_abcdefghijklmnop", `fs_${"0f".repeat(32)}`, `mvd_${"a1B-_".repeat(8)}a1B`]) {
      expect([v, s.text(v)]).toEqual([v, unguarded(v)]);
    }
  });

  test("50k random strings drawn from secret-like alphabets", () => {
    const r = rng(7);
    const parts = ["@", "?", "&", "=", "-", "_", " ", "eyJ", "AKIA", "ASIA", "ghp_", "github_pat_", "xoxb-", "whsec_", "fs_", "mvd_", "0f".repeat(32), "Bearer ", "Token ", "Host ", "4", "1", "a", "Z", ".", "/", "-----BEGIN RSA PRIVATE KEY-----", ".com"];
    for (let i = 0; i < 50_000; i++) {
      let v = "";
      const n = 1 + Math.floor(r() * 80);
      for (let j = 0; j < n; j++) v += r() < 0.3 ? parts[Math.floor(r() * parts.length)]! : String.fromCharCode(48 + Math.floor(r() * 75));
      expect([v, s.text(v)]).toEqual([v, unguarded(v)]);
    }
  });

  test("key words memoised per scrubber: the same answer every time, a project's own words kept apart", () => {
    const a = scrubber({ keys: ["internal_id"] });
    const b = scrubber();
    for (let i = 0; i < 3; i++) {
      expect(a.value({ internal_id: "42", password: "x", plan: "pro" })).toEqual({ internal_id: "[Filtered]", password: "[Filtered]", plan: "pro" });
      expect(b.value({ internal_id: "42", password: "x", plan: "pro" })).toEqual({ internal_id: "42", password: "[Filtered]", plan: "pro" });
    }
  });
});

// The 2026-12-07 learning: every pattern meets a 200k hostile string in its worst shape (the review's H2: `eyJ-`×n took
// 8 s through the JWT rule, `a…a@1.1.1…` 700 ms through the email rule).
describe("hostile 200k inputs stay linear", () => {
  const N = 200_000;
  const fill = (unit: string, pre = "", post = "") => pre + unit.repeat(Math.ceil(N / unit.length)).slice(0, N - pre.length - post.length) + post;
  /** CPU time, best of three runs. */
  const ms = (f: () => unknown) => Math.min(...[0, 1, 2].map(() => cpuMs(f)));
  const SHAPES: Record<string, string> = {
    pem: fill("-----BEGIN AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "), pemOpen: fill("\n", "-----BEGIN PRIVATE KEY-----"),
    jwt: fill("eyJ-"), jwtSegments: fill("eyJaaaa.aaaa-"), aws: fill("AKIA"), github: fill("a", " ghp_", "_"), githubPat: fill("a", " github_pat_", "-x"),
    slack: fill("xoxb-"), whsec: fill("whsec_"), flags: fill("fs_"), flagsNear: fill(`fs_${"0".repeat(63)}`), flagsInWord: fill(`refs_${"0".repeat(64)}`), phone: fill("mvd_"), phoneNear: fill(`mvd_${"a".repeat(42)}.`), bearer: fill(" ", "Bearer", "x"), query: fill("&k=v"), queryOpen: fill("a", "?", ""),
    token43: fill("aB3-"), card: fill("1 "), cardDash: fill("1-"), emailLocal: fill("a", "", "@"), emailDomain: fill("1.", "a".repeat(64) + "@", "!"),
    emailMany: fill("a@"), emailLabels: fill("@1.1"),
  };
  const sc = scrubber();
  for (const [name, s] of Object.entries(SHAPES)) test(`${name}: under 50 ms`, () => expect(ms(() => sc.text(s))).toBeLessThan(50));

  // Q6: a cut scrubs a string of up to twice its limit first (`safeText`), so the same shapes at twice the size, cut at
  // N, must stay linear too (and the partial-token check after the cut: `.eyJ`×n, one whitespace-free run).
  const wide: Record<string, string> = { ...SHAPES, jwtDots: fill(".eyJ"), spaceless: fill("a@b") };
  for (const [name, s] of Object.entries(wide)) {
    test(`${name}: safeText of ${2 * N} cut at ${N}, under 100 ms`, () => expect(ms(() => safeText(s + s, N))).toBeLessThan(100));
  }

  test("the rules still catch what they caught", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
    expect(sc.text(`token ${jwt} and (${jwt})`)).toBe(`token ${FILTERED} and (${FILTERED})`);
    expect(sc.text(`mailto:Ada.Lovelace+x@mail.example.co.uk, ${"a".repeat(70)}@x.org`)).toBe(`mailto:${EMAIL}, ${EMAIL}`);
    expect(sc.text("/cb?code=1&access_token=abc&x=2&access_token=def")).toBe(`/cb?code=1&access_token=${FILTERED}&x=2&access_token=${FILTERED}`);
  });

  test("P1's parseStack: a hostile stack parses in under 200 ms", () => {
    for (const s of ["at " + "a (".repeat(N / 3), "a@".repeat(N / 2), "@:1".repeat(N / 3), ("at " + "a (".repeat(330) + "\n").repeat(200)]) expect(ms(() => parseStack(s))).toBeLessThan(200);
    expect(parseStack("Error: x\n    at f (/app/a.ts:1:2)")).toEqual([{ function: "f", filename: "/app/a.ts", lineno: 1, colno: 2, in_app: true }]);
  });
});

describe("Mue's own prefixed secrets: a flags secret (`fs_`) and a paired phone's token (`mvd_`)", () => {
  const sc = scrubber();
  // As telemetry-admin.ts and mue-voice's devices.ts mint them. The rule holds for each value they can make, so fresh ones do not leave the result to chance.
  const minted = (): string[] => [`fs_${hexId(32)}`, `mvd_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`];
  const SECRETS = [...minted(), ...minted(), `fs_${"0".repeat(64)}`, `fs_${"f".repeat(64)}`, `mvd_${"-".repeat(43)}`, `mvd_${"_".repeat(43)}`, `mvd_${"a".repeat(43)}`];

  test("masked wherever one stands, and nothing around it is", () => {
    const before = [
      "", "key ", "KEY_", "MUE_FLAGS_SECRET=", '{"k":"', "https://x.io/a/", "a-", "1", "\n", "\u001b[32m",
      // Written escapes, whose last characters can be letters: a JSON text, a URL, a URL in a URL.
      "a\\n", "a\\t", "a\\r\\n", "\\u003d", "\\u00ab", "\\x0a", "\\xAB", "%2F", "%3d", "%0A", "%C2%AB", "%253D",
    ];
    for (const k of SECRETS) for (const b of before) for (const a of ["", " x", "_x", "\\n", "%2F", '"}', "&page=2", ".", "zz"]) expect([k, sc.text(`${b}${k}${a}`)]).toEqual([k, `${b}${FILTERED}${a}`]);
    for (const k of SECRETS) {
      expect(sc.text(`${k},${k}`)).toBe(`${FILTERED},${FILTERED}`);
      expect(sc.text(`Authorization: Bearer ${k}`)).toBe(`Authorization: Bearer ${FILTERED}`);
      expect(sc.text(`/flags?token=${k}&v=2`)).toBe(`/flags?token=${FILTERED}&v=2`);
      expect(sc.value({ [k]: { note: k } })).toEqual({ [FILTERED]: { note: FILTERED } });
      // A cut inside it leaves no start of it.
      for (const at of [5, 30, k.length - 1]) expect(safeText(`${"x".repeat(199 - at)} ${k} ${"y".repeat(300)}`, 200)).not.toContain(k.slice(0, 5));
    }
  });

  test("what only looks like one is kept", () => {
    const sha = "0f".repeat(32);
    for (const s of [
      "fs_", "mvd_", "fs_…", "mvd_guess", "fs_readFile_0f0f", `fs_${sha.slice(1)}`, `fs_${sha.toUpperCase()}`, `mvd_${"a".repeat(42)}`, `mvd_${"a".repeat(42)}.a`,
      // A content hash after a word that ends in `fs`.
      `refs_${sha}`, `static/configs_${sha}.js`, `PDFs_${sha}`, `%2Frefs_${sha}`, `a\\nrefs_${sha}`,
    ]) expect(sc.text(s)).toBe(s);
  });
});

describe("QC (P2-24): past the depth limit the scrub fails closed", () => {
  test("an email 20 levels down is never returned as sent: the subtree past 12 levels is [Filtered]", () => {
    let deep: unknown = { note: "ada@example.com" };
    for (let i = 0; i < 20; i++) deep = { [`l${i}`]: deep };
    const out = JSON.stringify(scrubItem(scrubber(), { props: deep }));
    expect(out).not.toContain("ada@example.com");
    expect(out).toContain(JSON.stringify(FILTERED));
    // Within the limit a string is scrubbed as usual, not dropped.
    expect(JSON.stringify(scrubItem(scrubber(), { props: { a: { b: { note: "ada@example.com" } } } }))).toContain(`"note":${JSON.stringify(scrubber().text("ada@example.com"))}`);
  });
});

// Q6: values were cut to their limit before the scrub ran, so a secret straddling the cut left its prefix
// (`alice.smith@e`) where no rule could see it.
describe("a cut scrubs first (Q6)", () => {
  const pad = (n: number) => `${"x".repeat(n - 1)} `;
  test("an email or a Bearer token straddling the cut leaves nothing of itself", () => {
    for (const secret of ["alice.smith@example.com", "Bearer AbCdEf1234567890"]) {
      const out = safeText(`${pad(190)}${secret} ${"y".repeat(50)}`, 200);
      expect(out.length).toBeLessThanOrEqual(200);
      expect(out).not.toContain(secret.slice(0, 9));
      expect(out.startsWith(pad(190))).toBe(true);
    }
    expect(safeText(`${pad(190)}alice.smith@example.com ${"y".repeat(50)}`, 200)).toBe(`${pad(190)}${EMAIL} yy`);
  });
  test("a secret split by the twice-the-limit pre-cut is dropped too, when the scrub shrank the rest under the limit", () => {
    // 16 whole emails become `[email]` (128 characters), so the pre-cut's own split (`alice.smith@exam`) fits in 200.
    const out = safeText(Array(40).fill("alice.smith@example.com").join(" "), 200);
    expect(out).not.toContain("alice");
    expect(out).toBe(`${Array(16).fill(EMAIL).join(" ")} `);
  });
  test("a token the pre-cut split, which the rules never saw whole, is dropped: an email-like run, a scheme's token, a JWT's start", () => {
    expect(safeText(`${pad(190)}bob.jones@intranet-host${"h".repeat(400)}`, 200)).toBe(pad(190));
    expect(safeText(`${pad(190)}Token ${"a".repeat(400)}`, 199)).toBe(`${pad(190)}Token `);
    const jwt = `eyJ${"a".repeat(100)}.eyJ${"b".repeat(100)}.sig`;
    expect(safeText(`id ${jwt}`, 64)).toBe("id ");
    // That one token alone: nothing of it is kept, and the text is never empty.
    expect(safeText(`@acme/web@${"a".repeat(1000)}`, 200)).toBe(FILTERED);
  });
  // QF (P2-33): an over-long whitespace-free string with `@` was emptied, so a frame fingerprint keyed on `""`.
  test("a token the scrub saw whole keeps its plain cut: a long release, URL or path with `@` (QF)", () => {
    const release = `@acme/web-checkout@4.12.0+${"0123456789abcdef".repeat(14)}`;
    const url = `https://cdn.jsdelivr.net/npm/@acme/widgets@3.2.1/dist/${"chunk-".repeat(400)}index.min.js`;
    const path = `/home/ci/project/node_modules/.pnpm/@acme+ui@2.0.0_${"react@18.3.1_".repeat(88)}/node_modules/@acme/ui/dist/index.js`;
    for (const [s, max] of [[release, 200], [url, 2048], [path, 1024]] as const) {
      expect(s.length).toBeGreaterThan(max);
      expect(s.length).toBeLessThanOrEqual(2 * max);
      expect(safeText(s, max)).toBe(s.slice(0, max));
    }
    // An email-like run the rules saw whole and let be is kept as the rules left it.
    expect(safeText(`${pad(190)}bob.jones@intranet-host`, 200)).toBe(`${pad(190)}bob.jones@`);
    expect(safeText(`${pad(190)}Token abcdefghij`, 199)).toBe(`${pad(190)}Token [Fi`);
  });
  test("invariant: a non-empty text never comes back empty, whatever its shape and length", () => {
    const shapes = ["@", "a@b", "eyJ", "Bearer ", "Token x", " ", "x", "alice.smith@example.com", "@acme/web@1.0.0", "%40"];
    for (const max of [8, 64, 200]) {
      for (const a of shapes) for (const b of shapes) for (const n of [1, 3, 17, 60]) {
        const s = (a + b).repeat(n);
        if (s.trim()) expect(safeText(s, max)).not.toBe("");
      }
    }
  });
  // PR #318 fix round 1, shape A (P2-38 carried in from P3 step 0, 215b754c): the drop took only email, scheme and JWT
  // shapes, so when earlier redactions shrank the text under the limit other secrets' starts survived the pre-cut.
  test("shape A: a built-in secret the pre-cut splits leaves no prefix (`ghp_Ab3`, `AKIAIOS`, `4111111`)", () => {
    const emails = (n: number) => "alice.smith@example.com ".repeat(n);
    // 16 emails (384) then the secret across the 400 pre-cut; the emails shrink to `[email]`, so its start fits in 200.
    for (const [secret, prefix] of [[`ghp_Ab3${"x9Y8z7".repeat(6)}`, "ghp_Ab3"], [`AKIAIOSFODNN7EXAMPLE`, "AKIAIOS"], ["4111111111111111", "4111111"]] as const) {
      const s = `${emails(16)}${"w".repeat(400 - 384 - prefix.length)}${secret} tail`;
      expect(s.slice(0, 400).endsWith(prefix)).toBe(true);
      const out = safeText(s, 200);
      expect(out).not.toContain(prefix);
      expect(out.length).toBeLessThanOrEqual(200);
    }
  });
  test("invariant sweep: a secret the pre-cut splits leaves no prefix, whatever its shape, and the text is never empty", () => {
    const secrets = [`ghp_${"A1b2C3d4E5".repeat(4)}`, `sk-ant-api03-${"Zx9_Yw8-".repeat(12)}`, `password=${"hunter2!".repeat(4)}`, `AKIA${"7QZ2".repeat(4)}`];
    /** `n` characters of whole emails (each becomes `[email]`, so the scrub shrinks the text) or of plain words, then a space. */
    const head = (n: number, shrink: boolean) => {
      let h = "";
      const unit = shrink ? "alice.smith@example.com " : "lorem ipsum ";
      while (h.length + unit.length <= n - 1) h += unit;
      return `${h}${"x".repeat(n - 1 - h.length)} `;
    };
    for (const max of [64, 200]) {
      for (const secret of secrets) {
        for (let j = 1; j < secret.length; j++) {
          for (const shrink of [true, false]) {
            const s = `${head(2 * max - j, shrink)}${secret} ${"y".repeat(50)}`;
            const out = safeText(s, max);
            expect(out).not.toBe("");
            expect(out.length).toBeLessThanOrEqual(max);
            expect(out).not.toContain(secret.slice(0, 4));
          }
        }
        // One token alone, run on past both cuts: nothing of it.
        expect(safeText(`${secret}${"q".repeat(3 * max)}`, max)).toBe(FILTERED);
      }
    }
  });
  test("N1: what is left before a dropped token is whitespace only: `[Filtered]`, never blanks", () => {
    expect(safeText(`   a@${"b".repeat(500)}`, 64)).toBe(FILTERED);
    expect(safeText(` \t ${"z".repeat(500)}`, 64)).toBe(FILTERED);
  });
  test("N1: no split, nothing dropped: a pre-cut at a token's end, or a text only removed NULs made shorter", () => {
    // 5 emails (120) and `tailword` fill the 128-character pre-cut exactly; a space follows: `tailword` was seen whole.
    const s = `${"alice.smith@example.com ".repeat(5)}tailword more words after the pre-cut`;
    expect(safeText(s, 64)).toBe(`${`${EMAIL} `.repeat(5)}tailword`);
    expect(safeText(`m\u0000${"m".repeat(100)}`, 64)).toBe("m".repeat(64));
  });
  // Fix round 2: a card written with separators is several tokens, so dropping only the last left `4111 1111 1111`.
  test("a spaced or dashed card the pre-cut splits leaves none of its digits, mid-group or on a separator", () => {
    const email = "alice.smith@example.com ";
    for (const max of [64, 200, 4096]) {
      for (const card of ["4111 1111 1111 1111", "4111-1111-1111-1111", "3782 822463 10005", "4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1"]) {
        for (let j = 1; j < card.length; j++) {
          // Whole emails become `[email]`, so what the rules leave of the pre-cut, its end included, is under the limit.
          const n = 2 * max - j;
          const k = Math.floor((n - 1) / email.length);
          const pad = `${"x".repeat(n - 1 - k * email.length)} `;
          const s = `${email.repeat(k)}${pad}${card} thanks`;
          expect(s.slice(n, 2 * max)).toBe(card.slice(0, j));
          expect(safeText(s, max)).toBe(`${`${EMAIL} `.repeat(k)}${pad}`);
        }
      }
    }
    // Nothing but whitespace and the card's start is left: never blank. A table of numbers is no card: its plain cut.
    expect(safeText(`${" ".repeat(7)}4111 1111 1111 1111`, 8)).toBe(FILTERED);
    expect(safeText("1 ".repeat(200), 64)).toBe("1 ".repeat(32));
    expect(safeText("\u0000".repeat(300), 64)).toBe("");
  });
  test("a split card that straddles the limit as well leaves none of its digits", () => {
    // The rules leave 59 characters, then `4111 1111 1111 `: the cut at 64 falls inside the card's start too.
    const lead = `${"alice.smith@example.com ".repeat(3)}a@example.com ${"x".repeat(26)} `;
    expect(lead.length).toBe(128 - 15);
    expect(safeText(`${lead}4111 1111 1111 1111 thanks`, 64)).toBe(`${`${EMAIL} `.repeat(4)}${"x".repeat(26)} `);
  });
  test("digits at the pre-cut that no digit continues are no split card: kept", () => {
    const lead = `${"alice.smith@example.com ".repeat(5)}n 12 34`;
    expect(lead.length).toBe(127);
    expect(safeText(`${lead} then more words`, 64)).toBe(`${`${EMAIL} `.repeat(5)}n 12 34 `);
    expect(safeText(`${lead}5 then more words`, 64)).toBe(`${`${EMAIL} `.repeat(5)}n 12 345`);
  });
  // Shape B: a project's `scrub.patterns` ran only after the cut, so a project token straddling it kept its prefix.
  test("shape B: in a project's cut scope, a project token straddling the cut leaves no prefix", () => {
    const token = "acme_live_q7w8e9r0t1y2u3i4o5p6a7s8";
    const s = `${"x".repeat(179)} ${token}`;
    expect(s.length).toBe(214);
    // Built-in rules only: the prefix survives (what the project's later scrub could no longer see).
    expect(safeText(s, 200)).toContain("acme_live_q7w8e9r0t1");
    const sc = scrubber({ patterns: ["acme_live_[a-z0-9]{24}"] });
    const out = withCutRules(sc, () => safeText(s, 200));
    expect(out).not.toContain("acme_live");
    expect(out.length).toBeLessThanOrEqual(200);
    // The scope is the call: outside it the built-in rules are back, and a throw restores them too.
    expect(safeText(s, 200)).toContain("acme_live_q7w8e9r0t1");
    expect(() => withCutRules(sc, () => { throw new Error("x"); })).toThrow("x");
    expect(safeText(s, 200)).toContain("acme_live_q7w8e9r0t1");
    expect(() => withCutRules(sc, () => Promise.resolve(1))).toThrow("synchronous");
  });
  test("a cut through plain text is the cut as before; within the limit nothing changes", () => {
    expect(safeText("x".repeat(300), 200)).toBe("x".repeat(200));
    expect(safeText("word ".repeat(100), 203)).toBe("word ".repeat(100).slice(0, 203));
    expect(safeText(`ok ${"a".repeat(10)}@example.com`, 200)).toBe(`ok ${"a".repeat(10)}@example.com`);
  });
  test("cutText (an id that is only hashed) is the bare cut", () => {
    expect(cutText(`${pad(190)}alice.smith@example.com`, 200)).toBe(`${pad(190)}alice.smit`);
  });
});

test("a text of several lines: `^…$` in a project's pattern means one line, and `lines` keeps the line count", () => {
  const s = scrubber({ patterns: ["^internal .*$"] });
  expect(s.text("a\ninternal host 7\nb")).toBe(`a\n${FILTERED}\nb`);
  const pem = "a\n-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\nb";
  expect(s.text(pem)).toBe(`a\n${FILTERED}\nb`);
  expect(s.lines(pem.split("\n"))).toEqual(["a", FILTERED, "", "", "b"]);
  // Only keys and the project's patterns read across lines; the other rules judge each line by itself.
  const code = ["let t: Token", "function handle() { boom(); }"];
  expect(s.lines(code)).toEqual(code);
  expect(s.lines(["Token abcdefgh12345678", "internal host 7"])).toEqual([`Token ${FILTERED}`, FILTERED]);
  expect(scrubber({ patterns: ["acme:\\s+\\w+"] }).lines(["acme:", "hunter2 x", "y"])).toEqual([FILTERED, " x", "y"]);
});
