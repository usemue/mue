declare const MUE_VERSION: string | undefined;
declare const MUE_BUILD_TIME: number | undefined;

/** Set at compile time by scripts/release.ts; "dev" when run from source. */
export const VERSION = typeof MUE_VERSION === "string" ? MUE_VERSION : "dev";
/** The built commit's time (Unix seconds), set beside VERSION at compile time; null when run from source. */
export const BUILD_TIME = typeof MUE_BUILD_TIME === "number" ? MUE_BUILD_TIME : null;
