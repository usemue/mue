// Flag hashing and evaluation (src/telemetry/flags.ts) against posthog-node's own local evaluation, run in-process over
// our definitions (fetch stubbed, no network), frozen hash vectors from posthog-node's code path, and hostile input.
import { afterAll, describe, expect, test } from "bun:test";
import { getFeatureFlagHash } from "@posthog/core";
import { PostHog } from "posthog-node";
import vectorsFile from "./fixtures/telemetry/flag-vectors.json";
import {
  evaluate, evaluateAll, FlagError, flagsV2Error, flagsV2Response, hash, LOCAL_EVAL_PATHS, MAX_PAYLOAD_BYTES, MAX_TARGETS,
  posthogDefinitionsBody, toPosthogDefinition, validateFlag, type FlagDef,
} from "../src/telemetry/flags.ts";

const N = Number(process.env["FLAG_PARITY_N"] ?? 10_000);

/** Deterministic ids: a fixed LCG, mixed shapes (uuid-like, emails, upper case, unicode). */
function ids(n: number): string[] {
  let s = 0x2545f491;
  const r = () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const x = r().toString(16).padStart(8, "0") + r().toString(16).padStart(8, "0");
    out.push(i % 5 === 0 ? `user${i}@example.com` : i % 7 === 0 ? `ÜSER-${x}` : i % 11 === 0 ? `${x.slice(0, 8)}-${x.slice(8, 12)}-4${x.slice(13, 16)}` : `u_${x}_${i}`);
  }
  return out;
}

/** Person properties for an id: every condition property present, never null, never an integer (posthog-node defers those). */
function props(i: number): Record<string, unknown> {
  return { plan: ["free", "Pro", "PRO", "team", "enterprise"][i % 5], country: ["CA", "FR", "ca"][i % 3], score: [1.5, 2.5][i % 2], beta: i % 4 === 0 ? "true" : "false" };
}

const ALL = ids(N);
const TARGETS = [ALL[3]!, ALL[17]!.toUpperCase(), ALL[42]!, "nobody-here"];

const DEFS: FlagDef[] = [
  ...[0, 1, 33, 50, 99, 100].map((r) => validateFlag({ key: `r${r}`, rollout: r })),
  validateFlag({ key: "v3a", rollout: 50, variants: [{ key: "control", rollout: 33 }, { key: "test", rollout: 33 }, { key: "alt", rollout: 34 }] }),
  validateFlag({ key: "v3b", rollout: 100, variants: [{ key: "a", rollout: 20 }, { key: "b", rollout: 30 }, { key: "c", rollout: 50 }], payload: { color: "blue" } }),
  validateFlag({ key: "targeted", rollout: 10, targets: TARGETS, variants: [{ key: "on", rollout: 50 }, { key: "half", rollout: 50 }] }),
  validateFlag({ key: "cond", rollout: 50, conditions: [{ property: "plan", op: "exact", value: ["pro", "Team"] }, { property: "country", op: "is_set" }] }),
  validateFlag({ key: "cond-scalar", rollout: 100, conditions: [{ property: "score", op: "exact", value: 1.5 }, { property: "beta", op: "exact", value: true }] }),
  validateFlag({ key: "env", rollout: 20, environments: { staging: { rollout: 80 }, prod: { enabled: false } }, payload: "x" }),
  validateFlag({ key: "off", enabled: false, rollout: 100, targets: [ALL[3]!] }),
  validateFlag({ key: "off-but-staging", enabled: false, rollout: 30, environments: { staging: { enabled: true } } }),
  // Stored another way than `flags set` (which refuses it): an operator v1 does not know, targets still on.
  { ...validateFlag({ key: "unsupported", rollout: 100, targets: [ALL[5]!] }), conditions: [{ property: "plan", op: "icontains" as "exact", value: "p" }] },
];

const clients: PostHog[] = [];
afterAll(async () => {
  for (const c of clients) await c.shutdown();
});

