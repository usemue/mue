// Edits to secrets.yaml from the Secrets page: definitions and grants only, never a value. Comments, the other secrets
// and the keys the form does not show (kind, owner) are kept; the result goes through a configuration draft.
import { isMap, parse, parseDocument } from "yaml";
import { SECRET_NAME, SECRET_VAR, secretVar } from "../domain/config.ts";
import { edit, unpadLists } from "../domain/yaml-edit.ts";
import type { SecretsFile } from "../schema/config.ts";

export const SECRETS_FILE = "secrets.yaml";
export const GRANT_NAMES = ["use", "reveal", "edit"] as const;

export interface SecretDefinition {
  description: string;
  /** The environment variable; the name's own (`secretVar`) is not written to the file. */
  var: string;
  agent_visible: boolean;
  script_env: boolean;
  /** `delivery: server`: Mue's own use alone. */
  server: boolean;
  grants: Record<(typeof GRANT_NAMES)[number], string[]>;
}

export const NEW_SECRET: SecretDefinition = { description: "", var: "", agent_visible: false, script_env: false, server: false, grants: { use: [], reveal: [], edit: [] } };

/** The definition of `name` in the file, or null when it has none. */
export function readSecret(source: string, name: string): SecretDefinition | null {
  const def = (parseDocument(source).toJS() as typeof SecretsFile.Type | null)?.[name];
  if (!def) return null;
  return {
    description: def.description ?? "", var: def.var ?? secretVar(name), agent_visible: !!def.agent_visible, script_env: !!def.script_env, server: def.delivery === "server",
    grants: { use: [...(def.grants?.use ?? [])], reveal: [...(def.grants?.reveal ?? [])], edit: [...(def.grants?.edit ?? [])] },
  };
}

/** Lists as these files write them (`[a, b]`, where the serializer pads), in a one-line `grants: { … }` too: the diff is the edit alone. */
const tidy = (text: string) => unpadLists(text).replace(/^\s+grants: \{.*\}/gm, (line) => line.replace(/\[ ([^[\]]*) \]/g, "[$1]"));

/** Writes the definition of `name`, touching only the keys that change; a new one goes last. */
export function upsertSecret(source: string, name: string, def: SecretDefinition): string {
  const was = readSecret(source, name) ?? { ...NEW_SECRET, var: secretVar(name) };
  return tidy(edit(source, (doc) => {
    if (!isMap(doc.getIn([name], true))) doc.setIn([name], doc.createNode({}));
    const put = (path: string[], value: unknown) => (value === undefined ? doc.deleteIn([name, ...path]) : doc.setIn([name, ...path], doc.createNode(value)));
    if (def.description !== was.description) put(["description"], def.description || undefined);
    if (def.var !== was.var) put(["var"], def.var === secretVar(name) ? undefined : def.var);
    for (const k of ["agent_visible", "script_env"] as const) if (def[k] !== was[k]) put([k], def[k] || undefined);
    if (def.server !== was.server) put(["delivery"], def.server ? "server" : undefined);
    for (const g of GRANT_NAMES) {
      if (def.grants[g].join() === was.grants[g].join()) continue;
      const list = doc.createNode(def.grants[g]);
      list.flow = true;
      if (def.grants[g].length) doc.setIn([name, "grants", g], list);
      else doc.deleteIn([name, "grants", g]);
    }
    const grants = doc.getIn([name, "grants"], true);
    if (isMap(grants) && !grants.items.length) doc.deleteIn([name, "grants"]);
    // A definition with nothing set stays `{}`; one with keys is written one per line.
    const node = doc.getIn([name], true);
    if (isMap(node) && !readSecret(source, name)) node.flow = !node.items.length;
  }, { lineWidth: 0 }));
}

/** Takes `name` out of the file; null (delete the file) when nothing is left, never a bare `{}` that a hand edit would trip over. */
export function removeSecret(source: string, name: string): string | null {
  const text = tidy(edit(source, (doc) => void doc.deleteIn([name]), { lineWidth: 0 }));
  if (Object.keys((parse(text) as object | null) ?? {}).length) return text;
  const comments = text.replace(/^\{\}\n?/m, "");
  return comments.trim() ? comments : null;
}

/** What is wrong with a new secret's name, or "". */
export function nameProblem(name: string): string {
  return SECRET_NAME.test(name) ? "" : "Use lower-case letters, digits and dashes, such as factory-api-key.";
}

export function varProblem(v: string): string {
  return SECRET_VAR.test(v) ? "" : "The variable: use capital letters, digits and underscores, not starting with a digit, such as FACTORY_API_KEY.";
}
