import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// test/browser/run.sh starts a throwaway server. Run a copy of it with a stub `bun` that records the environment the
// server would start with, then exits: an inherited outside database or uploads store must not reach the server.
describe("test/browser/run.sh keeps its server's storage under its own MUE_HOME", () => {
  test("an inherited MUE_DATABASE_URL, MUE_UPLOADS and MUE_UPLOADS_ENDPOINT never reach the server", () => {
    const root = mkdtempSync(join(tmpdir(), "mue-runsh-"));
    try {
      const app = join(root, "app");
      mkdirSync(join(app, "test/browser"), { recursive: true });
      mkdirSync(join(app, "dist/web"), { recursive: true });
      copyFileSync(join(import.meta.dir, "browser/run.sh"), join(app, "test/browser/run.sh"));
      writeFileSync(join(app, "test/browser/probe.mjs"), "");
      writeFileSync(join(app, "dist/web/index.html"), "");
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "bun"), `#!/usr/bin/env bash\nenv > "$PROBE_ENV"\nexit 1\n`);
      chmodSync(join(bin, "bun"), 0o755);
      const outside = join(root, "outside-uploads");
      mkdirSync(outside);
      const homes = join(root, "tmp");
      mkdirSync(homes);
      const probe = join(root, "env.txt");

      const r = Bun.spawnSync(["bash", join(app, "test/browser/run.sh"), "probe"], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env["PATH"]}`,
          TMPDIR: homes,
          PROBE_ENV: probe,
          MUE_DATABASE_URL: "postgres://outside@127.0.0.1:1/outside",
          MUE_UPLOADS: outside,
          MUE_UPLOADS_ENDPOINT: "http://127.0.0.1:1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      // The stub server exits at once, so run.sh fails; it still started it with a cleaned environment.
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("the server exited");
      const seen = Object.fromEntries(readFileSync(probe, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      expect(seen["MUE_DATABASE_URL"]).toBeUndefined();
      expect(seen["MUE_UPLOADS"]).toBeUndefined();
      expect(seen["MUE_UPLOADS_ENDPOINT"]).toBeUndefined();
      expect(seen["MUE_HOME"]?.startsWith(`${homes}/mue-browser-`)).toBe(true);
      expect(seen["MUE_HOST"]).toBe("127.0.0.1");
      // Nothing written outside, and the throwaway home is gone.
      expect(readdirSync(outside)).toEqual([]);
      expect(existsSync(seen["MUE_HOME"]!)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