/** A posthog-node client doing local evaluation over our definitions body, its definitions requests recorded. */
async function localClient(environment: string | null) {
  const calls: { url: string; auth: string | undefined }[] = [];
  const body = posthogDefinitionsBody(DEFS, environment);
  const client = new PostHog("phc_public", {
    host: "http://gate.test",
    personalApiKey: "mue_flags_secret",
    featureFlagsPollingInterval: 3_600_000,
    flushAt: 10_000,
    fetch: async (url, opts) => {
      calls.push({ url, auth: (opts.headers as Record<string, string> | undefined)?.["Authorization"] });
      if (new URL(url).pathname === LOCAL_EVAL_PATHS[0]) return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      throw new Error(`unexpected request ${url}`);
    },
  });
  clients.push(client);
  expect(await client.waitForLocalEvaluationReady(10_000)).toBe(true);
  return { client, calls };
}

describe("flag hash (PostHog parity)", () => {
  test("frozen vectors from posthog-node's getFeatureFlagHash", async () => {
    const { vectors } = vectorsFile as { vectors: { key: string; distinct_id: string; salt: string; hash: number }[] };
    expect(vectors.length).toBe(200);
    for (const v of vectors) {
      expect(await hash(v.key, v.distinct_id, v.salt)).toBe(v.hash);
      expect(await getFeatureFlagHash(v.key, v.distinct_id, v.salt)).toBe(v.hash);
    }
  });

  test("the reference formula, in BigInt, agrees on the bucket edges", async () => {
    // int(sha1(...)[:15], 16) / 0xFFFFFFFFFFFFFFF: an exact rational next to our double; the doubles must order the same.
    for (const id of ALL.slice(0, 500)) {
      const d = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`beta.${id}`)));
      const n = BigInt(`0x${Array.from(d.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 15)}`);
      const h = await hash("beta", id);
      expect(Math.abs(Number(n) / 2 ** 60 - h)).toBeLessThan(1e-15);
      expect(h >= 0 && h <= 1).toBe(true);
    }
  });
});

describe(`evaluate = posthog-node local evaluation (${N} ids × ${DEFS.length} flags × 3 environments)`, () => {
  for (const environment of [null, "staging", "prod"]) {
    test(`environment ${environment ?? "(none)"}: 0 mismatches`, async () => {
      const { client, calls } = await localClient(environment);
      expect(calls.length).toBe(1);
      expect(calls[0]!.url).toStartWith(`http://gate.test${LOCAL_EVAL_PATHS[0]}?token=phc_public`);
      expect(calls[0]!.auth).toBe("Bearer mue_flags_secret");
      const mismatches: string[] = [];
      const reasons: Record<string, number> = {};
      for (let i = 0; i < ALL.length; i++) {
        const id = ALL[i]!;
        const person = props(i);
        const theirs = await client.getAllFlags(id, { onlyEvaluateLocally: true, personProperties: person as Record<string, string> });
        const ours = await evaluateAll(DEFS, { distinct_id: id, person_properties: person, environment });
        for (const d of DEFS) {
          const r = ours[d.key]!;
          reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
          if (theirs[d.key] !== r.value) mismatches.push(`${d.key} ${id}: posthog-node ${String(theirs[d.key])}, ours ${String(r.value)} (${r.reason})`);
        }
      }
      expect(mismatches.slice(0, 10)).toEqual([]);
      expect(mismatches.length).toBe(0);
      for (const k of ["disabled", "target", "rollout", "out_of_rollout", "condition_mismatch", "unsupported"]) expect(reasons[k] ?? 0).toBeGreaterThan(0);
      expect(calls.length).toBe(1);
    }, 300_000);
  }

  test("rollout shares land near their percentages; variants split by their weights", async () => {
    const counts: Record<string, Record<string, number>> = {};
    for (const id of ALL) {
      const all = await evaluateAll(DEFS, { distinct_id: id });
      for (const [k, r] of Object.entries(all)) (counts[k] ??= {})[String(r.value)] = (counts[k]![String(r.value)] ?? 0) + 1;
    }
    expect(counts["r0"]!["true"] ?? 0).toBe(0);
    expect(counts["r100"]!["true"]).toBe(N);
    expect(Math.abs((counts["r50"]!["true"] ?? 0) / N - 0.5)).toBeLessThan(0.03);
    expect(Math.abs((counts["v3b"]!["c"] ?? 0) / N - 0.5)).toBeLessThan(0.03);
    expect(Math.abs((counts["v3b"]!["a"] ?? 0) / N - 0.2)).toBeLessThan(0.03);
  });
});

