#!/usr/bin/env bash
# Framely Bridge - the Debian/Ubuntu package (.deb), built by scripts/bridge/package.mjs.
#
#   build-deb.sh <staged dir> <version> <target> <output .deb>
#
# Installs to /opt/framely-bridge/ (the program, tools/, licenses/,
# install-manifest.json, WHAT-IS-INSTALLED.txt), a launcher in
# /usr/bin, an XDG autostart entry in /etc/xdg/autostart so the Bridge
# starts with every desktop session, and a menu entry. The package has no
# dependencies: the executable and the tools are static builds.
#
# Linux support is a preview: Debian and Ubuntu (and derivatives that use
# .deb and XDG autostart) only. Other distributions are not pretended to
# work. The release manifest marks these installers "preview" until Framely
# has verified them on hardware. See BUILDING.md.

set -euo pipefail

STAGED="$1"
VERSION="$2"
TARGET="$3"
OUTPUT="$4"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
PKG="$WORK/framely-bridge"
ARCH="amd64"
[[ "$TARGET" == "linux-arm64-deb" ]] && ARCH="arm64"

mkdir -p "$PKG/DEBIAN" "$PKG/opt/framely-bridge" "$PKG/usr/bin" "$PKG/etc/xdg/autostart" "$PKG/usr/share/applications" "$PKG/usr/share/doc/framely-bridge"
cp -R "$STAGED"/. "$PKG/opt/framely-bridge/"
chmod 755 "$PKG/opt/framely-bridge/framely-bridge" "$PKG/opt/framely-bridge"/tools/*
# whisper.cpp: the program and its libraries, in a folder of their own.
chmod 755 "$PKG/opt/framely-bridge"/tools/whisper/* 2>/dev/null || true
ln -s /opt/framely-bridge/framely-bridge "$PKG/usr/bin/framely-bridge"
cp "$HERE/framely-bridge.desktop" "$PKG/etc/xdg/autostart/framely-bridge.desktop"
cp "$HERE/framely-bridge.desktop" "$PKG/usr/share/applications/framely-bridge.desktop"
cp "$STAGED/licenses/THIRD-PARTY.txt" "$PKG/usr/share/doc/framely-bridge/copyright"
cp "$STAGED/WHAT-IS-INSTALLED.txt" "$PKG/usr/share/doc/framely-bridge/README"

SIZE_KB="$(du -sk "$PKG/opt" | cut -f1)"
cat > "$PKG/DEBIAN/control" <<CONTROL
Package: framely-bridge
Version: $VERSION
Section: video
Priority: optional
Architecture: $ARCH
Installed-Size: $SIZE_KB
Maintainer: Framely <contact@framely.tv>
Homepage: ${FRAMELY_BRIDGE_PROJECT_URL:-https://github.com/framelytv/framely-bridge}
Description: Framely Bridge - optional desktop companion for Framely
 Lets your computer handle supported online video imports for the Framely
 browser editor: the download and processing happen locally with the bundled
 yt-dlp and FFmpeg (LGPL build), never on Framely's servers. Listens on
 127.0.0.1:8741 only and answers Framely's pages only.
CONTROL
cp "$HERE/postinst" "$PKG/DEBIAN/postinst"
cp "$HERE/prerm" "$PKG/DEBIAN/prerm"
chmod 755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/prerm"

dpkg-deb --build --root-owner-group "$PKG" "$OUTPUT"
rm -rf "$WORK"
echo "built $OUTPUT ($TARGET)"
