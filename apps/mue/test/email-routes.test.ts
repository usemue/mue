// Central inbound routing, pure (ADR 0021): patterns, precedence (exact, then the longest literal part, then the
// catch-all), the overlap errors and the "changes nothing" warnings.
import { describe, expect, test } from "bun:test";
import { buildTable, explainMatch, patternLive, patternMatches, primaryOf, routeFor, splitPattern, type EmailRoute } from "../src/domain/email-routes.ts";

const F = "ops/email/mue.example.yaml";
let n = 0;
const exact = (match: string, channel: string, o: Partial<EmailRoute> = {}): EmailRoute => ({ kind: "exact", match, channel, display_name: null, senders: "anyone", file: F, at: `routes[${n++}]`, ...o });
const pattern = (match: string, channel: string, o: Partial<EmailRoute> = {}): EmailRoute => ({ kind: "pattern", match, channel, display_name: null, senders: "anyone", file: F, at: `routes[${n++}]`, ...o });
const catchAll = (channel: string, o: Partial<EmailRoute> = {}): EmailRoute => ({ kind: "catch_all", match: "*", channel, display_name: null, senders: "anyone", file: F, at: "catch_all", ...o });
const table = (routes: EmailRoute[], ca: EmailRoute | null = null) => buildTable(F, false, routes, ca, (id) => id.replace(/^ch_/, ""));

describe("patterns", () => {
  test("one '*' between a literal prefix and suffix of [a-z0-9._-]; never '+', never a lone '*'", () => {
    expect(splitPattern("dev*")).toEqual({ prefix: "dev", suffix: "" });
    expect(splitPattern("*-alerts")).toEqual({ prefix: "", suffix: "-alerts" });
    expect(splitPattern("dev-*-alerts")).toEqual({ prefix: "dev-", suffix: "-alerts" });
    for (const bad of ["*", "dev", "d*v*", "dev+*", "Dev*", "dev*@x", "dé*"]) expect(splitPattern(bad)).toBeNull();
  });
  test("a pattern that no routed local part can match is dead: its shortest match is not a local part", () => {
    for (const live of ["dev*", "*-alerts", "dev-*-alerts", "a.*.b", "x*", `${"a".repeat(31)}*${"b".repeat(32)}`]) expect([live, patternLive(splitPattern(live)!)]).toEqual([live, true]);
    for (const dead of ["*-", "-*", "x*.", ".*", "a..*", "*..b", `${"a".repeat(32)}*${"b".repeat(32)}`]) expect([dead, patternLive(splitPattern(dead)!)]).toEqual([dead, false]);
  });
  test("'*' stands for one or more of [a-z0-9._-]", () => {
    expect(patternMatches("dev*", "devops")).toBe(true);
    expect(patternMatches("dev*", "dev")).toBe(false);
    expect(patternMatches("dev*", "dev!x")).toBe(false);
    expect(patternMatches("dev-*-alerts", "dev-db-alerts")).toBe(true);
    expect(patternMatches("dev-*-alerts", "dev--alerts")).toBe(false);
    expect(patternMatches("*-alerts", "db-alerts")).toBe(true);
  });
});

describe("precedence", () => {
  const { table: t, errors } = table([exact("support", "ch_a"), pattern("dev*", "ch_b"), pattern("dev-*-alerts", "ch_c"), exact("devops", "ch_d"), exact("help", "ch_a")], catchAll("ch_e"));
  test("exact first, then the pattern with the longest literal part, then the catch-all", () => {
    expect(errors).toEqual([]);
    expect(routeFor(t, "support")!.route.channel).toBe("ch_a");
    expect(routeFor(t, "devops")!.route.channel).toBe("ch_d");
    expect(routeFor(t, "devbox")!.route.channel).toBe("ch_b");
    expect(routeFor(t, "dev-db-alerts")!.route.channel).toBe("ch_c");
    expect(routeFor(t, "random")!.route.channel).toBe("ch_e");
  });
  test("it says why, and which routes it beat", () => {
    const all = () => true;
    const m = routeFor(t, "dev-db-alerts")!;
    expect(m.beaten.map((b) => b.match)).toEqual(["dev*", "*"]);
    expect(explainMatch(m, all)).toEqual({ why: "no exact address, and the longest literal part (11) of the patterns that match", beaten: ["'dev-*-alerts' has a longer literal part", "the catch-all comes last"] });
    expect(explainMatch(routeFor(t, "devops")!, all).beaten).toEqual(["an exact address comes first", "the catch-all comes last"]);
    expect(explainMatch(routeFor(t, "random")!, all).why).toBe("no exact address or pattern matches");
  });
  test("a winner the reader cannot see is never named, nor its literal part's length", () => {
    const m = routeFor(t, "dev-db-alerts")!;
    const said = explainMatch(m, (r) => r.channel !== "ch_c");
    expect(said).toEqual({ why: "no exact address, and the most specific pattern that matches", beaten: ["a route with a longer literal part comes first", "the catch-all comes last"] });
    expect(JSON.stringify(said)).not.toMatch(/dev-|alerts|\d/);
  });
  test("no catch-all: an unmatched address has no route; a local part Mue would not send from never matches", () => {
    const { table: t2 } = table([exact("support", "ch_a"), pattern("dev*", "ch_b")]);
    expect(routeFor(t2, "random")).toBeNull();
    expect(routeFor(t, "a..b")).toBeNull();
    expect(routeFor(t, "odd!name")).toBeNull();
  });
  test("a channel's primary is its first exact route; patterns and the catch-all give none", () => {
    expect(primaryOf(t, "ch_a")).toBe("support");
    expect(primaryOf(t, "ch_b")).toBeNull();
    expect(primaryOf(t, "ch_e")).toBeNull();
  });
});