describe("evaluate", () => {
  test("order: environment, disabled, target, unsupported, conditions, rollout; payload only when on", async () => {
    const f = validateFlag({ key: "k", rollout: 100, targets: ["Alice"], conditions: [{ property: "plan", op: "exact", value: "pro" }], payload: { a: 1 } });
    expect(await evaluate(f, { distinct_id: "alice" })).toEqual({ key: "k", value: true, reason: "target", payload: { a: 1 }, version: 1 });
    expect(await evaluate(f, { distinct_id: "bob" })).toEqual({ key: "k", value: false, reason: "condition_mismatch", version: 1 });
    expect((await evaluate(f, { distinct_id: "bob", person_properties: { plan: "PRO" } })).reason).toBe("rollout");
    const off = { ...f, environments: { prod: { enabled: false } } };
    expect((await evaluate(off, { distinct_id: "alice", environment: "prod" })).reason).toBe("disabled");
    expect((await evaluate(off, { distinct_id: "alice", environment: "dev" })).reason).toBe("target");
    const odd = { ...f, conditions: [{ property: "plan", op: "icontains" as "exact", value: "p" }] };
    expect(await evaluate(odd, { distinct_id: "bob", person_properties: { plan: "pro" } })).toEqual({ key: "k", value: false, reason: "unsupported", version: 1 });
    expect((await evaluate(odd, { distinct_id: "ALICE" })).reason).toBe("target");
    const zero = validateFlag({ key: "k", rollout: 0 });
    expect((await evaluate(zero, { distinct_id: "bob" })).reason).toBe("out_of_rollout");
  });

  test("conditions: missing and null properties do not match; is_set takes any non-null value", async () => {
    const f = validateFlag({ key: "c", rollout: 100, conditions: [{ property: "x", op: "is_set" }] });
    expect((await evaluate(f, { distinct_id: "a", person_properties: { x: 0 } })).value).toBe(true);
    expect((await evaluate(f, { distinct_id: "a", person_properties: { x: false } })).value).toBe(true);
    expect((await evaluate(f, { distinct_id: "a", person_properties: { x: null } })).value).toBe(false);
    expect((await evaluate(f, { distinct_id: "a", person_properties: {} })).value).toBe(false);
    expect((await evaluate(f, { distinct_id: "a", person_properties: "nope" as unknown as Record<string, unknown> })).value).toBe(false);
    const g = validateFlag({ key: "c", rollout: 100, conditions: [{ property: "n", op: "exact", value: [42, "x"] }] });
    expect((await evaluate(g, { distinct_id: "a", person_properties: { n: 42 } })).value).toBe(true);
    expect((await evaluate(g, { distinct_id: "a", person_properties: { n: "42" } })).value).toBe(true);
    expect((await evaluate(g, { distinct_id: "a", person_properties: { n: { a: 1 } } })).value).toBe(false);
    // Inherited keys are not properties.
    const h = validateFlag({ key: "c", rollout: 100, conditions: [{ property: "toString", op: "is_set" }] });
    expect((await evaluate(h, { distinct_id: "a", person_properties: {} })).value).toBe(false);
  });

  test("documented gaps vs posthog-node: a missing property is inconclusive there (no local value), false here", async () => {
    const { client } = await localClient(null);
    const theirs = await client.getAllFlags("someone", { onlyEvaluateLocally: true, personProperties: {} });
    expect(theirs["cond"]).toBeUndefined();
    expect((await evaluate(DEFS.find((d) => d.key === "cond")!, { distinct_id: "someone" })).value).toBe(false);
  });
});

