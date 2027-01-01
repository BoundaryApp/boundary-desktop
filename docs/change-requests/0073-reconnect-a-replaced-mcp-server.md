# 0073 · Reconnect to an MCP server that was replaced

**Serves:** [coding folders plan](../coding-folders-plan.md), [coding task progress plan](../coding-task-progress-plan.md).
**Status:** Open

## Background

A folder granted to the coding agent is a mount, so Boundary recreates `opencode` and `opencode-mcp` while Hermes keeps running. Hermes still holds its session with the old `opencode-mcp`. The next coding call is refused, and the one after it works.

Checked at v0.3.26, with Hermes v1.0.0's own MCP client and `compose/opencode-mcp/server.py` in throwaway containers:

- The first `coding_start_task` after the recreate returns `{"error": …, "outcome_uncertain": true, "server": "opencode"}` within a second. No task starts. Hermes doesn't repeat a call that can write once its session has expired (`_handle_session_expired_and_retry`, `tools/mcp/handlers.py`). `coding_list_roots` is refused in the same way.
- Without a call, Hermes notices at its next keepalive, which is every 180 seconds by default.
- `reload.mcp` doesn't help: it wakes only servers with no session, and this one still has its old session.
- `POST /v1/mcp/servers/{name}/reconnect` doesn't help either: it wakes only connections Hermes has parked (`compose/hermes/mcp_wake.py`).
- `reconnect_mcp_server` in Hermes does replace the session, and the next call works. No endpoint calls it.

People meet this on the coding access card: they press **Allow**, Boundary asks for the task again as soon as the folder is ready, and that task is refused.

## R1 · Let the reconnect endpoint replace a connected session

**Why:** Boundary knows when it has replaced a server, and Hermes doesn't.

**Ask:** make `POST /v1/mcp/servers/{name}/reconnect` also work for a server Hermes counts as connected. It should ping the session, reconnect when the ping fails, and answer once the new session is ready or the attempt has failed. A `force` field that always reconnects would do as well. Calls in flight on a session that still works should not be cut off.

**Acceptance:** recreate `opencode-mcp`, wait until it is healthy, call the endpoint, then call `coding_start_task`. The first call starts a task.

**Boundary fallback:** Boundary sets `keepalive_interval: 5` on `mcp_servers.opencode`, the least Hermes accepts, and counts a folder as ready 8 seconds after the containers are recreated. Every grant takes those seconds, and Hermes pings `opencode-mcp` every 5 seconds all day. Both go when this ships.

**Priority:** Wanted.

## R2 · Mark the read-only coding tools

**Why:** Hermes can repeat a call by itself when the tool can't write.

**Ask:** set `readOnlyHint` on the coding tools that change nothing: `coding_list_roots`, `coding_get_task_status`, `coding_get_task_result` and `coding_wait_for_task`. Please check that Hermes's retry reads the hint. Boundary hasn't run it.

**Acceptance:** after a recreate, a first `coding_list_roots` returns the folders.

**Boundary fallback:** as in R1.

**Priority:** Nice to have.
