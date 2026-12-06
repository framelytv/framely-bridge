# Security

Framely Bridge runs on people's computers and talks to a web page, so its security matters more than anything else
about it. Thank you for helping.

## Reporting a vulnerability

Please report it **privately**, through GitHub: this repository's **Security** tab → **Report a vulnerability**.
Don't open a public issue for a vulnerability.

Include what you can: the version (`framely-bridge --version`), the operating system, what an attacker can do, and the
steps or a request that shows it. You'll get an answer, and you'll be credited in the fix's release notes unless you
would rather not be.

## What is in scope

- Anything that lets a web page other than Framely's - or anything other than this computer - make the Bridge do
  something, read something or learn something.
- Anything that lets a request run a command, read or write a file outside a workspace folder the person approved, or
  reach a host the link checks should refuse.
- Anything that makes the Bridge, its installers or its update information claim something untrue (a signature, a
  checksum, a version).

## How it is built to resist

The design is in [README.md](README.md) ("What it does, and what it never does"); the tests that hold it are
`tests/bridge.test.ts`, `tests/bridgeWorkspaces.test.ts`, `tests/bridgeInstall.test.ts` and
`tests/bridgeRelease.test.ts`.

## Supported versions

Only the latest release. Framely offers it to everyone who has the Bridge installed.
