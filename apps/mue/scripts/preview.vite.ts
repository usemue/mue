// preview.sh's UI: the usual Vite set-up, in front of its throwaway server ($MUE_PORT), with its cache in $MUE_HOME.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin, UserConfig } from "vite";
import base from "../vite.config.ts";

const { MUE_PORT, MUE_HOME, PORT } = process.env;
const api = `http://127.0.0.1:${MUE_PORT}`;
const token = () => JSON.parse(readFileSync(`${MUE_HOME}/cli/config.json`, "utf8")).token as string;

/** Only what the UI is made of: by default Vite hands out any file of the checkout, under /@fs/. */
const ui = ["../src", "../node_modules"].map((d) => fileURLToPath(new URL(d, import.meta.url)));

/** A page asked for without a session goes through a fresh login link: one link works once, and people look from several devices. As @demo, a plain member: the token here is the owner's (preview.sh). */
const signIn: Plugin = {
  name: "mue-preview-sign-in",
  configureServer(server) {
    // Vite's own endpoint, which starts an editor on this machine.
    server.middlewares.use("/__open-in-editor", (_req, res) => void res.writeHead(404).end());
    server.middlewares.use(async (req, res, next) => {
      if (!req.headers.accept?.includes("text/html") || req.url?.startsWith("/login") || req.url?.startsWith("/v1/")) return next();
      try {
        const me = await fetch(`${api}/v1/me`, { headers: { cookie: req.headers.cookie ?? "" } });
        if (me.status !== 401) return next();
        const r = await fetch(`${api}/v1/auth/tickets`, { method: "POST", headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" }, body: JSON.stringify({ purpose: "login", handle: "demo" }) });
        const { url } = await r.json() as { url: string };
        res.writeHead(302, { location: `/login${new URL(url).search}` }).end();
      } catch (e) {
        next(e);
      }
    });
  },
};

export default {
  ...base,
  cacheDir: `${MUE_HOME}/vite`,
  plugins: [signIn, ...(base as UserConfig).plugins!],
  server: { host: "127.0.0.1", port: Number(PORT), strictPort: true, fs: { allow: ui }, proxy: { "/v1": { target: api, ws: true }, "/login": { target: api } } },
} satisfies UserConfig;
