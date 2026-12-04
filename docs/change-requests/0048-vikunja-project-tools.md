# 0048 · Vikunja: an agent asked for a new project can't find `projects_create`; Vikunja restarts every hour

**Serves:** the Todo lists add-on; follows [CR 0032](0032-vikunja-addon.md).
**Status:** Draft

## Background

Checked on an install running stack v0.3.18, Vikunja 2.8.0 and Hermes v0.23.2.

The `todos` MCP server registers all 29 Vikunja tools on the `default` profile, and that profile's key is the read-write token (`assistant-hermes-rw`, which holds `projects.create`). `addons/vikunja/addon.json` pins five of them in `mcp.pin`: `tasks_list`, `tasks_read`, `tasks_create`, `tasks_update` and `projects_list`. Everything else, `projects_create` included, is deferred behind `tool_search`.

Asked to make a new project, the agent searched once with the query `vikunja create project`. `tool_search` returned only `mcp__todos__find_action`. The agent then asked `tool_describe` for a guessed name, `mcp_todos_projects_create`, got `not_found`, and moved to `terminal` and `execute_code`, where it called `POST /api/v2/projects` with no token and got a 401. It never used `find_action` or `do_action`. Two chats on the same day ended without the project.

Running `tools/tool_search_catalog.search_catalog` from the pinned image over the deferred Vikunja tools gives:

| Query | Top matches |
| --- | --- |
| `create project` | `projects_create`, then the other `*_create` tools |
| `vikunja create project` | `find_action` only |
| `add project` | `task_comments_create` only |
| `new todo list project` | none |
| `create a new list in vikunja` | none |

The tool descriptions never say "Vikunja" or "list", so queries that use the product name or the word a person uses for a project miss it. "Vikunja" appears only in `find_action`'s description.

Separately, Vikunja exits at the top of every hour with `Failed to begin database transaction: ... FATAL: too many connections for role "svc_vikunja" (SQLSTATE 53300)` and the container restarts. `compose/postgres/provision.sh` creates `svc_vikunja` with `CONNECTION LIMIT 10`, and `docker-compose.yml` sets no `VIKUNJA_DATABASE_MAXOPENCONNECTIONS`, so Vikunja uses its own pool default. A chat that lands on the hour gets a failed tool call.

## R1 · Pin `projects_create` on the read-write profiles

**Why:** making a list is the first thing a person asks for in a new Todo lists add-on, and today it depends on the agent's search wording.

**Ask:** add `projects_create` to `mcp.pin` in `addons/vikunja/addon.json`. On `api-server` the read-only token doesn't offer the tool, so the pin has no effect there.

**Acceptance:** on the `default` profile, `tools.tool_search.always_include` in `config.yaml` lists `projects_create` and `mcp__todos__projects_create` after `addon.sh enable vikunja`, and a new chat asked to "make a Vikunja project called Test" calls `mcp__todos__projects_create` without a `tool_search`. `api-server`'s `config.yaml` is unchanged.

**Boundary fallback:** none. Boundary doesn't write the `todos` pins.

**Priority:** Wanted.

## R2 · Let `tool_search` find Vikunja tools by the product name

**Why:** R1 covers one tool. A person who asks to label, assign or comment through "Vikunja" or "my todo list" hits the same miss for every other deferred tool.

**Ask:** make the server's name and product words part of each `todos` tool's search text, so a query naming Vikunja or a todo list ranks the matching tool. How is the stack's call: a source label or keywords from the manifest added in `_entry_search_text`, or a description prefix written when the server is registered.

**Acceptance:** with the add-on's tools deferred, `search_catalog` returns `mcp__todos__projects_create` in the top five for `vikunja create project` and `create a new list in vikunja`, and `mcp__todos__labels_create` for `add a label in vikunja`.

**Boundary fallback:** none.

**Priority:** Wanted.

## R3 · Keep Vikunja under its role's connection limit

**Why:** the hourly exit drops any tool call in flight.

**Ask:** set Vikunja's pool below the role's limit in `docker-compose.yml` (for example `VIKUNJA_DATABASE_MAXOPENCONNECTIONS=8` and `VIKUNJA_DATABASE_MAXIDLECONNECTIONS` below it), or raise `svc_vikunja`'s `CONNECTION LIMIT` to cover the pool. Please confirm which hourly job opens the connections.

**Acceptance:** with the add-on running for three hours, `docker logs` for `vikunja` shows no `SQLSTATE 53300` and the container's start time doesn't change.

**Boundary fallback:** none.

**Priority:** Wanted.
