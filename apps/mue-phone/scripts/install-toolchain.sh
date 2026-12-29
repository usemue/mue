#!/bin/sh
# Installs what the phone build needs, user-local and without sudo, in one place:
#   $MUE_PHONE_TOOLCHAIN (default ~/.local/share/mue-phone-toolchain)
#     jdk/          Temurin JDK 21
#     android-sdk/  cmdline-tools, one platform, one build-tools (no emulator, no system images)
#     deps/         the fetch-deps downloads (sherpa-onnx AAR, Silero model), filled by build-apks.sh
#     env.sh        JAVA_HOME, ANDROID_HOME and the rest, for build-apks.sh
# Everything is pinned (versions, and sha256 for what is not fetched by sdkmanager, which checks its own
# packages). Run it again at any time: it only fetches what is missing or of another version, and removes
# the versions it replaced. Downloads go under the toolchain directory, never /tmp.
set -eu

ROOT=${MUE_PHONE_TOOLCHAIN:-$HOME/.local/share/mue-phone-toolchain}

JDK_VERSION=21.0.13.1+2
JDK_URL=https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz
JDK_SHA256=bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e
# 21.0, the last classic sdkmanager: from 23.0 it wraps the "Android CLI", which unpacks a 340 MB bundle and
# collects metrics.
CLT_VERSION=21.0
CLT_URL=https://dl.google.com/android/repository/commandlinetools-linux-15641748_latest.zip
CLT_SHA256=a66d5ef0238fc0162e9c1446602ce0dd41702d4dd7a94d2ce42d12b7f80baf7e
# compileSdk 37; AGP 9.5.2 wants build-tools 36.0.0 (its default). Change the platform with compileSdk in
# android/probe and android/walk build.gradle.kts; build-apks.sh takes the build-tools path from env.sh.
PLATFORM="platforms;android-37.0"
BUILD_TOOLS="build-tools;36.0.0"

[ "$(uname -sm)" = "Linux x86_64" ] || { echo "install-toolchain: only Linux x86_64 is pinned" >&2; exit 1; }
for t in curl unzip tar sha256sum; do command -v $t >/dev/null || { echo "install-toolchain: needs $t" >&2; exit 1; }; done

mkdir -p "$ROOT/.dl" "$ROOT/tmp" "$ROOT/deps"
export TMPDIR="$ROOT/tmp"
trap 'rm -rf "$ROOT/.dl"' EXIT

fetch() { # url sha256 dest
  curl -fsSL --retry 3 -o "$3" "$1"
  echo "$2  $3" | sha256sum -c --quiet
}

# JDK 21
if [ "$(cat "$ROOT/jdk/.mue-version" 2>/dev/null)" != "$JDK_VERSION" ]; then
  echo "JDK $JDK_VERSION"
  fetch "$JDK_URL" "$JDK_SHA256" "$ROOT/.dl/jdk.tar.gz"
  rm -rf "$ROOT/jdk.new" && mkdir "$ROOT/jdk.new"
  tar -xzf "$ROOT/.dl/jdk.tar.gz" -C "$ROOT/jdk.new" --strip-components=1
  echo "$JDK_VERSION" > "$ROOT/jdk.new/.mue-version"
  rm -rf "$ROOT/jdk" && mv "$ROOT/jdk.new" "$ROOT/jdk"
fi

SDK="$ROOT/android-sdk"
# Android cmdline-tools
if [ "$(cat "$SDK/cmdline-tools/latest/.mue-version" 2>/dev/null)" != "$CLT_VERSION" ]; then
  echo "Android cmdline-tools $CLT_VERSION"
  fetch "$CLT_URL" "$CLT_SHA256" "$ROOT/.dl/clt.zip"
  rm -rf "$ROOT/.dl/clt" && unzip -q "$ROOT/.dl/clt.zip" -d "$ROOT/.dl/clt"
  mkdir -p "$SDK/cmdline-tools"
  echo "$CLT_VERSION" > "$ROOT/.dl/clt/cmdline-tools/.mue-version"
  rm -rf "$SDK/cmdline-tools/latest" && mv "$ROOT/.dl/clt/cmdline-tools" "$SDK/cmdline-tools/latest"
fi

export JAVA_HOME="$ROOT/jdk" ANDROID_USER_HOME="$ROOT/android-user"
export SDKMANAGER_OPTS="-Djava.io.tmpdir=$ROOT/tmp"
sdkm() { "$SDK/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$SDK" "$@"; }
# Exactly one platform and one build-tools: anything else under platforms/ or build-tools/ is an old pin.
for d in "$SDK"/platforms/* "$SDK"/build-tools/*; do
  [ -d "$d" ] || continue
  pkg="$(basename "$(dirname "$d")");$(basename "$d")"
  [ "$pkg" = "$PLATFORM" ] || [ "$pkg" = "$BUILD_TOOLS" ] || { echo "removing $pkg"; rm -rf "$d"; }
done
if [ ! -d "$SDK/platforms/${PLATFORM#platforms;}" ] || [ ! -d "$SDK/build-tools/${BUILD_TOOLS#build-tools;}" ]; then
  echo "Android $PLATFORM $BUILD_TOOLS"
  yes | sdkm --licenses >/dev/null
  sdkm --install "$PLATFORM" "$BUILD_TOOLS" > "$ROOT/.dl/sdkmanager.log" 2>&1 || { tr '\r' '\n' < "$ROOT/.dl/sdkmanager.log" | tail -20 >&2; exit 1; }
fi
[ -d "$SDK/platforms/${PLATFORM#platforms;}" ] && [ -d "$SDK/build-tools/${BUILD_TOOLS#build-tools;}" ] \
  || { echo "install-toolchain: $PLATFORM or $BUILD_TOOLS did not install" >&2; exit 1; }

cat > "$ROOT/env.sh" <<ENV
# Written by apps/mue-phone/scripts/install-toolchain.sh
export MUE_PHONE_TOOLCHAIN="$ROOT"
export JAVA_HOME="$ROOT/jdk"
export ANDROID_HOME="$SDK"
export ANDROID_SDK_ROOT="$SDK"
export ANDROID_USER_HOME="$ROOT/android-user"
export MUE_PHONE_BUILD_TOOLS="$SDK/build-tools/${BUILD_TOOLS#build-tools;}"
export PATH="$ROOT/jdk/bin:\$PATH"
ENV
rm -rf "$ROOT/.dl" "$ROOT/tmp"/*
"$ROOT/jdk/bin/java" -version 2>&1 | head -1
echo "toolchain ok in $ROOT ($(du -sh "$ROOT" | cut -f1))"
