# 0071 · A coding server per folder

**Serves:** [coding folders plan](../coding-folders-plan.md), Phase 6 ([ADR 0028](../adr/0028-coding-folders.md) §14).
**Status:** Open
**Withdraws:** [0003](0003-coding-folders.md) R6 and R7.

## Background

Every folder granted to the coding agent is a mount on the one `opencode` container, so a grant recreates `opencode` and `opencode-mcp` and ends the tasks running in them. Boundary will instead run one OpenCode container per granted folder. It starts the container when a task needs it and removes it when it is idle. A container sees only its own folder, so the mount stays the limit.

For that, `opencode-mcp` has to find a folder's server on each request and be able to ask for one. Neither it nor the agent gets access to the container engine. `opencode-mcp` writes a small file, the lease, and Boundary starts the container.

What was read in the stack at v0.3.26:

- `compose/opencode-mcp/server.py` reads `OPENCODE_BASE_URL`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_WORKSPACE_HOST` and `CODING_EXTRA_ROOTS` once, when it starts. `_client()` uses the one address and password for every task.
- Tasks are kept in memory with their `directory` and `session_id`. `coding_continue_task` reuses both.
- `_list_messages()` and `_active_sessions()` log a failed read and go on, so a task whose server is gone runs to its time limit (600 seconds by default).
- The container runs as `nobody` with a read-only root and no capabilities (`compose/opencode-mcp/Dockerfile`, `compose/base.yml`), so it can write only to a folder mounted for it.
- `/health` is reachable only on the compose network.

Boundary's overlay will mount two folders on `opencode-mcp`: one read-only that holds the servers file, and one writable by `nobody` for the leases. It mounts the folder and not the file, because Boundary replaces the file by rename, which a single-file mount doesn't follow ([0070](0070-opencode-fail-closed.md)).

## R1 · Look up the server per task

**Why:** a new folder, or a new container for a folder, has to be usable without a restart.

**Ask:** when `CODING_SERVERS_FILE` is set, read it on every `coding_start_task` and `coding_continue_task`. Its folders replace `CODING_EXTRA_ROOTS` for matching, and `coding_list_roots` reports them. `OPENCODE_WORKSPACE_HOST` stays a root on `OPENCODE_BASE_URL`. When roots overlap, the longest match wins. Use the matched folder's address and password for that task's whole life: prompt, polling, diff and stop.

```json
{
  "version": 1,
  "folders": [
    { "id": "a1b2", "root": "/abs/a", "url": "http://opencode-a1b2:4096", "password": "…", "ready": true },
    { "id": "c3d4", "root": "/abs/b", "ready": false, "waiting": true },
    { "id": "e5f6", "root": "/abs/c", "ready": false, "error": "The coding agent for this folder didn't start.", "error_lease": "9f2c" }
  ]
}
```

`url` and `password` are there only while `ready` is true. A missing or unreadable file means no granted folders: log it, and keep the workspace root working. Never log the file's content.

**Acceptance:** with two folders listed and ready, a task in each runs on its own server at the same time. Adding a folder to the file needs no restart. A server replaced between two prompts is picked up by `coding_continue_task`, which continues the same session.

**Boundary fallback:** every grant recreates the coding agent, as today.

**Priority:** Wanted.

## R2 · Ask for a server and wait

**Why:** a folder has no container until a task needs one.

**Ask:** `CODING_LEASES_DIR` names the writable folder. Before a task uses a folder:

1. Create `<CODING_LEASES_DIR>/<id>` with a new random value in it (letters, digits, `-` and `_`, up to 64), or touch it when another task already holds it.
2. Then read the servers file, in that order. Boundary withdraws a server from the file before it checks the leases one last time and removes the container, so a task that writes its lease first can't miss the change.
3. Read the file again until `ready` is true and the server answers. Meanwhile the task is `pending` with the progress "Starting the coding agent for this folder".

Fail after 120 seconds with a clear error. A folder with `"waiting": true` is queued behind other folders: keep waiting without counting that time, and say so in the progress. A folder with `error` fails the task at once with that text, but only when `error_lease` is the value in the lease the task holds. Any other `error` is about an earlier task and may still be there when the next one starts, so ignore it.

If the server goes away before it has accepted the prompt, go back to step 1. After that, read the file again whenever the server doesn't answer. Fail the task when the folder has an `error` for its lease, with that text, or when the file no longer lists the folder as ready with the same `password`, which every container has of its own. While the server answers, the task goes on, also when the folder has left the file.

**Acceptance:** a task in a folder that isn't ready is `pending`, creates the lease, and runs once the file says `ready`. An `error` written during a task ends it within one poll. A folder that waits for five minutes and then becomes ready still runs its task.

**Boundary fallback:** none needed; Boundary uses this only with R4.

**Priority:** Wanted.

## R3 · Keep the lease while working

**Why:** Boundary removes idle containers and must not remove a working one.

**Ask:** touch the lease every 30 seconds while a task on that folder is pending or running, and delete it when the last one ends. Boundary treats a lease that hasn't changed for 2 minutes as gone, which covers a restart of `opencode-mcp`. Delete leftover leases at start, since a restart loses the tasks.

**Acceptance:** with two tasks in one folder, the lease's modification time moves at least every 30 seconds until the second one ends, and then the file is gone.

**Boundary fallback:** Boundary also asks each server for its running sessions.

**Priority:** Wanted.

## R4 · Say it's supported

**Why:** Boundary has to know before it moves the folders off the shared container.

**Ask:** `/health` reports `"folder_servers": 1`, whether or not `CODING_SERVERS_FILE` is set. Boundary reads it first and sets the variables only then.

**Acceptance:** `curl http://127.0.0.1:8000/health` inside the container includes `"folder_servers": 1` with the variables unset.

**Boundary fallback:** without the field, Boundary sets neither variable and grants work as they do now.

**Priority:** Wanted.

## R5 · Tell Hermes

**Why:** a task sees one folder. Today it can reach every coding root.

**Ask:** the `delegate-coding` skill says that a task works in one coding root, and that work across two roots is two tasks.

**Acceptance:** asked to change something in two repositories that are separate roots, Hermes starts a task in each.

**Boundary fallback:** a task that names a file in another root doesn't find it and says so.

**Priority:** Wanted.

## Unchanged

With `CODING_SERVERS_FILE` unset, everything works as it does now, including `CODING_EXTRA_ROOTS` and `make coding-root-add`. Path aliases, `/tasks` and the task time limit don't change.
