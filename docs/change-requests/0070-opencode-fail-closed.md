# 0070 · OpenCode without its config must not use a hosted model

**Serves:** coding tasks staying on the user's chosen inference ([credential handling plan](../credential-handling-plan.md)).
**Status:** Open

## Background

`addons/opencode/compose.yml` mounts one file, `./opencode/opencode.local.json`, at `/etc/opencode/opencode.json`. A single-file bind mount follows the file, not its name. When a program on the host saves the file by writing a new one and renaming it over the old, which is how Boundary 0.0.1 to 0.0.2-rc.2 and many editors save, the running container answers "No such file or directory" until it restarts.

OpenCode treats a missing config as an empty one. Its built-in `opencode` provider is then on with the key `public`, and a new task uses that provider's hosted model. Seen on 30 Dec 2026 in throwaway containers of the v0.3.26 image (OpenCode 2.5.1) with the internet replaced by a stand-in: after a rename, a task in a folder OpenCode hadn't opened yet went to `opencode.ai` as `opencode/big-pickle`. A folder already open kept its config until OpenCode reloaded it, and then did the same. OpenCode 1.19.6 has the same fallback in its source (`packages/opencode/src/provider/provider.ts`); it wasn't run.

The template's `disabled_providers` lists `openai`, `anthropic` and `google`, so the hosted provider is also on beside a readable config.

## R1 · Limit OpenCode to the `local` provider from its environment

**Why:** a limit in the config file is lost with the file.

**Ask:** set `OPENCODE_CONFIG_CONTENT={"enabled_providers":["local"]}` on the `opencode` service, with an `.env` variable for operators who configure other providers. OpenCode applies it over its config file and over a project's own `opencode.json`.

**Acceptance:** start the service with no file at `/etc/opencode/opencode.json` and send a task. It ends with `provider.no-route`, and nothing connects to `opencode.ai`. With the file in place, tasks use `local/<model>`, also in a project whose `opencode.json` names `opencode/big-pickle`.

**Boundary fallback:** Boundary's compose overlay sets the variable (`resources/assistant/docker-compose.boundary.yml`). A stack on another computer runs without that overlay, so it has no such limit until the stack ships one.

**Priority:** Wanted.

## R2 · Mount the config's folder instead of the file

**Why:** a folder mount shows the current file however it was saved, and OpenCode's own file watch then sees the change.

**Ask:** mount a folder that holds only OpenCode's config, and point `OPENCODE_CONFIG` at the file in it. `opencode/` also holds the template, so this needs a folder of its own or both files visible to the container.

**Acceptance:** with the service running, replace the config by rename. `docker compose exec opencode cat` on the config prints the new text without a restart.

**Boundary fallback:** Boundary writes into the existing file, reloads OpenCode through `POST /api/location/reload`, and recreates a container that can't read the file (`openCodeConfigRefresh.ts`).

**Priority:** Later.
