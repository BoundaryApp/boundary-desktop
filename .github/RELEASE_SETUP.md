# GitHub Actions Release Setup

This document explains how to set up and use the automated build and release system for Boundary Desktop (Electron Forge).

## Overview

The GitHub Actions workflow builds Boundary for macOS, Windows, and Linux when `main` gets a `package.json` version that has no tag yet, when you push a `v*` tag, or when you trigger a release manually. It creates Forge distributables under `out/make/` and publishes them to GitHub Releases.

## Features

- Cross-platform builds (macOS, Windows, Linux)
- Package formats: DMG + ZIP (macOS), Squirrel EXE (Windows), DEB + RPM (Linux)
- Optional macOS code signing and notarization
- Automatic release creation and manual `workflow_dispatch` triggers

## Packaging stack

Boundary uses **Electron Forge** (not electron-builder):

| Script | What it does |
|--------|----------------|
| `bun run build` / `npm run package` | `electron-forge package` |
| `bun run make` | `electron-forge make` (all makers for host OS) |
| `bun run dist:mac` | Fetch container runtime + `make --platform=darwin` (DMG + ZIP) |
| `bun run dist:win` | `make --platform=win32` |
| `bun run dist:linux` | `make --platform=linux` |

Before macOS packaging, run `bun run fetch:container-runtime` (also invoked by `dist:mac`) so `resources/container-runtime` is populated for `extraResource`.

## Updates

Boundary updates itself from feeds on the `update-feed` release (docs/updates-plan.md decision 4). In the public repository, set the Actions variable (Settings → Secrets and variables → Actions → **Variables**):

```
BOUNDARY_UPDATE_FEED_URL=https://github.com/BoundaryApp/boundary-desktop/releases/download/update-feed
```

Each channel has two files there: `<channel>-darwin-arm64-mac.yml` for electron-updater, and `<channel>-darwin-arm64.json` for 0.0.1-rc.13 and earlier. Builds without the setting have updates off, and the release skips the feed step. Every release is published as a prerelease on the beta feed. **Promote to Stable** (Actions → **Run workflow**, with a tag such as `v0.0.1`) writes the stable feed from that release's assets and marks it Latest. `.github/update-summary.txt` holds the line shown in the update notice; change it with each release.

### Signed channel files

Apps read add-on versions from `stable-channel.json` and `beta-channel.json` on the same release (docs/updates-plan.md decisions 1 and 12). Set a second Actions variable to where they are:

```
BOUNDARY_CHANNEL_BASE_URL=https://github.com/BoundaryApp/boundary-desktop/releases/download/update-feed
```

A build fetches them only with this setting and with public keys in `src/main/services/channel/channelKeys.ts`, which is empty until a maintainer makes the keys. An unpackaged run ignores both and reads test files when `BOUNDARY_CHANNEL_BASE_URL` and `BOUNDARY_CHANNEL_PUBLIC_KEY` (SPKI PEM) are both set in its environment.

A maintainer signs each file on their own Mac. The key is never a GitHub secret, and never the catalog's.

- `bun run channel:keys`, once, makes two key pairs. The active private key goes to the login keychain as `boundary-update-channel`. The spare is printed once: save it in a password manager. Commit the public keys it writes to `channelKeys.ts`.
- `bun run addon:certify <add-on> <version> --stack <stack release>` resolves the image's digest, checks whether the version changes stored data, and prints a draft entry. For n8n it starts containers in a Compose project of its own. Other add-ons have no data check yet and get `migrates: true`, which can't be published.
- `bun run channel:publish <stable|beta> --drafts <folder>` publishes the entries in the folder's `stable.json` or `beta.json`, `{ "channel": "beta", "addons": [] }`. The draft has to be committed. The first publish on a channel needs `--first`. A stable entry has to be on beta first, exactly as written. At the keychain prompt choose **Allow**, never **Always Allow**.
- `bun run channel:check` prints what is published and the days left. It fails under 21 days.
- `bun run channel:publish <stable|beta> --renew` signs the published entries again for another 90 days.

To withdraw a version, publish the draft without it. That stops new installs and moves nobody back. If the active key is lost or stolen, publish with `--spare`, then ship a build that pins the spare and a new key.

If an upload fails or is cut short, the command keeps the signed file and has printed the command to upload it again. Run that before publishing anything else, and don't use `--first`, because a file with a lower serial than the last one is ignored by every app that has seen it.

## Confidential provider catalog

Apps read the confidential provider list from one signed file, `confidential-catalog.json`, on the same `update-feed` release (docs/adr/0047-confidential-provider-pools.md decision 4). Its source is `resources/confidential/dev-catalog.json`. A maintainer reviews and signs each version on their own Mac; the key is never a GitHub secret.