describe("posthog-node remote evaluation reads flagsV2Response", () => {
  test("values and payloads come through /flags as evaluate gave them", async () => {
    let asked = "";
    const client = new PostHog("phc_public", {
      host: "http://gate.test",
      flushAt: 10_000,
      fetch: async (url, opts) => {
        const u = new URL(url);
        if (u.pathname !== "/flags/") throw new Error(`unexpected request ${url}`);
        asked = url;
        const req = JSON.parse(String(opts.body)) as { distinct_id: string; person_properties: Record<string, unknown> };
        return new Response(JSON.stringify(flagsV2Response(await evaluateAll(DEFS, { distinct_id: req.distinct_id, person_properties: req.person_properties }), "req-1")), { status: 200 });
      },
    });
    clients.push(client);
    for (const id of ALL.slice(0, 50)) {
      const ours = await evaluateAll(DEFS, { distinct_id: id });
      const theirs = await client.getAllFlagsAndPayloads(id, { personProperties: {} });
      for (const d of DEFS) {
        expect(theirs.featureFlags?.[d.key]).toBe(ours[d.key]!.value);
        if (ours[d.key]!.value !== false && d.payload !== null) expect(theirs.featureFlagPayloads?.[d.key]).toEqual(d.payload as never);
      }
    }
    expect(asked).toMatch(/\/flags\/\?v=\d/);
  });

  test("shapes", async () => {
    const r = await evaluateAll(DEFS.slice(6, 8), { distinct_id: ALL[0]! });
    const body = flagsV2Response(r, "rid");
    expect(body.requestId).toBe("rid");
    expect(body.errorsWhileComputingFlags).toBe(false);
    const b = body.flags["v3b"]!;
    expect(b).toEqual({ key: "v3b", enabled: true, variant: r["v3b"]!.value as string, reason: { code: "condition_match", description: "Matched the rollout" }, metadata: { version: 1, payload: '{"color":"blue"}' } });
    expect(flagsV2Error()).toEqual({ flags: {}, errorsWhileComputingFlags: true });
    const def = toPosthogDefinition(DEFS[8]!, null, 7);
    expect(def.id).toBe(7);
    expect(def.filters.groups[0]!.properties[0]).toEqual({ key: "distinct_id", type: "person", operator: "exact", value: TARGETS });
    expect(def.filters.groups[1]!.rollout_percentage).toBe(10);
    expect(def.filters.multivariate!.variants.map((v) => v.key)).toEqual(["on", "half"]);
  });
});

