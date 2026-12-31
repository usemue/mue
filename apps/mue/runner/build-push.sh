#!/bin/bash
# Builds a worker image (Dockerfile) from <commit> of this repository, with an environment (ADR 0029) on top, and pushes it.
#
#   build-push.sh <full commit SHA> <repository>|--local [--environment <name>] [--secret id=<id>,src=<file>]… [--cache <reference>]
#
#   <repository>    any OCI registry's, without a tag: ghcr.io/you/mue-runner. Sign in first (docker login); for Amazon ECR
#                   this script does, with your AWS credentials.
#   --local         build only, as mue-runner:<tag> on this machine
#   --environment   the environment as the server you are signed in to has it now (mue environment export). Without it, the
#                   image is the runner alone.
#   --secret        for build.sh, as `docker build --secret` takes it. build.sh reads it in /run/secrets/<id>; no layer keeps it.
#   --cache         an image reference in a registry where BuildKit keeps its layers between machines
#
# The tag is env-<name>-<hash>-<commit>, or <commit> for the runner alone. One already in the registry is not built again.
# Needs git, Docker with buildx and, with --environment, a signed-in `mue`.
set -euo pipefail
umask 022 # what is staged below is copied into the image with its modes
die() { echo "$*" >&2; exit 1; }
usage() { die "Usage: build-push.sh <full commit SHA> <repository>|--local [--environment <name>] [--secret id=<id>,src=<file>]… [--cache <reference>]"; }

[ $# -ge 2 ] || usage
commit=$1 target=$2
shift 2
name='' cache='' mounts='' build=()
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] && [ -n "$2" ] || usage
  case $1 in
    --environment) name=$2 ;;
    --cache) cache=$2 ;;
    --secret)
      [[ "$2" =~ (^|,)id=([A-Za-z0-9_.-]+)(,|$) ]] || die "--secret needs an id: --secret id=<id>,src=<file>"
      mounts+="--mount=type=secret,id=${BASH_REMATCH[2]},required=true "
      build+=(--secret "$2") ;;
    *) usage ;;
  esac
  shift 2
done
[ -z "$mounts" ] || [ -n "$name" ] || die "--secret is for an environment's build.sh: pass --environment too"

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "Pass the full 40-character commit SHA to build, not '$commit'"
git -C "$root" cat-file -e "$commit^{commit}" 2>/dev/null || die "Commit $commit is not in this repository; fetch it first"
git -C "$root" cat-file -e "$commit:apps/mue/runner/Dockerfile" 2>/dev/null || die "Commit $commit is from before the runner image was here"
[ "$target" = --local ] || [[ "$target" =~ ^[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+$ ]] || die "Pass a repository without a tag, such as ghcr.io/you/mue-runner, or --local"
docker buildx version >/dev/null 2>&1 || die "Docker's buildx plugin is missing: https://docs.docker.com/build/install-buildx/"

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
tag=$commit stop=runner
if [ -n "$name" ]; then
  exported=$(mue environment export "$name" --dir "$stage/environment")
  hash=$(sed -n 's/^hash //p' <<<"$exported")
  [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || die "mue environment export printed no hash; upgrade it: mue upgrade"
  # Twelve characters of the hash, as Mue shows it: a tag has room for 128 in all. The image holds the whole one.
  tag=env-$name-${hash:0:12}-$commit stop=environment
  # Each claim gets prepare.sh from its thread's own revision, and the hash does not cover it: a copy here could be an old one.
  rm -f "$stage/environment/prepare.sh"
  printf '{"name":"%s","hash":"%s"}\n' "$name" "$hash" >"$stage/environment.json"
fi

image=mue-runner:$tag
if [ "$target" != --local ]; then
  image=$target:$tag
  if [[ "$target" =~ ^[0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com/ ]]; then
    aws ecr get-login-password --region "${BASH_REMATCH[1]}" | docker login --username AWS --password-stdin "${target%%/*}" >/dev/null
  fi
  if found=$(docker buildx imagetools inspect "$image" --format '{{.Manifest.Digest}}' 2>"$stage/refusal"); then
    echo "$image is already there"
    echo "digest $found"
    exit 0
  fi
  # A registry may answer "denied" for a repository that does not exist yet; without the right to push, the push below fails.
  grep -qiE 'not found|manifest unknown|name unknown|denied|unauthorized|forbidden' "$stage/refusal" || die "Could not ask the registry for $image: $(cat "$stage/refusal")"
fi

git -C "$root" archive "$commit" apps/mue | tar -x -C "$stage"
cp "$stage/apps/mue/runner/Dockerfile" "$stage/Dockerfile"
[ -z "$name" ] || cat >>"$stage/Dockerfile" <<END

FROM runner AS environment
COPY environment/ /etc/mue/environment/
RUN ${mounts}cd / && bash /etc/mue/environment/build.sh
COPY environment.json /etc/mue/environment.json
END
[ -z "$cache" ] || build+=(--cache-from "type=registry,ref=$cache" --cache-to "type=registry,ref=$cache,mode=max,image-manifest=true,oci-mediatypes=true")
if [ "$target" = --local ]; then build+=(--load); else build+=(--push); fi
docker buildx build --platform linux/amd64 --provenance=false --target "$stop" --build-arg "MUE_COMMIT=$commit" \
  --build-arg "MUE_BUILD_TIME=$(git -C "$root" show -s --format=%ct "$commit")" -t "$image" "${build[@]}" "$stage"

if [ "$target" = --local ]; then
  echo "built $image"
  echo "image ID $(docker image inspect --format '{{.Id}}' "$image")"
else
  echo "pushed $image"
  echo "digest $(docker buildx imagetools inspect "$image" --format '{{.Manifest.Digest}}')"
fi
