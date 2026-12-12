# 0056 · The chat's project folder in the prompt

**Serves:** [ADR 0080](../adr/0080-folder-projects-at-their-own-path.md) (folder projects at their own path).
**Status:** draft, not sent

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

**Priority:** Wanted.
