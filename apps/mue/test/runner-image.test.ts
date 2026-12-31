// The runner image's two scripts (runner/, ADR 0029), with stubs for every program they call: build-push.sh builds a commit and
// nothing else, reaches AWS for ECR alone and keeps secrets out; entrypoint.sh keeps the class token from boot.sh and says
// goodbye when the wrapper never starts. A real image is built and run by hand (docs/agents.md).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUNNER = new URL("../runner", import.meta.url).pathname;
const HASH = "0123456789abcdef".repeat(4);
let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "mue-runner-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A folder of programs that stand in for the real ones, each a bash script. */
function stubs(dir: string, programs: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(programs)) {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}
/** This process's environment without anything of Mue's, which a run of a Mue thread has. */
const clean = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MUE_") && !k.endsWith("_API_KEY") && k !== "GH_TOKEN")) as Record<string, string>;
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

describe("build-push.sh", () => {
  let repo: string, commit: string, bin: string, runs = 0;
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, env: { ...clean(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  beforeAll(() => {
    repo = join(tmp, "repo");
    cpSync(RUNNER, join(repo, "apps/mue/runner"), { recursive: true });
    writeFileSync(join(repo, "apps/mue/package.json"), '{"version":"0.1.0"}\n');
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "a");
    commit = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "apps/mue/uncommitted.txt"), "not in the image");
    bin = stubs(join(tmp, "build-bin"), {
      aws: 'echo "aws $*" >>"$LOG"; echo ecr-password',
      mue: `echo "mue $*" >>"$LOG"; mkdir -p "$5"; for f in environment.yaml build.sh boot.sh prepare.sh; do echo "$f" >"$5/$f"; done; printf 'exported 4 files\\nhash ${HASH}\\n'`,
      docker: `echo "docker $*" >>"$LOG"
case "$1 $2" in
  "login "*) cat >/dev/null ;; # to the end, as the real one: aws would get a SIGPIPE
  "buildx imagetools") if [ -n "$THERE" ] || [ -e "$LOG.pushed" ]; then echo sha256:feed; else echo "\${REFUSAL:-ERROR: $4: not found}" >&2; exit 1; fi ;;
  "buildx build") cp -r "\${@: -1}" "$LOG.context"; touch "$LOG.pushed" ;;
  "image inspect") echo sha256:beef ;;
esac`,
    });
  });
  const build = (args: string[], env: Record<string, string> = {}) => {
    const log = join(tmp, `build-${++runs}`);
    const p = Bun.spawnSync([join(repo, "apps/mue/runner/build-push.sh"), ...args], { cwd: tmp, env: { ...clean(), PATH: `${bin}:${process.env["PATH"]}`, LOG: log, THERE: "", ...env } });
    const calls = read(log).split("\n").filter(Boolean);
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), calls, context: `${log}.context`, build: calls.find((c) => c.startsWith("docker buildx build")) };
  };

  test("refuses before it builds: a short commit, an unknown one, a target with a tag, a stray option", () => {
    for (const [args, why] of [
      [[commit.slice(0, 11), "--local"], "full 40-character commit SHA"],
      [["0".repeat(40), "--local"], "not in this repository"],
      [[commit, "ghcr.io/you/mue-runner:latest"], "without a tag"],
      [[commit, "--local", "--secret", "id=npm,src=/x"], "pass --environment too"],
      [[commit, "--local", "--environment", "media", "--secret", "src=/x"], "needs an id"],
      [[commit, "--local", "--environment"], "Usage:"],
      [[commit, "--local", "--push", "x"], "Usage:"],
    ] as const) {
      const r = build([...args]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain(why);
      expect(r.build).toBeUndefined();
    }
  });

  test("--local builds the commit, not the checkout, and calls no registry", () => {
    const r = build([commit, "--local"]);
    expect(r.err).toBe("");
    expect(r.out).toBe(`built mue-runner:${commit}\nimage ID sha256:beef\n`);
    expect(r.build).toContain(`--target runner --build-arg MUE_COMMIT=${commit} --build-arg MUE_BUILD_TIME=${git("show", "-s", "--format=%ct", commit)} -t mue-runner:${commit} --load`);
    expect(readdirSync(join(r.context, "apps/mue")).sort()).toEqual(["package.json", "runner"]);
    expect(r.calls.some((c) => /^(aws|mue)|imagetools|login/.test(c))).toBe(false);
  });

  test("an environment goes on top, with its hash, and without prepare.sh", () => {
    const r = build([commit, "ghcr.io/you/mue-runner", "--environment", "media", "--secret", "id=npm,src=/x/npmrc", "--cache", "ghcr.io/you/cache"]);
    const image = `ghcr.io/you/mue-runner:env-media-${HASH.slice(0, 12)}-${commit}`;
    expect(r.out).toBe(`pushed ${image}\ndigest sha256:feed\n`);
    for (const part of ["--target environment", `-t ${image}`, "--secret id=npm,src=/x/npmrc", "--cache-from type=registry,ref=ghcr.io/you/cache", "--push"]) expect(r.build).toContain(part);
    expect(readdirSync(join(r.context, "environment")).sort()).toEqual(["boot.sh", "build.sh", "environment.yaml"]);
    expect(JSON.parse(read(join(r.context, "environment.json")))).toEqual({ name: "media", hash: HASH });
    expect(read(join(r.context, "Dockerfile"))).toEndWith(`
FROM runner AS environment
COPY environment/ /etc/mue/environment/
RUN --mount=type=secret,id=npm,required=true cd / && bash /etc/mue/environment/build.sh
COPY environment.json /etc/mue/environment.json
`);
    expect(r.calls.some((c) => c.startsWith("aws"))).toBe(false);
  });

  test("the longest name still fits in a tag", () => {
    const r = build([commit, "--local", "--environment", "m".repeat(40)]);
    expect(/-t mue-runner:(\S+)/.exec(r.build!)![1]!.length).toBeLessThanOrEqual(128);
  });

  test("a tag already in the registry is not built again; a registry that does not answer stops it", () => {
    const there = build([commit, "ghcr.io/you/mue-runner"], { THERE: "1" });
    expect(there).toMatchObject({ code: 0, build: undefined, out: `ghcr.io/you/mue-runner:${commit} is already there\ndigest sha256:feed\n` });
    const down = build([commit, "ghcr.io/you/mue-runner"], { REFUSAL: "dial tcp: connection refused" });
    expect(down).toMatchObject({ code: 1, build: undefined });
    expect(down.err).toContain("connection refused");
    // Some registries say this of a repository that is not made until the first push.
    expect(build([commit, "ghcr.io/you/mue-runner"], { REFUSAL: "denied: requested access to the resource is denied" }).build).toBeDefined();
  });

  test("ECR alone is signed in to through AWS, in its own region, before it is asked", () => {
    const r = build([commit, "123456789012.dkr.ecr.ca-central-1.amazonaws.com/mue-runner"]);
    expect(r.code).toBe(0);
    expect(r.calls.slice(1, 4)).toEqual([
      expect.stringMatching(/^(aws ecr get-login-password --region ca-central-1|docker login)/),
      expect.stringMatching(/^(aws ecr get-login-password --region ca-central-1|docker login --username AWS --password-stdin 123456789012\.dkr\.ecr\.ca-central-1\.amazonaws\.com$)/),
      expect.stringContaining("imagetools inspect"),
    ]);
    expect(r.calls.join("\n")).not.toContain("ecr-password");
  });
});

