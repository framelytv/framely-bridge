# Code signing policy

## What is signed

When a signing certificate is configured, a release signs:

- the Framely Bridge program (`framely-bridge.exe`) and its tray (`FramelyBridgeTray.exe`);
- the third-party programs it ships (`yt-dlp.exe`, `ffmpeg.exe`, and whisper.cpp's programs), so that every program an
  installation runs carries the same signature. Their contents are the official builds named in `bridge/tools.json`,
  unchanged except for the signature;
- the Windows installer and its uninstaller.

Programs are signed before they are hashed into the install manifest, and the installer is signed while it is being
built, never afterwards, so every recorded checksum matches the signed file.

Whether a release is signed is read back from the produced files, never assumed: the release manifest says
`"signed": false` for an unsigned build, and Framely tells people so before they download it.

## Where signing happens

Only in this repository's release workflow (`.github/workflows/release.yml`), on GitHub's own runners, from a tagged
commit of this repository. Nothing is signed on a personal computer, and no build from anywhere else is signed.

## Who

Releases are approved and published by the project's maintainer, who holds the signing credentials. Contributors'
changes are reviewed before they are part of a release; nothing reaches a release without review.

## Privacy

Framely Bridge sends no data anywhere on its own: no telemetry, no usage reporting, no update checks. It downloads a speech
model only when the person adds speech-to-text, from a pinned address, and verifies its size and SHA-256. See
[README.md](README.md).
