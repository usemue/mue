# A worker of Mue: one container is one ephemeral wrapper of a worker class (ADR 0014), linux/amd64.
# build-push.sh builds it from `git archive <commit>`, so the image holds exactly that commit, and adds an environment (ADR 0029)
# on top. It holds no secret: MUE_SERVER, MUE_CLASS_TOKEN and the providers' keys come in when a container starts (entrypoint.sh).
ARG BASE_IMAGE=debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

FROM ${BASE_IMAGE} AS base
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; cd /tmp \
 && curl -fsSLo bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
 && echo "${BUN_SHA256}  bun.zip" | sha256sum -c \
 && unzip -q bun.zip && install -m 0755 bun-linux-x64/bun /usr/local/bin/bun && rm -rf /tmp/*

# The mue CLI and wrapper, compiled as scripts/release.ts compiles them.
FROM base AS mue
ARG MUE_COMMIT
ARG MUE_BUILD_TIME
WORKDIR /src/apps/mue
COPY apps/mue/package.json apps/mue/bun.lock apps/mue/bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY apps/mue ./
RUN set -eu; case "${MUE_COMMIT:-}" in *[!0-9a-f]*|"") echo "MUE_COMMIT must be the full commit SHA" >&2; exit 1;; esac \
 && [ "${#MUE_COMMIT}" -eq 40 ] \
 && case "${MUE_BUILD_TIME:-}" in *[!0-9]*|"") echo "MUE_BUILD_TIME must be the commit's Unix time" >&2; exit 1;; esac \
 && version="$(bun -e 'console.log(require("./package.json").version)')+$(printf %.11s "$MUE_COMMIT")" \
 && bun build src/cli/main.ts --compile --minify --target=bun-linux-x64 --define "MUE_VERSION=\"$version\"" --define "MUE_BUILD_TIME=$MUE_BUILD_TIME" --outfile /out/mue \
 && /out/mue help >/dev/null

# What every agent needs. A step's own tools (a database, a compiler) belong in its environment's build.sh.
FROM base AS runner
ARG NODE_VERSION=24.24.0
ARG NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
ARG PNPM_VERSION=12.30.1
ARG CLAUDE_CODE_VERSION=2.1.352
ARG CODEX_VERSION=0.179.0
ARG T3_VERSION=0.1.17
ARG T3_SHA256=bf4f5fb427ccc44d980f67884252febc8f34f5902ac07734c1cac2b2b33f332e
ARG MUE_COMMIT
RUN apt-get update \
 && apt-get install -y --no-install-recommends git gh jq ripgrep python3 tini procps less openssh-client \
    chromium fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; cd /tmp \
 && curl -fsSLo node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "${NODE_SHA256}  node.tar.xz" | sha256sum -c \
 && tar -xJf node.tar.xz -C /usr/local --strip-components=1 --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE' \
 && rm -f node.tar.xz \
 && npm install -g --no-fund --no-audit "pnpm@${PNPM_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force
# T3 Code's self-contained Linux server (what the `t3` npm launcher downloads), run headless by the entrypoint.
RUN set -eu; cd /tmp \
 && curl -fsSLo t3.tar.gz "https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/t3-${T3_VERSION}-linux-x64.tar.gz" \
 && echo "${T3_SHA256}  t3.tar.gz" | sha256sum -c \
 && mkdir -p /opt/t3 && tar -xzf t3.tar.gz -C /opt/t3 --strip-components=1 && rm -f t3.tar.gz \
 && /opt/t3/t3 --version
COPY --from=mue /out/mue /usr/local/bin/mue
COPY apps/mue/runner/entrypoint.sh /usr/local/bin/mue-entrypoint
RUN useradd --create-home --home-dir /home/mue --shell /bin/bash --uid 10001 mue \
 && chmod 1777 /var/tmp \
 && printf '%s\n' "${MUE_COMMIT:-unknown}" > /etc/mue-commit
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    T3CODE_CLI_PATH=/opt/t3/t3 \
    CHROME_PATH=/usr/bin/chromium \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    DISABLE_AUTOUPDATER=1 \
    LANG=C.UTF-8
LABEL org.opencontainers.image.source="https://github.com/usemue/mue" \
      org.opencontainers.image.revision="${MUE_COMMIT}"
WORKDIR /home/mue
# tini is PID 1: it reaps T3's and the agents' children and passes SIGTERM (docker stop) to the wrapper. The entrypoint starts as
# root only to keep the container's environment (the class token) away from the mue user, then drops to it.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/mue-entrypoint"]