### Keys, once

`bun run catalog:keys` makes two key pairs. The active private key goes to the login keychain as `boundary-confidential-catalog`. The spare is printed once: save it in a password manager. Commit the public keys it writes to `catalogKeys.ts`. Until a build has them, it uses its bundled catalog and never fetches one.

If the active key is lost or stolen, publish with `--spare`, which asks for the spare key, then pin a new pair in the next build.

### Publish

1. For a new Privatemode release, run `bun run catalog:review`. The served manifest has to be the release's own file, and every hardware change needs an explanation from a primary source.
2. Put the two hashes it prints in `dev-catalog.json`, keep the manifest with `bun run catalog:review --save`, and commit both.
3. Run `bun run catalog:publish`. It shows what changes and asks before signing. At the keychain prompt choose **Allow**, never **Always Allow**: with Always Allow, any script on the Mac could sign a catalog unasked.
4. Commit the new `publishedAt` with the command it prints.

Leaving out a provider that is published now withdraws it from every app, so the command refuses unless `--withdraw <id>` names it. If the command stops after uploading, run it again. Publish at least once a week, even when only the date changes: after seven days the app tells users the list is out of date.

Before each release, run `bun run catalog:check`. It fails when the bundled providers differ from the published ones.

## Required GitHub Secrets

Add these secrets (Settings → Secrets and variables → Actions):

### macOS code signing and notarization

```
MAC_CERTS=base64_encoded_p12_certificate
MAC_CERTS_PASSWORD=your_p12_password
APPLE_ID=your_apple_id
APPLE_APP_SPECIFIC_PASSWORD=your_app_specific_password
APPLE_TEAM_ID=your_apple_team_id
CSC_NAME=Developer ID Application: Your Name (TEAMID)   # optional but recommended
```

Encode the P12:

```bash
base64 -i certificate.p12 -o certificate.txt
```

Without these secrets, local `dist:mac` still produces an **unsigned** DMG/ZIP. CI release builds expect signing secrets on `macos-latest`.

### Optional Windows signing (future)

```
CSC_LINK=base64_encoded_certificate_or_url
CSC_KEY_PASSWORD=your_certificate_password
```

Windows artifacts are produced via Forge Squirrel today; full Windows signing parity is not required for the macOS DMG path.

## Creating releases

The `version` in `package.json` is the release version. Forge stamps it into the app as
`CFBundleShortVersionString` and `CFBundleVersion`, so the app reports the version it was
released as only when the two match.

Every release runs **Test Build** on the commit it builds first, and a failure stops the release.

### On merge to main

Bump `version` in `package.json` in the PR. When it merges, **Build and Release** sees that
`v<version>` has no tag yet, builds, creates the `v<version>` tag on the merged commit and
publishes the release. Pushes to `main` whose version is already tagged stop after the version
check and build nothing.

### Tag

```bash
git tag v1.0.0
git push origin v1.0.0
```

The workflow warns if the tag differs from `package.json`'s version.

### Manual

1. Actions → **Build and Release** → **Run workflow**
2. Enter version (e.g. `v1.0.0`)
3. Run workflow

## Build outputs

Artifacts are uploaded from `out/make/`:

### macOS

- `*.dmg` — installer disk image
- `*.zip` — app archive that update feeds point at

### Windows

- Squirrel `.exe` / `.nupkg` under `out/make/squirrel.windows/`

### Linux

- `.deb` and `.rpm` under `out/make/deb/` and `out/make/rpm/`

## Local validation

### Unsigned macOS DMG (real packaging)

On a Mac:

```bash
node scripts/setup-dependencies.js
bun run dist:mac
ls out/make/**/*.dmg
```

`setup-dependencies.js` installs with `--frozen-lockfile`, as CI does, and fails if `package.json`
and `bun.lock` disagree. After editing dependencies, run `bun install` to update `bun.lock`, or
set `BOUNDARY_UNFROZEN_INSTALL=1` for one run.

## Troubleshooting

### Build failures

1. Check Actions logs for the failing matrix OS.
2. On macOS, confirm `fetch:container-runtime` populated `resources/container-runtime/darwin-*/bin/`.
3. Confirm scripts exist: `build`, `dist:mac`, `type-check`.

### Code signing / notarization

1. Verify `MAC_CERTS` decodes to a valid P12.
2. Prefer setting `CSC_NAME` to the Developer ID Application identity.
3. Notarization requires `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID` (Forge `osxNotarize` is skipped when any are missing).
