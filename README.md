# Framely Bridge

Framely Bridge is the small, optional companion that lets [Framely](https://framely.tv) - a video and audio editor
that runs in your browser - import media from a link on your own computer. It owns the tools a browser cannot run
(yt-dlp, FFmpeg and, if you add speech-to-text, whisper.cpp), does one narrow job with them, and hands the result to
the browser, which keeps it like any file you upload.

You don't need to build it to use it: install it from inside Framely, which picks the right installer for your
computer and checks the installation afterwards. This repository is its complete source.

## What it does, and what it never does

- **Listens on this computer only** (`127.0.0.1:8741`). A request that names any other host is refused, which also
  stops DNS-rebinding tricks.
- **Answers Framely's own pages only.** A web page is answered only when its origin is on the Bridge's list and it
  sends Framely's request header; a page from anywhere else is refused before anything is read. (Requests with no
  origin come from programs on this computer, such as the Windows tray; the tray's status endpoint refuses every web
  page.)
- **Does a fixed set of things:** look up a supported video link, import it (download, then copy or convert it into
  a file the browser can play), fetch its caption tracks, encode an MP3 from audio the page sends, transcribe speech,
  read or write inside workspace folders you approved in this computer's own folder dialog, and, if you turn on Review
  Hosting, offer the one finished video you handed it to the people the review names. There is no endpoint
  that runs a command, reads an arbitrary file or lists your disk.
- **Runs its tools with fixed arguments.** Links are checked against the supported platforms before yt-dlp sees them;
  FFmpeg's arguments are built from a short list of known formats.
- **Sends nothing anywhere unless you host a review.** Review Hosting is off until you use it. While it is on, the Bridge
  asks the review's address, outwards, who may have the copy, and sends it to those browsers over WebRTC, encrypted from
  end to end. Nothing can open a connection to the Bridge's own address from outside. Otherwise: no telemetry, no usage reporting, no update checks of its own. The only thing it downloads by
  itself is a speech model, and only when you add speech-to-text (pinned by address, size and SHA-256).
- **Keeps nothing it does not need.** Imports happen in a temporary workspace that is emptied after each job and at
  every start. Its log has paths and statuses, never a link.

The whole protocol between the page and the Bridge is one file: [`shared/bridge.ts`](shared/bridge.ts).

## Layout

| Path | What it is |
| --- | --- |
| `server/bridge/` | The program: its entry point (`main.ts`), the HTTP app, its request log and error replies, install verification |
| `server/routes/bridge.ts` | The HTTP API, route by route |
| `server/services/` | The work: yt-dlp, FFmpeg, transcoding, MP3, speech-to-text, workspace folders, tool discovery, settings |
| `shared/` | The contract and the rules both sides share: formats, import plans, quality, links, captions, paths |
| `scripts/bridge/` | Build, sign, package and release |
| `installers/` | Windows (Inno Setup and the tray), macOS (pkg) and Linux (deb) |
| `bridge/tools.json` | The third-party programs it ships, pinned by version, URL and SHA-256 |
| `tests/` | Unit and HTTP tests |

## Building and testing

```bash
npm ci
npm run typecheck
npm test
npm run build        # this computer's executable, its tools and install manifest, then a self-check
```

Packaging, signing and releases: [BUILDING.md](BUILDING.md).

## Licence

Apache License 2.0 - see [LICENSE](LICENSE) and [NOTICE](NOTICE). The third-party programs the Bridge ships keep
their own licences; every installation carries them in its `licenses` folder.

"Framely" and the Framely logo are not licensed under the Apache License: see [TRADEMARKS.md](TRADEMARKS.md).

## Security

Please report a vulnerability privately - see [SECURITY.md](SECURITY.md). How releases are signed:
[CODE_SIGNING.md](CODE_SIGNING.md).

## Contributing

This repository is published from Framely's own source. Issues and pull requests are welcome; an accepted change is
applied there and comes back here with the next export, credited to you.
