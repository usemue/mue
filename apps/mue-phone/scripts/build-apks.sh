#!/bin/sh
# Builds and checks the phone APKs from this checkout: fetch-deps (pinned sha256), the JVM unit tests, the APKs, then
# the apksigner/aapt2 checks.
#   build-apks.sh <outdir>             both apps, signed with the Mue phone debug key: the APK step, for any commit
#   build-apks.sh --release <outdir>   the walk app, signed with the release key: what a GitHub Release carries
# The walk app is its release build either way, so what the step builds and what is released differ by their signature
# only; the probe is a debug build. It leaves in <outdir>:
#   mue-walk-<sha8>.apk, checks.txt (one line per check that passed), and
#   without --release: mue-phone-probe-<sha8>.apk
#   with --release: mue-walk-<sha8>.apk.sha256 and release-notes.md
# Needs the toolchain from install-toolchain.sh and the key in $MUE_PHONE_KEY_DIR, or with --release in
# $MUE_PHONE_RELEASE_KEY_DIR; fails loudly without them, and never signs a release with the debug key.
# --release has no default key folder, since it must not run as a user that runs the APK step (README, "Signing"), and
# wants an empty <outdir>, so that what is published from it is this commit's.
# Nothing goes to /tmp: temp files live in a per-build folder under the toolchain, removed on exit, and Gradle runs
# without a daemon and compiles Kotlin in-process, so no daemon outlives the build.
set -eu

RELEASE=
if [ "${1:-}" = --release ]; then RELEASE=1; shift; fi
OUT=${1:?usage: build-apks.sh [--release] <outdir>}
case $OUT in -*) echo "usage: build-apks.sh [--release] <outdir>" >&2; exit 1 ;; esac
die() { echo "build-apks: $*" >&2; exit 1; }
if [ "$RELEASE" ]; then
  [ -n "${MUE_PHONE_RELEASE_KEY_DIR:-}" ] || die "--release needs MUE_PHONE_RELEASE_KEY_DIR, the release key's folder, and a user that never runs the APK step: see Signing in apps/mue-phone/README.md"
  [ -z "$(ls -A "$OUT" 2>/dev/null)" ] || die "$OUT is not empty: give each release its own folder"
fi
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
TOOLCHAIN=${MUE_PHONE_TOOLCHAIN:-$HOME/.local/share/mue-phone-toolchain}
if [ "$RELEASE" ]; then
  KEY_DIR=$MUE_PHONE_RELEASE_KEY_DIR ALIAS=mue-phone-release
  TASKS="clean :walk:assembleRelease" # clean: nothing an earlier build left behind
else
  KEY_DIR=${MUE_PHONE_KEY_DIR:-$HOME/.config/mue-phone/debug-key} ALIAS=mue-phone-debug
  TASKS=":walk:assembleRelease :probe:assembleDebug"
fi

[ -f "$TOOLCHAIN/env.sh" ] || die "no toolchain in $TOOLCHAIN: run apps/mue-phone/scripts/install-toolchain.sh"
. "$TOOLCHAIN/env.sh"
"$JAVA_HOME/bin/java" -version 2>&1 | grep -q 'version "21\.' || die "$JAVA_HOME is not JDK 21: run install-toolchain.sh"
[ -x "$MUE_PHONE_BUILD_TOOLS/apksigner" ] && [ -x "$MUE_PHONE_BUILD_TOOLS/aapt2" ] || die "no build-tools in $MUE_PHONE_BUILD_TOOLS: run install-toolchain.sh"
[ -f "$KEY_DIR/$ALIAS.p12" ] && [ -f "$KEY_DIR/password" ] || die "no signing key in $KEY_DIR ($ALIAS.p12 and password; see apps/mue-phone/README.md)"

cd "$(dirname "$0")/../android"
# MUE_PHONE_COMMIT: the commit these sources are, when they are an export rather than a git checkout (the APK step).
SHA=${MUE_PHONE_COMMIT:-$(git rev-parse HEAD)}
SHORT=$(echo "$SHA" | cut -c1-8)
# A release names its commit, so it is built from that commit.
if [ "$RELEASE" ] && [ -z "${MUE_PHONE_COMMIT:-}" ] && [ -n "$(git status --porcelain -- ..)" ]; then die "apps/mue-phone has changes that are not in $SHORT: commit them, or build from a clean checkout"; fi

T="$TOOLCHAIN/tmp/build-$$"
mkdir -p "$T"
trap 'rm -rf "$T"' EXIT INT TERM
export TMPDIR="$T"
export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$HOME/.gradle}"
export GRADLE_OPTS="-Djava.io.tmpdir=$T"
export MUE_PHONE_DEPS_CACHE="$TOOLCHAIN/deps"
export MUE_PHONE_RELEASE_KEYSTORE="$KEY_DIR/$ALIAS.p12" MUE_PHONE_RELEASE_KEY_ALIAS="$ALIAS"
MUE_PHONE_RELEASE_KEYSTORE_PASSWORD=$(cat "$KEY_DIR/password")
export MUE_PHONE_RELEASE_KEYSTORE_PASSWORD
unset MUE_PHONE_KEYSTORE MUE_PHONE_KEYSTORE_PASSWORD
if [ -z "$RELEASE" ]; then export MUE_PHONE_KEYSTORE="$MUE_PHONE_RELEASE_KEYSTORE" MUE_PHONE_KEYSTORE_PASSWORD="$MUE_PHONE_RELEASE_KEYSTORE_PASSWORD"; fi

./scripts/fetch-deps.sh
# Downloads unused for 30 days are old pins.
find "$MUE_PHONE_DEPS_CACHE" -type f -mtime +30 -delete