describe("overlaps are errors", () => {
  test("two exact routes for one address, naming both", () => {
    const { errors } = table([exact("support", "ch_a", { at: "routes[0]" }), exact("support", "ch_b", { at: "routes[3]" })]);
    expect(errors.map((e) => e.message)).toEqual(["routes[0] and routes[3] are both the exact address support"]);
  });
  test("two patterns of equal literal length that can match one local part, naming both and an example", () => {
    const { errors } = table([pattern("dev*", "ch_a", { at: "routes[1]" }), pattern("*ops", "ch_b", { at: "routes[2]" })]);
    expect(errors.map((e) => e.message)).toEqual(["routes[1] 'dev*' and routes[2] '*ops' have the same literal length (3) and both match devxops: make one more specific"]);
    expect(table([pattern("dev*", "ch_a"), pattern("dev*", "ch_a")]).errors).toHaveLength(1);
  });
  test("equal length but disjoint, or different lengths, are fine", () => {
    expect(table([pattern("dev*", "ch_a"), pattern("ops*", "ch_b")]).errors).toEqual([]);
    expect(table([pattern("dev*", "ch_a"), pattern("dev-*", "ch_b"), pattern("*-alerts", "ch_c")]).errors).toEqual([]);
    expect(table([pattern("a*z", "ch_a"), pattern("b*z", "ch_b")]).errors).toEqual([]);
    expect(table([pattern("a*z", "ch_a"), pattern("ab*y", "ch_b")]).errors).toEqual([]);
    // A prefix and a suffix that agree overlap: abxz.
    expect(table([pattern("a*z", "ch_a"), pattern("ab*", "ch_b")]).errors.map((e) => e.message)[0]).toMatch(/both match abxz/);
  });
});

describe("routes that change nothing are warnings", () => {
  test("a pattern a less specific one covers, landing the same way", () => {
    const { table: t } = table([pattern("dev*", "ch_a", { at: "routes[0]" }), pattern("dev-*", "ch_a", { at: "routes[1]" })]);
    expect(t.warnings).toEqual([`${F}: routes[1] 'dev-*' changes nothing: without it, every address it matches goes to #a through routes[0] 'dev*' with the same name and senders`]);
    // Another name or other senders: it does something.
    expect(table([pattern("dev*", "ch_a"), pattern("dev-*", "ch_a", { display_name: "Dev" })]).table.warnings).toEqual([]);
    expect(table([pattern("dev*", "ch_a"), pattern("dev-*", "ch_b")]).table.warnings).toEqual([]);
  });
  test("a route to the catch-all's channel that covers nothing else", () => {
    const { table: t } = table([pattern("x*", "ch_a", { at: "routes[0]" })], catchAll("ch_a"));
    expect(t.warnings).toEqual([`${F}: routes[0] 'x*' changes nothing: without it, every address it matches goes to #a through catch_all with the same name and senders`]);
    // A pattern between them landing elsewhere: removing it would change where some mail goes.
    expect(table([pattern("x*", "ch_b"), pattern("xy*", "ch_a")], catchAll("ch_a")).table.warnings).toEqual([]);
    // A channel's second exact address to the catch-all's channel; its first is where new threads are sent from.
    const two = table([exact("info", "ch_a", { at: "routes[0]" }), exact("hello", "ch_a", { at: "routes[1]" })], catchAll("ch_a")).table;
    expect(two.warnings).toEqual([`${F}: routes[1] 'hello' changes nothing: without it, hello goes to #a through catch_all with the same name and senders`]);
  });
});
