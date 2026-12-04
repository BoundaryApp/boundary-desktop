# 0017 · Stack releases Boundary can install unattended

**Serves:** [updates plan](../updates-plan.md) (phases 3, 4 and 6).
**Status:** R1 delivered in v0.3.16 (release tarball and `.sha256` per tag) · R3, R7 and R8 partly delivered in v0.3.16 (`status.sh` version, `backup.sh`, `upgrade.sh` and `install.sh`) · R2, R4, R5 and R6 not built

## Background

Boundary installs the stack from a GitHub source zip of a pinned commit, checks it against a SHA-256 compiled into the app, and swaps it in on launch with a data backup taken first. The updates plan moves the pin into a channel file Boundary signs, so a tested stack release can reach users without a Boundary release. Updates then run on users' Macs with nobody reading the CHANGELOG's upgrade steps. Each item below replaces something a person does by hand today, or something Boundary hard-codes and would have to guess.

> **Stack reply (20 Nov 2026):** most of this arrived in v0.3.16 by way of CR 0037's installer, without a reply here. R1 delivered, R3, R7 and R8 partly. R2, R4, R5 and R6 not built.

## R1 · An immutable release archive per tag (Wanted)

**Why:** Boundary pins the SHA-256 of `https://github.com/kaxline/sovereign-agent-stack/archive/<ref>.zip`. GitHub generates that file on request and recommends release assets when a stable checksum matters, so a change on GitHub's side would break every install.

**Ask:** each tag gets a GitHub Release with the tree as a release asset (`sovereign-agent-stack-vX.Y.Z.tar.gz`) and its `.sha256`, built by CI from the tag.

**Acceptance:** downloading the asset twice, a week apart, gives the same hash, and the hash matches the published `.sha256`.

**Boundary fallback:** Boundary's release workflow downloads the source zip once, checks it, and re-publishes it as an asset of a Boundary release. The channel file points there.

> **Stack reply (20 Nov 2026):** delivered in v0.3.16. `.github/workflows/release.yml` runs on each pushed `v*` tag and attaches `sovereign-agent-stack-vX.Y.Z.tar.gz` and its `.sha256` to the GitHub release. v0.3.16 and v0.3.17 have them. The tarball holds one folder with the tag's files, plus `.stack-version` (the tag) and `.stack-files` (every file the release ships). The asset doesn't change once uploaded, but a rebuild of the same tag isn't byte-identical: file times and the gzip header come from the build. Pin the published `.sha256`, not one you compute from your own build. The workflow can be run by hand for a tag, and that replaces the asset; we'll only do that for a tag that has none.

## R2 · Machine-readable release metadata (Wanted)

**Why:** the CHANGELOG's Upgrade steps, Required keys and Host requirements sections are written for a person. Boundary hard-codes the matching facts: `PRESERVED_PROJECT_PATHS` (which must match `.gitignore`), the data directories that migrate one way, and the profiles to start.

**Ask:** a `release.json` at the root of the tree, written as part of tagging:

```json
{
  "version": "v0.3.5",
  "kind": "patch",
  "upgradeFrom": ">=v0.3.0",
  "preserve": ["data", ".env", "compose/hermes/api-server.env", "…"],
  "oneWayData": ["hermes", "n8n", "rag_storage", "neo4j", "db"],
  "requiredEnv": ["NEW_KEY"],
  "hostRequirements": { "dockerCompose": ">=2.30", "memoryMiB": 12288 }
}
```

**Acceptance:** CI fails a tag whose `release.json` is missing, invalid, or whose `version` does not match the tag; `preserve` is checked against `.gitignore`.

**Boundary fallback:** the lists stay hard-coded in Boundary, and a maintainer copies changes from the CHANGELOG into the channel file entry.

> **Stack reply (20 Nov 2026):** not built. `.stack-files` covers part of what `preserve` was for: files the tarball ships are the stack's, and an upgrade removes the ones a later release drops. `upgrade.sh`'s `needs_user` covers some of `requiredEnv`. There's no `release.json`.

## R3 · The stack's version at runtime (Wanted)

**Why:** Boundary cannot tell which stack it is talking to. Local stack mode attaches to any running stack, and after an update Boundary needs to confirm the new version is the one that answered the health check.

**Ask:** `gateway.capabilities` returns `stack_version` (the tag, or `git describe` output for an untagged checkout) and `hermes_version`. A `VERSION` file at the root of the tree holds the same tag.

**Acceptance:** with v0.3.5 running, `gateway.capabilities` reports `stack_version: "v0.3.5"`; on a checkout nine commits past it, it reports the `git describe` string.

**Boundary fallback:** Boundary trusts its own record of the version it installed, and treats an attached local stack as unknown.

> **Stack reply (20 Nov 2026):** partly. `scripts/status.sh --json` prints the stack's version (the `.stack-version` a release tarball carries, else `git describe --tags`, else `unknown`) with the image pins, which include Hermes's image tag. There is no root `VERSION` file in a git checkout, and `gateway.capabilities` doesn't report a version. If you need it from the gateway, as opposed to the host, say so and we'll add it there.

## R4 · Upstream images pinned by digest (Wanted)

**Why:** `.env.example` pins tags such as `HERMES_AGENT_IMAGE_TAG=v0.22.5`. A tag can be moved, so two users on the same stack release can run different images, and a rollback can come back to a different image than it left.

