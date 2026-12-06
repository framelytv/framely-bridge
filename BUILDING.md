# Building, packaging, signing and releasing Framely Bridge

People install the Bridge from inside Framely and never need this page. It is for building it yourself.

## What a build produces

```
dist/bridge/<target>/
  framely-bridge[.exe]        server/bridge/main.ts and Node.js in one file (a Node single-executable application);
                              on Windows a GUI-subsystem program, so no console window appears at sign-in
  FramelyBridgeTray.exe       Windows only: the notification-area icon (installers/windows/tray)
  tools/yt-dlp[.exe]          pinned in bridge/tools.json, verified by SHA-256 before it is touched
  tools/ffmpeg[.exe]          an LGPL build (BtbN) on Windows and Linux; built from source on macOS
                              (installers/macos/build-ffmpeg.sh). ffprobe is not included: the Bridge never runs it.
  tools/whisper/              whisper.cpp's whisper-cli and the libraries beside it; built from the pinned commit on
                              macOS (installers/macos/build-whisper.sh). No speech model is included.
  licenses/                   every third-party licence, THIRD-PARTY.txt, and NPM-PACKAGES.txt (the npm packages
                              compiled into the executable, each with its licence text)
  install-manifest.json       every file with its size and SHA-256, every component with its version
```

The program:

```
framely-bridge              start
framely-bridge --verify     check every installed file against install-manifest.json; exit 0 when all match
framely-bridge --version
framely-bridge --manifest
framely-bridge --paths      JSON: its folders, state file, configured port and release addresses
```

At start it empties its temporary workspace, verifies the install manifest, refuses to start twice, and writes its
state (`bridge.json`) and log (`bridge.log`: paths and statuses, never links) to its own folder:
`%APPDATA%\Framely Bridge`, `~/Library/Application Support/Framely Bridge` or `~/.config/framely-bridge`.

## The commands

```bash
npm run build                        # this computer's target: tools downloaded and verified, then --verify
node scripts/bridge/build.mjs --skip-tools --check   # quicker: the executable and its manifest, tools from PATH
npm run package                      # the installer (needs Inno Setup, Xcode's tools or dpkg-deb)
npm run release-manifest             # merge dist/bridge/release/*.json into framely-bridge-release.json, validated
npm run dev                          # run from source (tsx), yt-dlp and FFmpeg found on PATH
```

The executable can only be built on a computer of the same operating system and architecture: it is a copy of that
computer's Node.js. The release workflow (`.github/workflows/release.yml`) builds each target on its own runner and
publishes them together as one GitHub Release, tagged `bridge-v<version>` from `bridge/version.json`.

```
source → build (SEA) → tools (SHA-256 verified) → sign the programs → install manifest
       → package (Inno Setup / pkg / deb) → sign the installer → checksums → release manifest → GitHub Release
```

## The release manifest

`framely-bridge-release.json` is published with every release. Framely reads it to offer the right installer and to
tell installed Bridges that a newer version exists. `parseBridgeRelease` in `shared/bridge.ts` accepts only the exact
shape the workflow writes, with every installer under this repository's releases, so a manifest cannot point a
browser at any other file. Each target says whether it was `signed` (read off the file) and whether it is `stable`
(verified on real hardware: the `FRAMELY_BRIDGE_STABLE_TARGETS` variable) or a `preview`.

## Signing

`signed` in the release manifest is measured from the produced files - `Get-AuthenticodeSignature` on Windows,
`pkgutil --check-signature` on macOS - never inferred from a configured secret. If signing is configured but a file
comes out unsigned, the build fails rather than publish a claim the file does not support.

Two orders are fixed: programs are signed before they are hashed into the install manifest, and the installer is
signed while it is packaged, never afterwards (the release manifest records its SHA-256).

- **Windows** (Authenticode): set `FRAMELY_WIN_SIGN_CMD` to a signtool command line containing `$f`, which stands for
  the quoted file name - for example
  `signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /f cert.pfx /p … $f`. The build signs the
  Bridge, the tray and the tools; Inno Setup signs the installer and the uninstaller.
- **macOS**: `FRAMELY_MAC_SIGN_IDENTITY` ("Developer ID Application") signs the program with the hardened runtime;
  `FRAMELY_MAC_INSTALLER_IDENTITY` ("Developer ID Installer") signs the package; `FRAMELY_MAC_NOTARY_APPLE_ID`,
  `_PASSWORD` and `_TEAM_ID` notarise and staple it.
- **Linux**: `.deb` files are not signed individually; the release's `SHA256SUMS` and the manifest's `sha256` are the
  integrity check.

What is signed and by whom: [CODE_SIGNING.md](CODE_SIGNING.md).

### SmartScreen, honestly

