// What a wrapper says of the environments (ADR 0029) its machine has. Apart from `environments.ts` because the CLI and the web read it: it loads no configuration schema.

/** At most 40 characters: an image's tag holds the name, and a registry takes 128 for the whole tag. */
export const ENVIRONMENT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** An environment a wrapper's machine has: by name alone where its `host.yaml` says so (host mode, nothing is built), with the `hash` its image was built from where the image does. */
export interface AdvertisedEnvironment { name: string; hash?: string }

/** The environments in a wrapper's advert (or an image's own file), each name once, with a hash if any entry has one; what is no environment is left out. */
export function advertisedEnvironments(value: unknown): AdvertisedEnvironment[] {
  const out = new Map<string, AdvertisedEnvironment>();
  for (const e of Array.isArray(value) ? (value as unknown[]) : []) {
    const { name, hash } = (e ?? {}) as { name?: unknown; hash?: unknown };
    if (typeof name !== "string" || !ENVIRONMENT_NAME.test(name)) continue;
    const built = typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) ? hash : out.get(name)?.hash;
    out.set(name, { name, ...(built ? { hash: built } : {}) });
  }
  return [...out.values()];
}

/** A hash as it is shown. */
export const shortHash = (hash: string): string => hash.slice(0, 12);

/** The environments a wrapper has, in words: ``media, video (built from 0a1b2c3d4e5f)``. */
export const environmentsText = (list: readonly AdvertisedEnvironment[]): string => list.map((e) => (e.hash ? `${e.name} (built from ${shortHash(e.hash)})` : e.name)).join(", ");