describe("validateFlag (hostile input)", () => {
  const bad: [string, unknown][] = [
    ["not an object", "flag"], ["array", []], ["null", null], ["no key", {}], ["empty key", { key: "" }], ["key with space", { key: "a b" }],
    ["key with NUL", { key: "a\u0000" }], ["long key", { key: "k".repeat(201) }], ["key a number", { key: 5 }],
    ["rollout > 100", { key: "k", rollout: 101 }], ["rollout < 0", { key: "k", rollout: -1 }], ["rollout NaN", { key: "k", rollout: Number.NaN }], ["rollout string", { key: "k", rollout: "50" }],
    ["enabled string", { key: "k", enabled: "yes" }],
    ["variants not summing", { key: "k", variants: [{ key: "a", rollout: 50 }, { key: "b", rollout: 49 }] }],
    ["duplicate variant", { key: "k", variants: [{ key: "a", rollout: 50 }, { key: "a", rollout: 50 }] }],
    ["variant bad key", { key: "k", variants: [{ key: "a/b", rollout: 100 }] }], ["variants object", { key: "k", variants: { a: 100 } }],
    ["too many targets", { key: "k", targets: Array.from({ length: MAX_TARGETS + 1 }, (_, i) => `u${i}`) }],
    ["target not a string", { key: "k", targets: [1] }], ["empty target", { key: "k", targets: [""] }], ["long target", { key: "k", targets: ["x".repeat(201)] }],
    ["unknown op", { key: "k", conditions: [{ property: "p", op: "icontains", value: "x" }] }],
    ["exact without value", { key: "k", conditions: [{ property: "p", op: "exact" }] }], ["exact with object", { key: "k", conditions: [{ property: "p", op: "exact", value: { a: 1 } }] }],
    ["exact with empty list", { key: "k", conditions: [{ property: "p", op: "exact", value: [] }] }], ["condition no property", { key: "k", conditions: [{ op: "is_set" }] }],
    // F2 (P2-40): a leading `-` would read as an option in the commands Mue prints.
    ["key starting with -", { key: "-k" }], ["variant starting with -", { key: "k", variants: [{ key: "--off", rollout: 100 }] }],
    ["environment starting with -", { key: "k", environments: { "-prod": { rollout: 0 } } }],
    ["environment bad name", { key: "k", environments: { "a b": {} } }], ["environment bad rollout", { key: "k", environments: { prod: { rollout: 200 } } }],
    ["payload too big", { key: "k", payload: "x".repeat(MAX_PAYLOAD_BYTES) }], ["payload bigint", { key: "k", payload: 10n }],
    ["guard bad", { key: "k", guard: { issue_events: 0, window_minutes: 5 } }], ["guard not object", { key: "k", guard: 5 }],
    ["version 0", { key: "k", version: 0 }], ["description object", { key: "k", description: {} }],
  ];
  for (const [what, input] of bad) {
    test(`refuses ${what}`, () => {
      expect(() => validateFlag(input)).toThrow(FlagError);
    });
  }

  test("a __proto__ key or environment (as JSON.parse makes them: own properties) is refused by name, never dropped", () => {
    expect(() => validateFlag(JSON.parse('{"key": "__proto__", "rollout": 50}'))).toThrow("key __proto__ is reserved");
    expect(() => validateFlag(JSON.parse('{"key": "k", "environments": {"__proto__": {"rollout": 0}}}'))).toThrow("environment __proto__ is reserved");
    expect(() => validateFlag(JSON.parse('{"key": "k", "environments": {"prod": {"rollout": 0}, "__proto__": {}}}'))).toThrow(FlagError);
  });

  test("defaults, cleaning, dedup, sums with decimals, guard", () => {
    const f = validateFlag({ key: "ok.flag-1", targets: ["a", "a", "b\ud800"], description: "d\u0000x", variants: [{ key: "x", rollout: 33.3 }, { key: "y", rollout: 33.3 }, { key: "z", rollout: 33.4 }], guard: { issue_events: 5, window_minutes: 30 }, payload: { n: [1, 2] } });
    expect(f).toEqual({
      key: "ok.flag-1", enabled: true, rollout: 0, variants: [{ key: "x", rollout: 33.3 }, { key: "y", rollout: 33.3 }, { key: "z", rollout: 33.4 }], targets: ["a", "b�"], conditions: [], environments: {},
      payload: { n: [1, 2] }, version: 1, description: "dx", guard: { issue_events: 5, window_minutes: 30 },
    });
    expect(validateFlag({ key: "k" }).payload).toBeNull();
    expect(validateFlag({ key: "k", targets: Array.from({ length: MAX_TARGETS }, (_, i) => `u${i}`) }).targets.length).toBe(MAX_TARGETS);
  });

  test("never throws anything but FlagError on junk", () => {
    let s = 7;
    const r = () => (s = (Math.imul(s, 48271) % 2147483647) >>> 0) / 2147483647;
    const junk = (d: number): unknown => {
      const k = Math.floor(r() * 8);
      if (d > 3 || k < 3) return [null, true, 1.5, "x", -1, 1e308, "\ud800", ""][Math.floor(r() * 8)];
      if (k < 5) return Array.from({ length: Math.floor(r() * 4) }, () => junk(d + 1));
      const o: Record<string, unknown> = {};
      for (const key of ["key", "rollout", "variants", "targets", "conditions", "environments", "payload", "guard", "enabled", "version", "property", "op", "value"]) if (r() < 0.4) o[key] = junk(d + 1);
      if (r() < 0.5) o["key"] = "k";
      return o;
    };
    for (let i = 0; i < 2000; i++) {
      try {
        validateFlag(junk(0));
      } catch (e) {
        expect(e).toBeInstanceOf(FlagError);
      }
    }
  });
});
