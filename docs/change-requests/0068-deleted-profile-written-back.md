# 0068 · A deleted profile's folder is written back

**Serves:** deleting an agent ([ADR 0088](../adr/0088-delete-agent.md)).
**Status:** Open

## Background

Boundary deletes an agent with `hermes profile delete <name> --yes` through `cli.exec`. Read in the Hermes v1.0.0 container, and seen on a running stack v0.3.25 on 29 Dec 2026.

## R1 · Keep the default-plugin installer out of a deleted profile

**Why:** Hermes installs its default plugins for every profile in a detached child process (`hermes_cli/default_plugins.py`, `spawn_install`). `delete_profile` stops the profile's gateway and backends, and that child isn't one of them. For each plugin the child creates its marker's parent folder (`marker.parent.mkdir(parents=True, exist_ok=True)`) without checking `profiles/.deleted/<name>`. A profile created, then deleted within seconds, had its folder back half a second later, holding `cache/left-core-default-<plugin>.failed` files and nothing else. The `.deleted/<name>` marker stayed, so Hermes doesn't list the profile.

**Ask:** have the installer skip a home whose name is marked deleted, checked before each plugin, or have the delete wait for the installer to leave that home. The change is in Hermes, so this may be one to send upstream.

**Acceptance:** create a profile, delete it while the installer is working on it, and wait for the installer to exit. `profiles/<name>/` is still gone.

**Boundary fallback:** none. The folder is about 12 KB and holds no conversation, setting or credential. Boundary gives a new agent another name, so the folder isn't reused.

**Priority:** Nice to have.

## R2 · Stop a deleted profile's supervisors

**Why:** after a delete, the profile's s6 service folder is gone and its gateway has stopped, but `s6-supervise gateway-<name>`, `s6-supervise gateway-<name>/log` and `s6-log` keep running. Two deleted profiles left six such processes.

**Ask:** end those processes when the profile's slot is removed.

**Acceptance:** after `hermes profile delete <name> --yes`, no process in the container names `gateway-<name>`.

**Boundary fallback:** none. They are idle.

**Priority:** Nice to have.
