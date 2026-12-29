// `bun run lint`: Cloudflare's Oxlint preset plus the anti-slop rules it lacks (vendored in tools/oxlint/anti-slop).
// It is a measurement, not a gate: it is not part of `bun run check` or CI, and a weekly step
// outside this folder counts its findings by rule and file, to pick what to refactor.
import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...cloudflare.ignorePatterns, "dist/**", "tools/oxlint/anti-slop/**"],
  jsPlugins: [{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" }],
  rules: {
    "anti-slop/no-module-mocking": "error",
    "anti-slop/no-runtime-typeof": "error",
    "anti-slop/no-shape-in-symbol-names": "error",
    "anti-slop/no-unknown-parameters": "error",
    "anti-slop/require-readable-spacing": "error",
    "anti-slop/require-safety-comment-for-type-assertion": "error",
  },
  overrides: [
    {
      // The web UI is Solid, not React: these rules model React's props and render cycle (Solid writes `class` and
      // `on:*`, and a component body runs once), so every hit would be noise. The DOM-level ones stay on.
      files: ["**/*.tsx"],
      rules: {
        "react/no-unknown-property": "off",
        "react/refs": "off",
        "react/immutability": "off",
        "react/purity": "off",
        "react/static-components": "off",
      },
    },
  ],
});
