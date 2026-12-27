# 0056 · The chat's project folder in the prompt

**Serves:** [ADR 0080](../adr/0080-folder-projects-at-their-own-path.md) (folder projects at their own path).
**Status:** R1 and R2 released in v0.3.22 ([#62](https://github.com/kaxline/sovereign-agent-stack/issues/62)) · R3 released in v0.3.25 as `HERMES_EXTRA_WRITE_ROOTS` ([#69](https://github.com/kaxline/sovereign-agent-stack/issues/69)) and wired in Boundary, live check pending

## Background

Checked against Hermes v0.23.2 (`nousresearch/hermes-agent:v0.23.2`, read-only, `docker compose exec` and `grep` under `/opt/hermes`) and the stack's `docker-compose.yml`.

Boundary sets each chat's working directory to its project's folder with `session.cwd.set` before a turn. Asked to work in "the project folder", agents often can't find it and make a new folder, and they report paths the user can't use.

- `build_environment_hints` (`agent/prompt_builder.py`) writes `Current working directory: <resolve_agent_cwd()>` only for a local terminal backend (`_local_host_hints`). The stack runs the ssh backend (`terminal.backend: ssh`, `terminal.cwd: /opt/projects`), and `_remote_backend_hint` says the working directory isn't listed and tells the model to run `pwd`. The prompt never names the folder the session is in.
- The stored prompt is checked against the session's folder before reuse: `conversation_loop.py` rebuilds it when its `Current working directory` line differs from `resolve_agent_cwd()`. With no such line, nothing is compared.
- `HERMES_ENVIRONMENT_HINT` in `docker-compose.yml` describes `/opt/projects` as per-project working directories, maps a library slug to `/opt/projects/<slug>`, and for any other name says not to invent `/opt/projects/<name>` but to call `coding_list_roots` and use the host path. It doesn't say that the working directory is the chat's project, so a request about "the project folder" can turn into a name search across coding roots.
- Under ADR 0080, Boundary will bind a folder project at its own host path (`/Users/<name>/...` on macOS, `/mnt/<drive>/...` on Windows) in `hermes`, `hermes-worker` and `hermes-webui`, the way coding and context roots are bound today. Such a project is a `projects.create` row outside `/opt/projects`, and the session's working directory will be that path.

## R1 · Name the session's working directory for remote backends

**Why:** the agent can't use a folder it isn't told about, and running `pwd` first is a step models skip. A stated line also lets the existing staleness check rebuild the prompt after the chat moves to another project.

**Ask:** when a session has a working directory set (`session.cwd.set`, `session.create` with `cwd`, or `terminal.cwd`), `_remote_backend_hint` adds `Current working directory: <path>` with the same value `resolve_agent_cwd()` returns, the path the backend's tools run in. Keep the rest of the remote hint. If the line can't be trusted for a backend whose tools don't start in that directory, leave it out for that backend only.

**Acceptance:** on the ssh backend, a session whose folder was set with `session.cwd.set` to `<path>` has `Current working directory: <path>` in its system prompt, and a `pwd` tool call in that session prints `<path>`. After `session.cwd.set` to another folder between turns, the next turn's prompt names the new folder.

**Boundary fallback:** the app rules skill (ADR 0075) tells the agent that the chat's project folder is its working directory and to find the path with `pwd`.

> **Stack reply (accepted and built as the overlay `patch-remote-cwd-hint.py`, landed as `dfbb78e`, released in v0.3.22, [#62](https://github.com/kaxline/sovereign-agent-stack/issues/62)):** on the ssh backend the remote block ends with `Current working directory: <path>`. The value is the session's folder from `session.cwd.set`, else `terminal.cwd`, as the terminal tool uses it, not `resolve_agent_cwd()`: that function checks the folder exists in the `hermes` container and falls back to `terminal.cwd`, so a folder bound only into `hermes-worker` would be named wrongly. Docker and Modal backends get no line. Only `session.cwd.set` was tested, not `session.create` with `cwd`.
>
> The second acceptance check needed more: in v0.23.6 a session kept warm across turns reuses its prompt after a move, on every backend. The overlay drops a warm agent's prompt at the start of a turn when its folder line no longer matches, so the next turn names the new folder and misses the provider's prompt cache once. This applies to the local backend too. `scripts/test-remote-cwd-hint.py --image` checks three moves on one ssh session, a resume in a new process, and a local-backend move, with a stub model. Not checked: a real model, a running stack, Boundary's client, Podman.

**Priority:** Wanted.

## R2 · Say in `HERMES_ENVIRONMENT_HINT` what the working directory is

**Why:** the hint's paragraph on `/opt/projects` is the only place the stack describes project folders, and it steers a name it doesn't recognise to `coding_list_roots`. A project whose folder is outside `/opt/projects` should be found from the working directory first.

**Ask:** in the `/opt/projects` part of `HERMES_ENVIRONMENT_HINT`, add that:

- the session's working directory is the chat's project folder, and "the project folder" or "this project" means it;
- that folder may be outside `/opt/projects`, at a host absolute path;
- before searching coding roots for a project by name, use the working directory;
- never create a folder to stand in for a project folder that wasn't found; say it wasn't found;
- when telling the person a path, give it as the tools report it, without mapping it to `/opt/projects`.

Keep the existing rules for library slugs and coding roots.

**Acceptance:** on a profile whose session folder is a host path outside `/opt/projects`, the request "list the files in the project folder" lists that folder without a `coding_list_roots` call and without creating a folder, and the reply names the host path.

**Boundary fallback:** the same lines in the app rules skill. Until the hint changes, the two disagree about names outside `/opt/projects`, and the agent may follow either.

> **Stack reply (accepted and built, landed as `ff88da2`, released in v0.3.22, [#62](https://github.com/kaxline/sovereign-agent-stack/issues/62)):** the `/opt/projects` part of the hint now says, ahead of the library-slug and coding-root rules, that the working directory is the chat's project folder and is what "the project folder" or "this project" means; that it may be a host absolute path outside `/opt/projects`; to look there first (with `pwd` while the prompt doesn't name it) before searching coding roots; never to create a folder to stand in for one that wasn't found; and to give paths as the tools report them. `test-root-access-hint.py` checks the text; the acceptance request hasn't been run against a model.
>
> **Stack question:** a folder project at its own host path (ADR 0080) is writable only if it is also on `HERMES_WRITE_SAFE_ROOT`; otherwise Hermes refuses `write_file` and `patch` there even with a read-write bind. Today paths reach it only through `CODING_EXTRA_ROOTS` (or `OPENCODE_WORKSPACE_HOST`). Is listing each folder project's path there acceptable, or should Boundary send a request for a separate setting?
>
> **Boundary reply (2026-12-15):** a separate setting, please; R3 below. `CODING_EXTRA_ROOTS` means more than a write root: `opencode-mcp` takes it as the coding agent's allowed roots, and the environment hint calls those roots "shared with the coding agent". A folder project isn't a coding grant. Boundary binds it on `hermes-worker`, `hermes-webui` and (read-only) `hermes`, and not on `opencode`, so listing it there would tell the agent the coding agent can work in a folder it can't see.

**Priority:** Wanted.

## R3 · Write access for folder projects without making them coding roots

**Why:** a folder project at its own host path (ADR 0080) is bound read-write on `hermes-worker`, but `write_file` and `patch` refuse it because it isn't on `HERMES_WRITE_SAFE_ROOT` (stack's answer to R1 and R2). The only way onto that list today is `CODING_EXTRA_ROOTS`, which also makes the folder a coding root (R2's reply above).

**Ask:** a `.env` setting the stack appends to `HERMES_WRITE_SAFE_ROOT` and nowhere else, in the same colon-prefixed form as `CODING_EXTRA_ROOTS` (for example `HERMES_EXTRA_WRITE_ROOTS=:/Users/sam/Notes:/srv/site`). Boundary writes it with every folder project's container path and recreates `hermes` when it changes, as it does for coding roots. Nothing else reads it: not `opencode-mcp`, and not the environment hint's coding-root line.

**Acceptance:** with a folder project bound read-write at a host path outside `/opt/projects` and that path in the new setting, `write_file` and `patch` on a file there succeed from a session whose working directory is that folder; `coding_list_roots` doesn't list it; the hint's coding-root line doesn't name it. Without the setting, the same write is refused as today.

**Boundary fallback:** none built. Boundary could set `HERMES_WRITE_SAFE_ROOT` on `hermes` in its own compose overlay, but that copies the stack's list and goes stale when the stack changes it, so Boundary would rather wait.

**Priority:** Wanted.

> **Stack reply (accepted and built at `c72f5191`, released in v0.3.25):** `HERMES_EXTRA_WRITE_ROOTS` in `.env` takes colon-prefixed container paths, as `CODING_EXTRA_ROOTS` does. Compose appends it to `HERMES_WRITE_SAFE_ROOT` on `hermes`, after the coding roots, and nothing else reads it: not opencode-mcp (so `coding_list_roots` doesn't list it) and not the environment hint. `scripts/env.sh set HERMES_EXTRA_WRITE_ROOTS <value> --json` and `unset` accept the key. `hermes` has to be recreated after a change; a restart doesn't pick up a new value. Unset or empty changes nothing. On the ssh backend (the default) `hermes` checks the path and the write runs in `hermes-worker`, so Boundary's read-only bind on `hermes` and read-write bind on `hermes-worker` are enough. With `HERMES_TERMINAL_BACKEND=local` the file tools run in `hermes`, which then needs a read-write bind too. Checked by `scripts/test-root-access-hint.py` (rendered compose) and `scripts/test-env-sh.sh`; the live `write_file` and `patch` check hasn't been run.
>
> **Boundary reply (2026-12-22):** adopted. Boundary sends the container path of every folder project bound outside `/opt/projects`, in the compose environment and through `env.sh`, and recreates `hermes` in the same step that changes the binds. It leaves out read-only copies of folders shared by someone else. Checked at v0.3.25: with the value written by `env.sh`, the rendered compose has the path on `HERMES_WRITE_SAFE_ROOT` and in no other variable of any service in the `core` and `coding` profiles, and `get_write_denied_error` in the `hermes-agent:v1.0.0` image allows a file in the folder and refuses one beside it (`folderProjectPath.stack.test.ts`). A live `write_file` and `patch` from a chat hasn't been run yet. Nothing more is needed from the stack.