Signing is necessary but not sufficient: Windows also weighs the reputation of the publisher and of each file, so a
correctly signed installer from a new publisher can still be flagged for a while. What helps, and what this project
does: one signing identity for every release, one release location, immutable versioned files, and nothing modified
after signing. Never tell anyone to disable SmartScreen, Gatekeeper or an antivirus, or to click past the warning.

## Third-party programs

`bridge/tools.json` pins each tool by version, URL and SHA-256, and the build refuses a mismatch. Update a tool by
editing that file (version, URL, and the checksum from the upstream checksum file) and building.
`scripts/bridge/mirror-tools.mjs` keeps a copy of each pinned FFmpeg build and its corresponding source, and the
yt-dlp and mutagen sources, in this repository's releases, because upstream prunes old builds.

| Component | Licence | Notes |
| --- | --- | --- |
| Node.js | MIT | Compiled into the executable, with its icon and version resource replaced. Its full licence file is installed. |
| npm packages (express and its dependencies) | MIT, ISC, BSD-3-Clause | Compiled into the executable; `NPM-PACKAGES.txt` has each one's licence. |
| yt-dlp | Unlicense | The official standalone build, which also contains Python and libraries under their own licences, including mutagen (GPL-2.0-or-later); `yt-dlp-THIRD-PARTY.txt` lists them, and their source is mirrored. |
| FFmpeg | LGPL-3.0-or-later (Windows, Linux), LGPL-2.1-or-later (macOS); no GPL components | Copies streams and, when a browser cannot play a file, transcodes it (H.264 through the system encoder or OpenH264, MP3). Source mirrored. |
| whisper.cpp | MIT | Runs only for a transcription the person asks for. |
| Whisper speech models | MIT (OpenAI) | Not included; downloaded only when the person adds speech-to-text, from an address pinned in `shared/speech.ts` with its size and SHA-256. |

## The installers

**Windows** (`installers/windows/framely-bridge.iss`, Inno Setup 6): per-user (no administrator prompt), installed
in `%LOCALAPPDATA%\Programs\Framely Bridge`, with a Startup-folder shortcut to the tray (visible in Task Manager →
Startup), Start-menu entries and an Apps & features entry. A running Bridge is stopped before copying;
`framely-bridge --verify` runs afterwards. Installing a newer version replaces the old one in place.

**macOS** (`installers/macos/`): `/Applications/Framely Bridge/`, a launch agent for the signed-in user, and an
uninstaller. Not yet verified on hardware: published as `preview`.

**Linux** (`installers/linux/`): a Debian/Ubuntu `.deb` in `/opt/framely-bridge`, with XDG autostart and a menu
entry. Not yet verified on hardware: published as `preview`.

### The Windows tray

`installers/windows/tray/FramelyBridgeTray.cs` is a small WinForms program compiled by the build with the C#
compiler of the .NET Framework 4.8 that is part of Windows 10 and 11 - no SDK to install. It knows nothing of its
own: its folders and addresses come from `framely-bridge --paths`, its status from `bridge.json` and
`GET /bridge/status` (which refuses every web page), and its component list from `install-manifest.json`. It starts
and stops the Bridge, opens its folders and log, and offers updates by opening Framely - it never downloads or runs
an installer itself.

## Autostart, honestly

A web page cannot start a program, so the Bridge must already be running when Framely looks for it. Each installer
registers it to start with the session and says so before installing. It waits idle on `127.0.0.1:8741` and does
nothing until asked.

## Running from source

`npm run dev` runs the same app the executable runs, from this repository, with yt-dlp and FFmpeg found on PATH.
Such a Bridge reports itself as not packaged. Its environment:

| Variable | What it sets |
| --- | --- |
| `FRAMELY_ENV` | `development` also answers local development origins |
| `FRAMELY_BRIDGE_ORIGINS` | the web origins it answers (comma-separated), instead of Framely's |
| `FRAMELY_BRIDGE_TOOLS` | a tools folder to prefer (the packaged Bridge uses its own `tools/`) |
| `FRAMELY_BRIDGE_HOME` | where `install-manifest.json` is (the executable's folder by default) |
| `FRAMELY_DATA_DIR`, `FRAMELY_PORT` | its data folder and port |
| `FRAMELY_YTDLP_COOKIES`, `FRAMELY_YTDLP_PROXY` | passed to yt-dlp; never reported anywhere |

## Tests

`npm test` runs every test in `tests/`. The ones that guard the Bridge's boundaries:

- `tests/bridge.test.ts`: which links are accepted, the HTTP front door (origins, the request header, the host
  check), and `GET /bridge/status` - refused to every page, and nothing secret in it even with cookies, a proxy
  password and a secret configured;
- `tests/bridgeWorkspaces.test.ts`: workspace folders - approval only through this computer's own dialog, no path
  outside the folder, symbolic links and junctions refused;
- `tests/bridgeInstall.test.ts`: install-manifest verification;
- `tests/bridgeRelease.test.ts`: the release manifest parser and which installer fits which computer.

## Telemetry

None. The Bridge sends nothing.
