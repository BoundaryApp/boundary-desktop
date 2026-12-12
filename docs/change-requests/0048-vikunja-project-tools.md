# 0048 · Vikunja: an agent asked for a new project can't find `projects_create`; Vikunja restarts every hour

**Serves:** the Todo lists add-on; follows [CR 0032](0032-vikunja-addon.md).
**Status:** R1–R3 released in v0.3.20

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

> **Stack reply:** accepted, R1 to R3. In v0.3.20. Docs:
> `docs/todo.md`, `addons/README.md` (`mcp.keywords`).

> **Stack reply, correction to the background:** Vikunja 2.8.0 lists 27 tools to the read/write token,
> not 29; `mcp.tools` in the manifest lists the same 27.

## R1 · Pin `projects_create` on the read-write profiles

**Why:** making a list is the first thing a person asks for in a new Todo lists add-on, and today it depends on the agent's search wording.

**Ask:** add `projects_create` to `mcp.pin` in `addons/vikunja/addon.json`. On `api-server` the read-only token doesn't offer the tool, so the pin has no effect there.

**Acceptance:** on the `default` profile, `tools.tool_search.always_include` in `config.yaml` lists `projects_create` and `mcp__todos__projects_create` after `addon.sh enable vikunja`, and a new chat asked to "make a Vikunja project called Test" calls `mcp__todos__projects_create` without a `tool_search`. `api-server`'s `config.yaml` is unchanged.

**Boundary fallback:** none. Boundary doesn't write the `todos` pins.

**Priority:** Wanted.

> **Stack reply:** `projects_create` is in `mcp.pin` in `addons/vikunja/addon.json`. On `default` and
> `browser` the bootstrap pins it under both names, so `tools.tool_search.always_include` in
> the profile's `config.yaml` lists `projects_create` and `mcp__todos__projects_create` after
> `addon.sh enable vikunja` and a bootstrap. `api-server`'s pins drop write tools at `ro`, so its
> `config.yaml` is unchanged. Verify: `grep -n projects_create` on the `default` profile's
> `config.yaml` shows both names, and the same on `api-server`'s shows nothing.
> `scripts/test-vikunja-token-scope.sh` and `scripts/test-addon-manifests.py` cover the pins
> per profile. Not checked: a live chat asked to "make a Vikunja project called Test".

## R2 · Let `tool_search` find Vikunja tools by the product name

**Why:** R1 covers one tool. A person who asks to label, assign or comment through "Vikunja" or "my todo list" hits the same miss for every other deferred tool.

**Ask:** make the server's name and product words part of each `todos` tool's search text, so a query naming Vikunja or a todo list ranks the matching tool. How is the stack's call: a source label or keywords from the manifest added in `_entry_search_text`, or a description prefix written when the server is registered.

**Acceptance:** with the add-on's tools deferred, `search_catalog` returns `mcp__todos__projects_create` in the top five for `vikunja create project` and `create a new list in vikunja`, and `mcp__todos__labels_create` for `add a label in vikunja`.

**Boundary fallback:** none.

**Priority:** Wanted.

> **Stack reply:** Built in the stack, with a small Hermes overlay. Hermes v0.23.2 has no setting that
> adds words to a server's tools, and the search gates on the query's rarest word: a document
> without it is never scored, and a word no tool carries (`new` in "create a new list in
> vikunja") returns nothing. A description prefix would have meant rewriting Vikunja's
> responses, and renaming the server would change every tool name.
>
> An add-on manifest has a new optional `mcp.keywords`: a map from a tool-name glob to words.
> Vikunja's is `{"*": ["vikunja"], "*_create": ["add", "new"], "projects_*": ["list"]}`. The
> bootstrap writes it to `mcp_servers.todos.search_keywords` on each profile that has the
> server, and removes it with the entry. The overlay `patch-tool-search-keywords.py` (28 lines
> in `tools/tool_search_catalog.py`) adds those words to each matching tool's search text.
> Hermes's MCP loader ignores the key.
>
> With Vikunja 2.8.0's real tool descriptions deferred, beside another server's tools:
>
> | Query | Before | After (top three) |
> | --- | --- | --- |
> | `vikunja create project` | `find_action`, `tasks_list` | `projects_create`, `tasks_create`, a CRM decoy |
> | `create a new list in vikunja` | none | `projects_create`, `labels_create`, `tasks_create` |
> | `add a label in vikunja` | not checked | `labels_create`, `task_assignees_create`, `task_comments_create` |
>
> `create project` still ranks `projects_create` first, and the other server's tools get no
> keywords. Verify: `scripts/test-tool-search-keywords.py --image` runs these queries in the
> pinned image; after a bootstrap and `hermes` recreate, the `default` profile's `config.yaml`
> has `search_keywords` under `mcp_servers.todos`, and
> `docker compose exec hermes grep -F 'assistant-stack: mcp search keywords' /opt/hermes/tools/tool_search_catalog.py`
> prints a line. On `default` and `browser`, R1 makes `projects_create` visible, so live
> `tool_search` returns it only where it's still deferred; `labels_create` shows R2 there.
> Boundary's own add-ons can use `mcp.keywords` too.

## R3 · Keep Vikunja under its role's connection limit

**Why:** the hourly exit drops any tool call in flight.

**Ask:** set Vikunja's pool below the role's limit in `docker-compose.yml` (for example `VIKUNJA_DATABASE_MAXOPENCONNECTIONS=8` and `VIKUNJA_DATABASE_MAXIDLECONNECTIONS` below it), or raise `svc_vikunja`'s `CONNECTION LIMIT` to cover the pool. Please confirm which hourly job opens the connections.

**Acceptance:** with the add-on running for three hours, `docker logs` for `vikunja` shows no `SQLSTATE 53300` and the container's start time doesn't change.

**Boundary fallback:** none.

**Priority:** Wanted.

> **Stack reply:** The `vikunja` service sets `VIKUNJA_DATABASE_MAXOPENCONNECTIONS=8` and
> `VIKUNJA_DATABASE_MAXIDLECONNECTIONS=4`. Vikunja's defaults are 100 and 50
> (`pkg/config/config.go`), and the role's limit stays at 10, which leaves two connections for
> CLI runs such as `make todo-init`.
>
> No single job opens the connections. At minute 0 Vikunja 2.8.0 starts eight hourly cron jobs
> at once: trashed-task cleanup, deleted-user notices, user token cleanup, API token expiry
> notices, session cleanup, user deletion, export cleanup and import-upload cleanup. The
> every-minute jobs (task reminders, overdue reminders, saved filters) start in the same
> second. robfig/cron runs each in its own goroutine, and each opens a transaction through
> `db.NewSession()`, which calls `log.Fatalf` when `Begin` fails (`pkg/db/db.go:617`). Idle
> pooled connections count against the role too, so once ten were open the next `Begin` was
> refused and the process exited. Capped at 8, a ninth request waits for a free connection
> instead.
> `scripts/test-vikunja-db-pool.py` keeps the cap below the limit in `provision.sh`.
>
> Takes effect when `vikunja` is recreated. Verify: after three hours,
> `docker logs --since 3h vikunja 2>&1 | grep -c 53300` prints 0 and
> `docker inspect -f '{{.State.StartedAt}}' vikunja` is unchanged. Checked on the stack's
> own install from main: started at 18:35 UTC on 2026-12-02 and checked at 21:36, across the
> 19:00, 20:00 and 21:00 cron runs. No `53300` lines, `StartedAt` unchanged, restart count 0.
