#!/usr/bin/env bash
# Framely Bridge - the macOS installer (.pkg), built by scripts/bridge/package.mjs.
#
#   build-pkg.sh <staged dir> <version> <target> <output .pkg>
#
# Installs to /Applications/Framely Bridge/ (the program, tools/, licenses/,
# install-manifest.json, WHAT-IS-INSTALLED.txt, Uninstall Framely Bridge.command)
# and, for the person installing, a launch agent
# ~/Library/LaunchAgents/com.framely.bridge.plist so the Bridge starts
# with their session. The installer's own prompt (a password, because the
# package writes to /Applications) is the one manual step.
#
# Signing and notarisation happen when the credentials are in the
# environment (FRAMELY_MAC_INSTALLER_IDENTITY, FRAMELY_MAC_NOTARY_*);
# otherwise the package is unsigned and the release manifest says so.
# See BUILDING.md. Not yet verified on hardware by Framely:
# the release manifest marks macOS installers "preview" until it is.

set -euo pipefail

STAGED="$1"
VERSION="$2"
TARGET="$3"
OUTPUT="$4"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
ROOT="$WORK/root/Applications/Framely Bridge"
SCRIPTS="$WORK/scripts"
IDENTIFIER="com.framely.bridge"

mkdir -p "$ROOT" "$SCRIPTS"
cp -R "$STAGED"/. "$ROOT"/
chmod 755 "$ROOT/framely-bridge" "$ROOT"/tools/*
chmod 755 "$ROOT"/tools/whisper/* 2>/dev/null || true
cp "$HERE/com.framely.bridge.plist" "$ROOT/com.framely.bridge.plist"
cp "$HERE/uninstall.command" "$ROOT/Uninstall Framely Bridge.command"
chmod 755 "$ROOT/Uninstall Framely Bridge.command"
cp "$HERE/postinstall" "$SCRIPTS/postinstall"
cp "$HERE/preinstall" "$SCRIPTS/preinstall"
chmod 755 "$SCRIPTS"/*

# The wizard shows what is installed before anything is copied (the same text the Windows installer shows).
sed -e "s/{{VERSION}}/$VERSION/" "$HERE/distribution.xml" > "$WORK/distribution.xml"
mkdir -p "$WORK/resources"
cp "$STAGED/WHAT-IS-INSTALLED.txt" "$WORK/resources/readme.txt"
cp "$STAGED/licenses/THIRD-PARTY.txt" "$WORK/resources/license.txt"

COMPONENT="$WORK/framely-bridge-component.pkg"
pkgbuild --root "$WORK/root" --identifier "$IDENTIFIER" --version "$VERSION" --scripts "$SCRIPTS" --install-location / "$COMPONENT"

SIGN=()
if [[ -n "${FRAMELY_MAC_INSTALLER_IDENTITY:-}" ]]; then
  SIGN=(--sign "$FRAMELY_MAC_INSTALLER_IDENTITY" --timestamp)
fi
productbuild --distribution "$WORK/distribution.xml" --resources "$WORK/resources" --package-path "$WORK" "${SIGN[@]}" "$OUTPUT"

if [[ -n "${FRAMELY_MAC_NOTARY_APPLE_ID:-}" && -n "${FRAMELY_MAC_NOTARY_PASSWORD:-}" && -n "${FRAMELY_MAC_NOTARY_TEAM_ID:-}" ]]; then
  xcrun notarytool submit "$OUTPUT" --apple-id "$FRAMELY_MAC_NOTARY_APPLE_ID" --password "$FRAMELY_MAC_NOTARY_PASSWORD" --team-id "$FRAMELY_MAC_NOTARY_TEAM_ID" --wait
  xcrun stapler staple "$OUTPUT"
fi

rm -rf "$WORK"
echo "built $OUTPUT ($TARGET)"
