#!/usr/bin/env bash
# whisper.cpp's whisper-cli for the macOS Bridge: built from source at the commit
# bridge/tools.json pins, because whisper.cpp publishes no macOS command-line
# build (only an xcframework for apps). A static, CPU + Metal build of the one
# program the Bridge runs; no model is included (Framely Bridge downloads one only
# when the person adds speech-to-text).
#
#   build-whisper.sh <target>          (macos-arm64 | macos-x64; built on a matching host)
#
# Output: dist/bridge/whisper-<target>/{whisper-cli,LICENSE}, which
# scripts/bridge/build.mjs picks up. The source is fetched by its commit hash
# (git checks the hash), so what is built is exactly what is pinned. Not yet
# verified on hardware by Framely (BUILDING.md).

set -euo pipefail

TARGET="$1"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COMMIT="$(node -e "console.log(require('$ROOT/bridge/tools.json').whisper.commit)")"
OUT="$ROOT/dist/bridge/whisper-$TARGET"
WORK="$ROOT/dist/bridge/work/whisper-$TARGET"
mkdir -p "$OUT" "$WORK"
cd "$WORK"

if [[ ! -d src/.git ]]; then
  rm -rf src
  git init -q src
  git -C src remote add origin https://github.com/ggml-org/whisper.cpp.git
fi
git -C src fetch -q --depth 1 origin "$COMMIT"
git -C src checkout -q --detach "$COMMIT"
test "$(git -C src rev-parse HEAD)" = "$COMMIT"

ARCH="arm64"
if [[ "$TARGET" == "macos-x64" ]]; then ARCH="x86_64"; fi

cmake -S src -B build \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES="$ARCH" \
  -DBUILD_SHARED_LIBS=OFF \
  -DWHISPER_SDL2=OFF \
  -DWHISPER_BUILD_TESTS=OFF \
  -DGGML_NATIVE=OFF \
  -DGGML_METAL_EMBED_LIBRARY=ON
cmake --build build --config Release -j "$(sysctl -n hw.ncpu)" --target whisper-cli
cp build/bin/whisper-cli "$OUT/whisper-cli"
cp src/LICENSE "$OUT/LICENSE"
chmod 755 "$OUT/whisper-cli"
"$OUT/whisper-cli" --help >/dev/null
echo "whisper.cpp $COMMIT -> $OUT/whisper-cli"
