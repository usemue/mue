// The seed configuration: files under apps/mue/seed with installation tokens filled in.
// Only {{owner}}, {{owner_name}} and {{id:<name>}} are replaced; other {{…}} are channel templates.
import { newId } from "../domain/ids.ts";
import type { Files } from "../domain/config.ts";

const SEED_DIR = new URL("../../seed/", import.meta.url).pathname;

export async function seedFiles(owner: { handle: string; name: string }): Promise<Files> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(owner.handle)) throw new Error("owner handle: lower-case letters, digits and dashes");
  const ids = new Map<string, string>();
  const idFor = (name: string) => {
    if (!ids.has(name)) ids.set(name, newId(name.startsWith("ch_") ? "ch" : "mb"));
    return ids.get(name)!;
  };
  const files: Files = {};
  for (const rel of [...new Bun.Glob("**/*").scanSync(SEED_DIR)].sort()) {
    const text = await Bun.file(SEED_DIR + rel).text();
    const path = rel === "people/members/_owner.yaml" ? `people/members/${owner.handle}.yaml` : rel;
    files[path] = text
      .replaceAll("{{owner}}", owner.handle)
      .replaceAll("{{owner_name}}", owner.name.replace(/"/g, ""))
      .replace(/\{\{id:([a-z_]+)\}\}/g, (_, n: string) => idFor(n));
  }
  return files;
}
