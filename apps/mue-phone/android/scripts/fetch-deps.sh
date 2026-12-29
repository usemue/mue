#!/bin/sh
# Downloads the two files the probe needs that are not on Maven, and checks their sha256.
# sherpa-onnx publishes its Android AAR only as a GitHub release asset.
# MUE_PHONE_DEPS_CACHE (optional): a folder of earlier downloads, named by their sha256, so a fresh checkout
# copies them instead of downloading them again (build-apks.sh sets it).
set -eu
cd "$(dirname "$0")/.."
CACHE=${MUE_PHONE_DEPS_CACHE:-}

fetch() { # url dest sha256
  if [ -f "$2" ] && echo "$3  $2" | sha256sum -c --status; then return 0; fi
  mkdir -p "$(dirname "$2")"
  rm -f "$2.part"
  if [ -n "$CACHE" ] && [ -f "$CACHE/$3" ]; then
    cp "$CACHE/$3" "$2.part"
    if echo "$3  $2.part" | sha256sum -c --status; then touch "$CACHE/$3"; else rm -f "$CACHE/$3" "$2.part"; fi
  fi
  [ -f "$2.part" ] || curl -fsSL --retry 3 -o "$2.part" "$1"
  echo "$3  $2.part" | sha256sum -c --quiet
  if [ -n "$CACHE" ] && [ ! -f "$CACHE/$3" ]; then mkdir -p "$CACHE" && cp "$2.part" "$CACHE/$3.part" && mv "$CACHE/$3.part" "$CACHE/$3"; fi
  mv "$2.part" "$2"
}

fetch https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.2/sherpa-onnx-2.0.2.aar \
  probe/libs/sherpa-onnx-2.0.2.aar 6420cfb86c2ef8462dadd77b2202b7430487bdfb2bc715e9ce2864871209a80e
fetch https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx \
  probe/src/main/assets/silero_vad.onnx 9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6
echo "deps ok"
