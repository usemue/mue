import { expect, test } from "bun:test";
import { parse } from "yaml";
import { nameProblem, NEW_SECRET, readSecret, removeSecret, upsertSecret, varProblem, type SecretDefinition } from "../src/web/secrets-yaml.ts";

const def = (o: Partial<SecretDefinition> = {}): SecretDefinition => ({ ...NEW_SECRET, var: "FACTORY_API_KEY", ...o });

test("a first secret starts the file: only what is set is written, the default variable is not", () => {
  const text = upsertSecret("", "factory-api-key", def({ description: "Factory: tests", agent_visible: true, grants: { use: ["member:codex", "team:eng"], reveal: ["member:codex"], edit: [] } }));
  expect(text).toBe(`factory-api-key:
  description: "Factory: tests"
  agent_visible: true
  grants:
    use: [member:codex, team:eng]
    reveal: [member:codex]
`);
  expect(readSecret(text, "factory-api-key")).toEqual(def({ description: "Factory: tests", agent_visible: true, grants: { use: ["member:codex", "team:eng"], reveal: ["member:codex"], edit: [] } }));
  expect(parse(upsertSecret("", "bare", { ...NEW_SECRET, var: "BARE" }))).toEqual({ bare: {} });
});

const FILE = `# Kept: how these are rotated
gh-token:
  kind: api_key # kept
  description: GitHub token
  owner: ada
  grants: { use: [member:codex], reveal: [member:codex, member:ada], edit: [member:ada] }

other: {}
`;

test("an edit keeps comments, the other secrets and the keys the form does not show", () => {
  const was = readSecret(FILE, "gh-token")!;
  const text = upsertSecret(FILE, "gh-token", { ...was, var: "GITHUB_TOKEN", script_env: true, grants: { ...was.grants, use: ["team:eng"], edit: [] } });
  expect(text).toContain("# Kept: how these are rotated");
  expect(text).toContain("kind: api_key # kept");
  expect(parse(text)).toEqual({
    "gh-token": { kind: "api_key", description: "GitHub token", owner: "ada", var: "GITHUB_TOKEN", script_env: true, grants: { use: ["team:eng"], reveal: ["member:codex", "member:ada"] } },
    other: {},
  });
  expect(upsertSecret(FILE, "gh-token", was)).toBe(FILE);
  // Back to the default variable, no description and no grants: the keys go.
  const bare = upsertSecret(text, "gh-token", { description: "", var: "GH_TOKEN", agent_visible: false, script_env: false, server: false, grants: { use: [], reveal: [], edit: [] } });
  expect(parse(bare)["gh-token"]).toEqual({ kind: "api_key", owner: "ada" });
});

test("a secret for Mue's own use says so, and stops saying so", () => {
  const own = def({ var: "GOOGLE_OAUTH", description: "Google sign-in", server: true });
  const text = upsertSecret("", "google-oauth", own);
  expect(text).toBe("google-oauth:\n  description: Google sign-in\n  delivery: server\n");
  expect(readSecret(text, "google-oauth")).toEqual(own);
  expect(parse(upsertSecret(text, "google-oauth", { ...own, server: false }))).toEqual({ "google-oauth": { description: "Google sign-in" } });
  // Written out, the default stays as written.
  const env = "x:\n  delivery: env\n";
  expect(upsertSecret(env, "x", { ...readSecret(env, "x")!, description: "X" })).toBe(`${env}  description: X\n`);
});

test("adding a secret changes no other line", () => {
  expect(upsertSecret(FILE, "new-one", { ...NEW_SECRET, var: "NEW_ONE", description: "New" })).toBe(`${FILE}new-one:\n  description: New\n`);
});

test("removing keeps the rest, and a new secret can follow", () => {
  const text = removeSecret(FILE, "other")!;
  expect(parse(text)).toEqual({ "gh-token": parse(FILE)["gh-token"] });
  expect(text).toContain("# Kept: how these are rotated");
  expect(removeSecret("one: {}\n", "one")).toBeNull();
  const comments = removeSecret("# Ours\n\none: {}\n", "one")!;
  expect(comments).toBe("# Ours\n\n");
  expect(upsertSecret(comments, "two", { ...NEW_SECRET, var: "TWO", description: "Two" })).toBe("# Ours\n\ntwo:\n  description: Two\n");
});

test("names and variables are checked by the compiler's own rules", () => {
  expect(nameProblem("factory-api-key")).toBe("");
  for (const bad of ["", "FACTORY_API_KEY", "-x", "a b"]) expect(nameProblem(bad)).toContain("lower-case");
  expect(varProblem("X_1")).toBe("");
  for (const bad of ["", "x", "1X", "A-B"]) expect(varProblem(bad)).toContain("capital");
  expect(varProblem("1X")).toContain("not starting with a digit");
});
