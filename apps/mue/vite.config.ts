import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { execFileSync } from "node:child_process";

export default defineConfig({
  root: "src/web",
  plugins: [solid(), {
    name: "mue-ui-version",
    transformIndexHtml: () => [{ tag: "meta", attrs: { name: "mue-ui-commit", content: execFileSync("git", ["rev-parse", "HEAD"]).toString().trim() } }],
  }],
  // licenses.md: the licences of the npm packages in the bundle, whose notices must go with it.
  build: { outDir: "../../dist/web", emptyOutDir: true, target: "es2022", license: { fileName: "licenses.md" } },
  server: {
    host: true,
    port: 5174,
    proxy: { "/v1": { target: "http://localhost:7420", ws: true }, "/login": "http://localhost:7420" },
  },
});
