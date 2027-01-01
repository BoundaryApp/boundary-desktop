# 0069 · The oldest Docker Engine and Compose a release runs on

**Serves:** the container engine follows the app ([updates plan](../updates-plan.md), decision 10).
**Status:** Open

## Background

Boundary warns when a user's own Docker is older than the stack needs. Read in the stack at v0.3.26: `scripts/lib/engine.sh` checks Compose against `COMPOSE_MIN` (2.20.0). The Docker Engine floor, 25, appears only in the v0.3.8 changelog entry that added `start_interval` to health checks.

## R1 · Put both floors where a client can read them

**Why:** Boundary copies the Engine floor by hand. A release that raises it would start failing on older Docker installs with no warning until Boundary is updated to match.

**Ask:** name the minimum Docker Engine and Compose versions in the release metadata ([0017](0017-stack-releases.md) R2), beside the release's other requirements.

**Acceptance:** a client reads both versions from the release's metadata without running a script or parsing the changelog.

**Boundary fallback:** `minDockerEngineVersion` (25.0.0) in the app, checked against the stack's changelog at each pin move.

**Priority:** Nice to have.

## R2 · Check the Docker Engine in `engine.sh`

**Why:** with an Engine older than 25, `docker compose up` fails with "can't set healthcheck.start_interval as feature require Docker Engine v25 or later". Someone running the stack without Boundary meets that with no word from `setup.sh`.

**Ask:** compare the server's version with the floor where `COMPOSE_MIN` is checked. Podman behind Docker's socket reports its own version number, so leave it out of the check.

**Acceptance:** `setup.sh` on Docker Engine 24 says which version it found and which it needs. On Podman it says nothing about the Engine.

**Boundary fallback:** setup's check and a start-up error that say to update Docker.

**Priority:** Nice to have.
