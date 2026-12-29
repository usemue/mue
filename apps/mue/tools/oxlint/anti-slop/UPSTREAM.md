# anti-slop, vendored

- Source: https://github.com/dmmulroy/anti-slop, commit `63dbb09f73438e550a6991dc6d778f979ffbf183` (2026-11-20), `src/`. MIT, see `LICENSE`.
- Taken: the six generic rules that `@cloudflare/oxlint-config` 0.2.0 does not carry (it has the other twelve as `quality/*` through `@nkzw/oxlint-config` 4.1.0), with the shared helpers they import (`shared/scope.ts`, `shared/function-parameters.ts`) and `vendor/eslint-stylistic` (which `require-readable-spacing` builds on). `index.ts` registers only these six.
- Left out: the twelve rules Cloudflare's config already has, the upstream tests, and the Effect rules (`src/effect`): only one Mue file imports `effect`.
- Changes from upstream: `index.ts` only.
- Updating: diff upstream `src/` from the commit above to the new one, port the changes to these files by hand (keep any local edits), and update the commit here. Keep `@oxlint/plugins` at exactly `oxlint`'s version in `apps/mue/package.json`.