# -Pandroid.builder.sdkDownload=false: a missing SDK package fails the build instead of being downloaded next to
# the pinned ones (install-toolchain.sh installs exactly one platform and one build-tools).
./gradlew --no-daemon --console=plain \
  -Dorg.gradle.jvmargs="-Xmx3g -Dfile.encoding=UTF-8 -Djava.io.tmpdir=$T" \
  -Pandroid.builder.sdkDownload=false -Pkotlin.compiler.execution.strategy=in-process \
  testDebugUnitTest :walk-core:test $TASKS

bt=$MUE_PHONE_BUILD_TOOLS
CHECKS="$OUT/checks.txt"
: > "$CHECKS"
pass() { echo "ok: $*" | tee -a "$CHECKS"; }

if [ -z "$RELEASE" ]; then
# The probe: our key, no network permission, the exact-alarm permissions (minSdk 31: the ring test needs
# SCHEDULE_EXACT_ALARM on API 31/32 and USE_EXACT_ALARM from API 33).
apk=probe/build/outputs/apk/debug/probe-debug.apk
certs=$("$bt/apksigner" verify --print-certs "$apk")
echo "$certs" | grep -q "CN=Mue phone debug" || die "the probe APK is not signed with the Mue debug key"
pass "probe: signed with CN=Mue phone debug ($(echo "$certs" | sed -n 's/.*certificate SHA-256 digest: //p' | head -1))"
perms=$("$bt/aapt2" dump permissions "$apk")
echo "$perms"
if echo "$perms" | grep -E "android.permission.(INTERNET|ACCESS_NETWORK_STATE)"; then die "the probe APK must not have network permissions"; fi
pass "probe: no INTERNET or ACCESS_NETWORK_STATE"
echo "$perms" | grep -qE "android.permission.SCHEDULE_EXACT_ALARM.*maxSdkVersion='?32" \
  || die "the probe APK must declare SCHEDULE_EXACT_ALARM with maxSdkVersion 32"
echo "$perms" | grep -q "android.permission.USE_EXACT_ALARM" || die "the probe APK must declare USE_EXACT_ALARM"
pass "probe: SCHEDULE_EXACT_ALARM (maxSdkVersion 32) and USE_EXACT_ALARM"
cp "$apk" "$OUT/mue-phone-probe-$SHORT.apk"
fi

# The walk app: our key, not debuggable, INTERNET, HTTPS only.
walk=walk/build/outputs/apk/release/walk-release.apk
[ -f "$walk" ] || die "no signed walk APK: $walk"
certs=$("$bt/apksigner" verify --print-certs "$walk")
signer=$(echo "$certs" | sed -n 's/.*certificate DN: //p' | head -1)
fingerprint=$(echo "$certs" | sed -n 's/.*certificate SHA-256 digest: //p' | head -1)
if [ "$RELEASE" ]; then
  if echo "$signer" | grep -qi debug; then die "the release key is a debug key ($signer): make one, see apps/mue-phone/README.md"; fi
else
  echo "$signer" | grep -q "CN=Mue phone debug" || die "the walk APK is not signed with the Mue debug key"
fi
[ -n "$fingerprint" ] || die "apksigner names no certificate for the walk APK"
pass "walk: signed with $signer ($fingerprint)"
badging=$("$bt/aapt2" dump badging "$walk")
if echo "$badging" | grep -q "^application-debuggable"; then die "the walk APK must not be debuggable"; fi
version=$(echo "$badging" | sed -n "s/^package:.* versionName='\([^']*\)'.*/\1/p")
pass "walk: release build $version, not debuggable"
perms=$("$bt/aapt2" dump permissions "$walk")
echo "$perms"
echo "$perms" | grep -q "android.permission.INTERNET" || die "the walk APK needs INTERNET"
manifest=$("$bt/aapt2" dump xmltree --file AndroidManifest.xml "$walk")
echo "$manifest" | grep -q "usesCleartextTraffic(0x010104ec)=false" || die "the walk APK must turn cleartext traffic off"
echo "$manifest" | grep -q "networkSecurityConfig" || die "the walk APK must use its HTTPS-only network security config"
pass "walk: INTERNET, cleartext off, HTTPS-only network security config"

cp "$walk" "$OUT/mue-walk-$SHORT.apk"
if [ "$RELEASE" ]; then
  (cd "$OUT" && sha256sum "mue-walk-$SHORT.apk" > "mue-walk-$SHORT.apk.sha256")
  cat > "$OUT/release-notes.md" <<EOF
## Mue walk $version for Android

> [!IMPORTANT]
> **A self-signed build, from before Mue is on Google Play.** Mue signed it with its own key. Google has not reviewed it,
> and it does not update itself. Install it only from this release page.

Needs Android 12 or later, and a Mue server with an \`https://\` address.

1. On the phone, download \`mue-walk-$SHORT.apk\` below and open it. Android asks once to allow installs from your
   browser, and Play Protect may warn that it does not know the app.
2. Open **Mue walk** and pair your server: run \`mue ticket cli-login <your handle>\` on a computer, then paste the
   server's address and the ticket. Use only a ticket you made yourself.

To update, install a later release over this one. The Google Play version may be signed with another key: you would
then uninstall this one first, and pair again.

To check the download, put \`mue-walk-$SHORT.apk.sha256\` beside it and run \`sha256sum -c mue-walk-$SHORT.apk.sha256\`.
\`apksigner verify --print-certs mue-walk-$SHORT.apk\` must name this certificate (SHA-256), the same in every release:

\`\`\`
$fingerprint
\`\`\`

Built from commit \`$SHA\`.
EOF
fi
echo "APKs built from commit $SHA in $OUT"
