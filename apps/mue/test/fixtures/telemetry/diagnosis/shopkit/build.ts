// Production build: one minified browser bundle with an external source map and a content-hashed name.
import { rmSync } from "node:fs";

rmSync("./dist", { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: ["./src/main.ts"],
  outdir: "./dist",
  target: "browser",
  format: "iife",
  minify: true,
  sourcemap: "external",
  naming: "[name]-[hash].[ext]",
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
for (const output of result.outputs) console.log(output.path);
