#!/bin/bash
# Removes Framely Bridge: the launch agent, the program folder and the configuration folder. Nothing else.
set -u
launchctl bootout "gui/$(id -u)/com.framely.bridge" 2>/dev/null || true
pkill -x framely-bridge 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/com.framely.bridge.plist"
rm -rf "$HOME/Library/Application Support/Framely Bridge"
echo "Framely Bridge will now be removed from /Applications (your password may be asked for)."
sudo rm -rf "/Applications/Framely Bridge"
sudo pkgutil --forget com.framely.bridge 2>/dev/null || true
echo "Framely Bridge has been removed."
