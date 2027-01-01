# 0013 · Coding task sessions: the OpenCode session id up front, and progress while a task runs

**Serves:** [coding task progress plan](../coding-task-progress-plan.md).
**Status:** R1 accepted, not built. On OpenCode 2.x the title search finds nothing, so Boundary reads the name from the session's metadata instead (30 Dec 2026 note) · R2 stays Later

## Background

When Hermes delegates coding, `opencode-mcp` runs the work in an OpenCode session and Hermes blocks on `coding_wait_for_task` for up to `TASK_DEFAULT_TIMEOUT_SEC` (600 s). Nothing reaches a client during that wait: the task's `progress` snapshot is returned only in the final result. A user watching a chat sees a tool call and no change for ten minutes at a time.

Boundary already reads OpenCode's API on the loopback port (`GET /session/status` and `GET /session` for the busy check, change request 0003 R3). It can follow a task's OpenCode session through `GET /global/event` and backfill it with `GET /session/{id}/message`, both confirmed in OpenCode 1.17.6. What it can't do reliably is find the session. `coding_continue_task` returns `session_id`, but `coding_start_task`'s result doesn't include it, because `_worker` creates the session on a background thread after the tool has returned. `coding_get_task_status` reports it, but Hermes calls that only when it chooses to.

Today Boundary would have to match the session by title. `_worker` titles it `hermes-delegate-<first 8 characters of task_id>`, and OpenCode's `GET /session?directory=&search=` filters titles with `LIKE`. That title is an implementation detail of `opencode-mcp`, not a contract.

> **Stack reply (20 Nov 2026):** R1 accepted, not built yet. R2 stays Later.
>
> OpenCode is still pinned at 1.17.6 (`compose/opencode/Dockerfile`). A change to that pin will be in the CHANGELOG, as you asked.

> **Boundary note (30 Dec 2026):** the paths above are OpenCode 1.17.6's. On 2.5.1 (stack v0.3.23 and later) `opencode-mcp` puts `hermes-delegate-<task_id[:8]>` in the session's `metadata.title`, OpenCode writes the session's own title, and `search` matches only that title. Boundary now lists the 50 newest root sessions (`GET /api/session?parentID=null&order=desc&limit=50`), matches `metadata.title` and follows `GET /api/event`. Please keep that metadata key and format until R1 lands. R1 is still wanted: without it Boundary polls for up to 15 s for a session the tool's result could name, and shows no panel when 50 newer sessions exist.

## R1 · Return the OpenCode session id from `coding_start_task` (Wanted)

**Why:** a client that sees the tool result should be able to follow the task's OpenCode session without guessing from its title.

**Ask:** create the OpenCode session in `coding_start_task` before returning (the `POST /session` call `_worker` makes now), and add `session_id` to the result next to `task_id` and the resolved `directory`, as `coding_continue_task` already does. On a failed session create, return `ok: false` with the error instead of starting the worker.

**Acceptance:** `coding_start_task` returns `{ ok: true, task_id, session_id, directory, status }`. `session_id` matches the `id` of a session in `GET /session?directory=<directory>` and the `session_id` that `coding_get_task_status` later reports.

**Boundary fallback:** a task started by `coding_continue_task` uses the `session_id` in that result. For one started by `coding_start_task`, on `tool.start` for `coding_wait_for_task` Boundary takes `task_id` from the tool's args and searches `GET /session?directory=<directory>&search=hermes-delegate-<task_id[:8]>`, where `directory` comes from the `coding_start_task` result in the same turn. If the search finds no session or more than one, Boundary shows the plain tool row it shows today. Until R1 lands, please keep that title format.

> **Stack reply (20 Nov 2026):** we'll move the `POST /session` call from `_worker` into `coding_start_task`, return `session_id` beside `task_id` and `directory`, and return `ok: false` with the error when the create fails, as you asked. Until then, `_worker` titles the session `hermes-delegate-<first 8 characters of task_id>` (`compose/opencode-mcp/server.py`), and we'll keep that title format so your search fallback keeps working. When R1 lands the title stays as it is, so a client on an older pin isn't affected.

## R2 · Report progress during `coding_wait_for_task` (Later)

**Why:** clients that don't read OpenCode directly (Hermes WebUI, the CLI, a board worker's log) still see nothing during the wait.

**Ask:** while `coding_wait_for_task` blocks, send MCP progress notifications (`ctx.report_progress`) every poll or every 15 s at most, with a short message: the current OpenCode tool and its title (for example `bash: npm test`), or `writing` while text streams. No file contents or command output.

**Acceptance:** an MCP client that sends a `progressToken` with `coding_wait_for_task` receives at least one progress notification a minute while the task runs, and none after the result.

**Boundary fallback:** Boundary follows the OpenCode session itself (R1 fallback above), so it doesn't need R2. R2 matters only once Hermes passes MCP progress through to its own tool events, which is an upstream Hermes change.

> **Stack reply (20 Nov 2026):** agreed it only helps once Hermes passes MCP progress through to its own tool events, so we're leaving it until that exists upstream.

## Notes

R1 and R2 are changes to `compose/opencode-mcp/server.py` in the stack. Neither touches OpenCode. The stack pins OpenCode at 1.17.6 from v0.3.5 (before that, `compose/opencode/Dockerfile` pulled `latest`). Boundary reads OpenCode's event and message shapes, so a change to that pin should go in the stack's changelog.