describe("entrypoint.sh", () => {
  const SECRET = `mft_${"s3cr3t".repeat(6)}`;
  let runs = 0;
  /** The entrypoint, with its fixed paths moved under a folder of this test's and every program it calls a stub. */
  function container(o: { boot?: string; uid?: number; env?: Record<string, string> } = {}) {
    const dir = join(tmp, `container-${++runs}`), home = join(dir, "home"), etc = join(dir, "etc-mue"), log = join(dir, "calls");
    mkdirSync(join(home, ".t3/userdata"), { recursive: true });
    writeFileSync(join(home, ".t3/userdata/server-runtime.json"), "{}");
    mkdirSync(join(etc, "environment"), { recursive: true });
    if (o.boot !== undefined) writeFileSync(join(etc, "environment/boot.sh"), o.boot);
    const script = join(dir, "entrypoint.sh");
    writeFileSync(script, read(join(RUNNER, "entrypoint.sh")).replaceAll("/etc/mue", etc).replaceAll("/home/mue", home));
    // Each but setpriv notes the user it runs as: root, unless setpriv started it or what called it.
    const noted = Object.fromEntries(Object.entries({
      id: `[ "$1" = -u ] && echo ${o.uid ?? 0} || echo mue`,
      cat: 'exec /bin/cat "$@"',
      git: "exit 0",
      gh: "exit 0",
      jq: "echo '{}'",
      t3: "exec sleep 3",
      curl: 'case "$*" in *host/bye*) echo "bye $* < $(cat)" >>"$LOG" ;; esac',
      mue: `echo "mue $* token=\${MUE_CLASS_TOKEN:+given}" >>"$LOG"
case "$2" in enrol) [ -z "$REFUSED" ] || exit 4; echo session-1 >"$HOME/.mue/host/token" ;; esac`,
    }).map(([name, body]) => [name, `echo "\${RAN_AS:-root} ${name} $*" >>"$LOG.users"\n${body}`]));
    const bin = stubs(join(dir, "bin"), {
      ...noted,
      setpriv: 'while [ "$1" != -- ]; do case "$1" in --reuid=*) export RAN_AS=${1#*=} ;; esac; shift; done; shift; exec "$@"',
    });
    /** Starts it: a second time is `docker start` of the stopped container, over what the first left. */
    const start = () => {
      const p = Bun.spawn(["bash", script], {
        stdout: "pipe", stderr: "pipe",
        env: { ...clean(), PATH: `${bin}:${process.env["PATH"]}`, LOG: log, DIR: dir, REFUSED: "", T3CODE_CLI_PATH: join(bin, "t3"), MUE_SERVER: "https://mue.example.com", MUE_CLASS_TOKEN: SECRET, ...o.env },
      });
      const done = (async () => {
        const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        expect(out + err).not.toContain(SECRET);
        return { code, err, calls: read(log).split("\n").filter(Boolean), users: read(`${log}.users`).split("\n").filter(Boolean), bootLog: read(join(home, ".mue/boot.log")) };
      })();
      return { p, done };
    };
    return { dir, start, ...start() };
  }
  const BYE = expect.stringMatching(/^bye .*\{"reason":"terminate"\} https:\/\/mue\.example\.com\/v1\/host\/bye < header = "Authorization: Bearer session-1"$/);

  test("names what is missing, and refuses bad settings, without printing the token", async () => {
    expect((await container({ env: { MUE_SERVER: "", MUE_CLASS_TOKEN: "" } }).done).err).toContain("missing required environment: MUE_SERVER MUE_CLASS_TOKEN");
    for (const [env, why] of [
      [{ MUE_SERVER: `https://mue.example.com/?t=${SECRET}` }, "MUE_SERVER must be an http(s) origin"],
      [{ MUE_CAPACITY: "0" }, "MUE_CAPACITY must be"],
      [{ MUE_RUNTIME_MODE: "full access; rm" }, "MUE_RUNTIME_MODE must be"],
      [{ MUE_ONCE: "yes" }, "MUE_ONCE must be"],
      [{ MUE_IDLE_TIMEOUT: "0m" }, "MUE_IDLE_TIMEOUT must be"],
      [{ MUE_WORKER_NAME: "bad name" }, "the wrapper name must be"],
    ] as const) {
      const r = await container({ env }).done;
      expect(r).toMatchObject({ code: 64, calls: [] });
      expect(r.err).toContain(why);
    }
  });

  test("boot.sh runs after the enrolment, without the class token, and before the wrapper", async () => {
    const r = await container({ boot: 'echo "boot token=${MUE_CLASS_TOKEN:-none} key=$ANTHROPIC_API_KEY" | tee -a "$LOG"\n', env: { ANTHROPIC_API_KEY: "key-1" } }).done;
    expect(r.calls).toEqual([
      "mue host setup --server https://mue.example.com token=",
      expect.stringMatching(/^mue host enrol .* token=given$/),
      "boot token=none key=key-1",
      "mue host run token=",
    ]);
    expect(r.code).toBe(0);
    // What it printed could hold a key: it stays in the container.
    expect(r.bootLog).toContain("key-1");
    expect(r.err).not.toContain("key-1");
  });

  test("no boot.sh: the wrapper starts, and nothing says goodbye", async () => {
    const r = await container().done;
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual(["mue host setup", "mue host enrol", "mue host run"]);
  });

  test("MUE_ONCE and MUE_IDLE_TIMEOUT reach the wrapper", async () => {
    const last = async (env: Record<string, string>) => (await container({ env }).done).calls.at(-1);
    expect(await last({ MUE_ONCE: "1", MUE_IDLE_TIMEOUT: "5m" })).toBe("mue host run --once --idle-timeout 5m token=");
    expect(await last({ MUE_ONCE: "0" })).toBe("mue host run token=");
  });

  test("a failed boot.sh gives back the wrapper's place, and no wrapper starts", async () => {
    const r = await container({ boot: "echo oops\nexit 7\n" }).done;
    expect(r.code).toBe(64);
    expect(r.err).toContain("boot.sh failed with exit code 7");
    expect(r.err).not.toContain("oops");
    expect(r.calls.slice(2)).toEqual([BYE]);
  });

  // boot.sh owns that home: a token file or a .curlrc it wrote must not steer a program that can read the class token.
  test("once boot.sh starts, nothing runs as root, the goodbye included", async () => {
    for (const exit of [0, 7]) {
      const r = await container({ boot: `echo "boot.sh starts" >>"$LOG.users"\nexit ${exit}\n` }).done;
      const after = r.users.slice(r.users.indexOf("boot.sh starts") + 1);
      expect(after.map((u) => u.split(" ").slice(0, 2).join(" "))).toContain(exit ? "mue curl" : "mue mue");
      expect(after.filter((u) => !u.startsWith("mue "))).toEqual([]);
      expect(r.users.join("\n")).not.toContain("session-1");
    }
  });

  // An agent's run can leave a ~/.curlrc or a ~/.bash_profile, which what starts next would read beside the class token.
  test("a container that ran before is refused, with nothing run as mue", async () => {
    for (const o of [{}, { boot: "exit 7\n" }]) {
      const c = container(o);
      const first = await c.done;
      expect(first.calls).toContainEqual(expect.stringMatching(/^mue host enrol .* token=given$/));
      const again = await c.start().done;
      expect(again.code).toBe(64);
      expect(again.err).toContain("this container ran before");
      expect(again.calls).toEqual(first.calls);
      const asMue = (users: string[]) => users.filter((u) => u.startsWith("mue "));
      expect(asMue(again.users)).toEqual(asMue(first.users));
    }
  });

  test("a SIGTERM while boot.sh runs gives it back at once", async () => {
    const c = container({ boot: 'touch "$DIR/booting"; exec sleep 3\n' });
    while (!existsSync(join(c.dir, "booting"))) await Bun.sleep(10);
    c.p.kill("SIGTERM");
    const r = await c.done;
    expect(r.code).toBe(143);
    expect(r.calls.slice(2)).toEqual([BYE]);
  });

  test("a refused enrolment has no place to give back", async () => {
    const r = await container({ boot: "exit 0\n", env: { REFUSED: "1" } }).done;
    expect(r.code).toBe(4);
    expect(r.calls).toHaveLength(2);
  });

  test("not started as root: refused before the enrolment with a boot.sh, which could read the token, and only warned of without", async () => {
    const refused = await container({ uid: 10001, boot: "exit 0\n" }).done;
    expect(refused).toMatchObject({ code: 64, calls: [] });
    expect(refused.err).toContain("must start as root");
    const warned = await container({ uid: 10001 }).done;
    expect(warned.code).toBe(0);
    expect(warned.err).toContain("the class token stays readable");
  });
});
