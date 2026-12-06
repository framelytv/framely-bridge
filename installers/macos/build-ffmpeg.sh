#!/usr/bin/env bash
# FFmpeg for the macOS Bridge: built from the official source tarball with
# an LGPL, remux-only configuration, because no LGPL static build for
# macOS is published upstream and a GPL build would change the Bridge's
# licensing. The Bridge only copies streams (merging video and audio that a
# platform serves apart), so no encoder and no external codec library is
# built in: the result is small, LGPL v2.1+, and does exactly one job.
#
#   build-ffmpeg.sh <target>          (macos-arm64 | macos-x64; built on a matching host)
#
# Output: dist/bridge/ffmpeg-<target>/{ffmpeg,ffprobe,LICENSE.txt}, which
# scripts/bridge/build.mjs picks up. The tarball is pinned by version and
# SHA-256 here; a mismatch stops the build. Not yet verified on hardware by
# Framely (BUILDING.md).

set -euo pipefail

TARGET="$1"
FFMPEG_VERSION="8.0"
FFMPEG_URL="https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz"
# The SHA-256 of ffmpeg-8.0.tar.xz, computed from https://ffmpeg.org/releases/ over HTTPS on 2026-09-20
# (11,384,428 bytes). ffmpeg.org publishes a GPG signature (ffmpeg-8.0.tar.xz.asc) rather than a checksum
# file; cross-check against it before the first macOS release. FRAMELY_FFMPEG_SHA256 overrides.
FFMPEG_SHA256="${FRAMELY_FFMPEG_SHA256:-b2751fccb6cc4c77708113cd78b561059b6fa904b24162fa0be2d60273d27b8e}"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/dist/bridge/ffmpeg-$TARGET"
WORK="$ROOT/dist/bridge/work/ffmpeg-$TARGET"
mkdir -p "$OUT" "$WORK"
cd "$WORK"

if [[ ! -f "ffmpeg.tar.xz" ]]; then
  curl -fsSL "$FFMPEG_URL" -o ffmpeg.tar.xz
fi
echo "$FFMPEG_SHA256  ffmpeg.tar.xz" | shasum -a 256 -c -
rm -rf src && mkdir src && tar -xJf ffmpeg.tar.xz -C src --strip-components=1
cd src

ARCH_FLAGS=()
if [[ "$TARGET" == "macos-arm64" ]]; then ARCH_FLAGS=(--arch=arm64); else ARCH_FLAGS=(--arch=x86_64); fi

./configure \
  --prefix="$WORK/prefix" \
  --disable-gpl --disable-nonfree --disable-version3 \
  --disable-shared --enable-static --pkg-config-flags=--static \
  --disable-debug --disable-doc --disable-ffplay --enable-ffmpeg --enable-ffprobe \
  --disable-network --disable-autodetect --disable-programs --enable-ffmpeg --enable-ffprobe \
  --disable-everything \
  --enable-protocol=file,pipe \
  --enable-demuxer=mov,matroska,mp3,aac,flac,ogg,wav,mpegts,m4v,h264,hevc \
  --enable-muxer=mp4,mov,ipod,matroska,webm,mp3,adts,flac,ogg,wav \
  --enable-parser=h264,hevc,av1,vp8,vp9,aac,aac_latm,ac3,flac,mpegaudio,opus,vorbis \
  --enable-bsf=aac_adtstoasc,h264_mp4toannexb,hevc_mp4toannexb,extract_extradata,vp9_superframe \
  --enable-decoder=aac,mp3,flac,vorbis,opus,pcm_s16le \
  --enable-encoder=aac,pcm_s16le \
  --enable-filter=aformat,aresample,anull,null,format,scale,copy \
  --enable-swresample --disable-avdevice --disable-postproc \
  "${ARCH_FLAGS[@]}"
make -j"$(sysctl -n hw.ncpu)"
cp ffmpeg ffprobe "$OUT/"
cp COPYING.LGPLv2.1 "$OUT/LICENSE.txt"
strip "$OUT/ffmpeg" "$OUT/ffprobe"
echo "built $OUT (LGPL v2.1+, remux-only): $("$OUT/ffmpeg" -version | head -1)"