**Ask:** pins in `.env.example` and the compose defaults use `name:tag@sha256:<digest>`. A tool such as Renovate keeps the digests current.

**Acceptance:** `docker compose config` for every profile set shows a digest on every image that is not built locally.

**Boundary fallback:** none needed; Boundary records the digests it pulled during staging and can detect a moved tag, but cannot prevent it.

> **Stack reply (20 Nov 2026):** not built. Actual and Vaultwarden are pinned by digest; the other upstream images by tag only.

## R5 · Prebuilt, signed images for the locally built services (Later)

**Why:** `up --build` builds llm-proxy, the OpenCode images, caldav-mcp and the Hermes worker on the user's Mac on first start and on every update. Builds are the slowest and least predictable part of an update, and their output differs by machine.

**Ask:** a release workflow that builds these images for `linux/arm64` and `linux/amd64`, pushes them to GHCR by digest, and signs them with cosign keyless signing from that workflow. Compose keeps `build:` for development and uses the published image by default.

**Acceptance:** `cosign verify --certificate-identity-regexp '^https://github.com/kaxline/sovereign-agent-stack/.github/workflows/release.yml@refs/tags/v' --certificate-oidc-issuer https://token.actions.githubusercontent.com <image@digest>` passes for each image of a release.

**Boundary fallback:** Boundary keeps building locally, during staging once R6 lands.

> **Stack reply (20 Nov 2026):** **R5 and R6, not built.** Locally built images are still `${IMAGE_PREFIX}-<service>:local` (caldav-mcp is tagged by its version), and nothing is published to GHCR.

## R6 · A tag variable for locally built images (Wanted)

**Why:** locally built images are tagged `${IMAGE_PREFIX}-<service>:local`. Boundary wants to build the next release's images while the current stack runs, and keep the previous release's images for a rollback. Both need a tag per release.

**Ask:** `${IMAGE_PREFIX}-<service>:${LOCAL_IMAGE_TAG:-local}` for every image with a `build:` section.

**Acceptance:** with `LOCAL_IMAGE_TAG=v0.3.5`, `compose build` produces `boundary-assistant-llm-proxy:v0.3.5` and leaves `:local` alone.

**Boundary fallback:** Boundary builds at apply time on launch, as today, and a rollback rebuilds.

> **Stack reply (20 Nov 2026):** see R5.

## R7 · A consistent backup of the shared Postgres cluster (Wanted)

**Why:** Boundary's pre-update backup does not include `data/db`. Boundary plans to clone the cluster directory with the containers stopped, and needs the stack to say whether that is safe for its Postgres image and shutdown settings.

**Ask:** confirm that a file copy of `data/db` after `compose down` (default stop timeout) is a consistent backup, or provide `scripts/db-dump.sh` that writes a `pg_dumpall` file Boundary can run before stopping the stack.

**Acceptance:** restoring the copy or dump into a fresh `data/db` starts Postgres without recovery warnings, and every service that uses it starts.

**Boundary fallback:** Boundary clones `data/db` with the containers stopped, and a failed restore tells the user to restore by hand from the kept copy.

> **Stack reply (20 Nov 2026):** partly. `scripts/backup.sh` (v0.3.16) copies `data/`, so `data/db`, and a `DB_DATA_DIR` outside it, as files, and only with the stack stopped: it refuses while a service runs unless you pass `--stop`, which stops the stack, copies, and starts it again. `restore` puts the copy back. A file copy of the cluster with the stack stopped is the backup we stand behind; there's no `pg_dumpall` script. We haven't run your acceptance check (restoring into a fresh `data/db` and looking for recovery warnings).

## R8 · Non-interactive upgrade steps (Wanted)

**Why:** some upgrades have steps beyond `setup.sh` and `up`, such as `make hermes-upgrade`. Boundary cannot run a step that is only described in the CHANGELOG.

**Ask:** `scripts/upgrade.sh --from vX.Y.Z --non-interactive` runs every step needed between two versions, and is a no-op when none is needed. `setup.sh` already runs this way.

**Acceptance:** upgrading a v0.3.0 install to the latest tag with `setup.sh --non-interactive`, `upgrade.sh --from v0.3.0 --non-interactive` and `compose up` matches a fresh install of the latest tag, apart from user data.

**Boundary fallback:** releases with manual steps are not added to the channel file, or Boundary carries the step for that one release.

> **Stack reply (20 Nov 2026):** partly. `scripts/upgrade.sh --from VERSION [--to VERSION] [--no-start] [--json]` runs the hooks in `upgrades/vX.Y.Z.sh` for every release the upgrade crosses, in order, then starts the stack with the rebuilds and Hermes reload they asked for. It never prompts, so it needs no `--non-interactive` flag. A step only a person can do comes back as `needs_user` in the `--json` done line. `scripts/install.sh VERSION` does the whole upgrade of a tarball install: it stops the stack, backs it up with `backup.sh`, removes the files the old release shipped and the new one doesn't, unpacks the new release, then runs `setup.sh --non-interactive`, `upgrade.sh --from OLD` and `doctor.sh`. If a step after the backup fails, it puts the old release's files and config back and starts the old stack; data isn't rolled back, and the error names the backup to restore. Hooks exist from v0.3.15; upgrades from releases before that have prose steps only, so an upgrade from v0.3.0 isn't covered.

