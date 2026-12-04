# 0046 · Coding folders a client syncs to a remote host: roots at another container path, and the changes since a cursor

**Serves:** [ADR 0073](../adr/0073-folders-on-a-remote-stack.md), [remote stack plan](../remote-stack-plan.md); follows [CR 0037](0037-remote-stack-host.md) and [CR 0003](0003-coding-folders.md).
**Status:** R1–R5 delivered (unreleased) · R4 answer drafted, not sent

## Background

Since CR 0037, Boundary can run the stack on another computer over SSH. The stack's containers there can't see folders on the computer Boundary runs on, so coding folders are unavailable on a remote stack. ADR 0073 decides that Boundary keeps a copy of each coding folder the user opts in on the host, and syncs it both ways over the SSH connection it already holds: SFTP for file contents, and a stack command to learn what the agent changed on the host.

Today a coding root is a same-path bind. `scripts/coding-root.sh add DIR` (v0.3.18) checks that `DIR` exists on the host, appends it to `CODING_EXTRA_ROOTS` in `.env`, and adds a bind of `DIR` at `DIR` to the terminal backend and `opencode` in `docker-compose.override.yml`. On a local stack Boundary writes its own compose overlay instead, with each granted folder bound at its own path and top-level `.env` files shadowed by an empty read-only file (CR 0003, `CODING_ROOTS_APP_MANAGED=1`).

On a remote host neither works as it is. Boundary passes no compose overlay to a remote stack (CR 0037 Background response), and the folder's path on the client, such as `/Users/you/code/app`, doesn't exist on a Linux host. ADR 0073 §5 keeps the container path the same as the client's path, so paths the agent reports in chat still name the user's own folder. That needs a root whose host folder and container path differ.

What stays the same: Boundary owns the grant list and the sync, the stack never reads the client's disk, and a local stack keeps Boundary's overlay.

Boundary never copies top-level `.env` and `.env.*` files to the host (ADR 0073 §8), so the copy has none to shadow.

> **Stack reply:** R1, R2, R3 and R5 accepted, with the changes below, on the stack's main and unreleased. R4 gets a separate reply.
>
> **What the CR missed.**
>
> - `CODING_EXTRA_ROOTS` is read as container paths by `opencode-mcp`, `HERMES_WRITE_SAFE_ROOT` and the environment hint, but as host paths by `sync-terminal-backend.sh` (which `make up` runs on every start), `doctor.sh` and the project index. A client path there would make `make up` bind a nonexistent host path. The key stays the list of container paths; each synced root's host folder is kept in a registry, `<data root>/coding-roots/roots.json`, and everything that turns roots into binds reads both.
> - OpenCode ran as root, so on a Linux host every file the agent wrote through it was root-owned and the SSH user couldn't change or delete it over SFTP. OpenCode now runs as `HERMES_UID:HERMES_GID`, like `hermes-worker`. Files it wrote before stay root-owned; the CHANGELOG gives the `chown` that fixes them.
> - The recreate list was short by one service: `CODING_EXTRA_ROOTS` feeds `HERMES_WRITE_SAFE_ROOT` on `hermes`, and Hermes's `write_file` and `patch` check it even when the shell runs on `hermes-worker`. A new root needs the terminal service, `hermes`, `opencode` and `opencode-mcp` recreated. Recreating `hermes` ends a chat turn in progress, which matters for R3.
>
> **Not checked yet:** a Linux host and a real SFTP write as the SSH user; `hermes`'s `write_file` under a synced path (only the compose config shows the path in `HERMES_WRITE_SAFE_ROOT`); `--apply` blocked by a real live chat turn (tests only, the throwaway stack had no model).
>
> **Upgrade note:** rebuild `opencode` and `opencode-mcp` (`docker compose build opencode opencode-mcp`) and recreate `hermes` before using these commands. Without the `opencode-mcp` rebuild, `--apply` reports `busy`, because it can't read the tasks.

> **Stack questions:**
>
> 1. Does Boundary sync `.git`? ADR 0073 §8 doesn't say. If it doesn't, commits the agent makes on the host never reach the client. This also decides which directories R4's `changes` should skip by default.
> 2. What container paths can a Windows client name? R1's path rules assume POSIX paths.
> 3. Is `busy` unless `--force` right for R3, or does Boundary want the CR's report-afterwards behaviour as the default?

> **Boundary reply:**
>
> 1. **Yes, `.git` syncs, as a unit.** [ADR 0073](../adr/0073-folders-on-a-remote-stack.md) §7 decides it: the coding agent commits, so `.git` travels with the working tree. A conflict copy inside `.git` would corrupt the repository, so when both sides changed `.git` since the last sync Boundary pauses the folder and asks which side to keep, then copies that side's `.git` over the other's. For R4 that means `changes` should list files under `.git` like any others, and by default skip nothing, as the CR asks. Boundary leaves out what §8 never copies (files git ignores, symbolic links, files over 100 MB, top-level `.env` files) on its side. If hashing ignored trees such as `node_modules` on every full listing turns out too slow for the acceptance target, an exclude option Boundary passes would suit us better than a fixed default.
> 2. **Windows clients name the WSL form of the path.** For `C:\Users\you\code\app` Boundary passes `--container-path /mnt/c/Users/you/code/app`: `/mnt/`, the drive letter in lower case, then the path with `/` separators. It is the path a local stack on WSL2 binds the same folder at, so the agent sees one path for a folder whichever host runs the stack, and R1's POSIX rules apply unchanged (no `:`, absolute, no trailing slash). Boundary turns `/mnt/<drive>/…` paths an agent reports back into Windows paths on its side. Please keep `/mnt` off the refused list.
> 3. **Keep `busy` unless `--force`.** It matches what Boundary does on a local stack ([ADR 0028](../adr/0028-coding-folders.md) §7): before a recreate it checks for running coding work and offers to add the folder when it finishes, by default, or to stop the task and add it now. Boundary will run `add` when the user grants the folder, `add --apply` once nothing runs, and `--force` only when the user picks stopping the task.

## R1 · A coding root whose host folder the stack creates, bound at a path the client names

**Why:** the copy needs a folder on the host that the coding agent can write, bound into the terminal backend and `opencode` at the client's path.

**Ask:** a command (in `coding-root.sh` or a new script) with `--json` output:

- `add --container-path PATH --id ID` creates an empty folder for the root in a location the stack chooses, bound at `PATH` on the same services `coding-root.sh add` binds today, adds `PATH` to `CODING_EXTRA_ROOTS`, and prints the host folder, the container path and the services to recreate. `ID` is the client's name for the root (a UUID), so a second `add` with the same `ID` returns the existing root instead of making another.
- The host folder is owned so the coding agent's uid (`HERMES_UID`, CR 0021) can write it, and so the SSH user that runs the command can write it over SFTP. If one owner can't serve both, say what the stack does instead (a shared group, for example).
- `PATH` follows `validate_path`'s rules except that it needn't exist on the host. It is refused when it sits inside or above another root's container path, or inside the stack folder, `/opt/data` or another path the stack mounts.
- The host folder sits outside the stack folder, so `install.sh` and `upgrade.sh` leave it alone, and outside what `backup.sh` copies unless the stack thinks a copy belongs there. Say which.
- `list` prints each root with its `ID`, host folder, container path and size.

**Acceptance:** after `add --container-path /Users/you/code/app --id <uuid>` and the printed recreate, `opencode` and the terminal backend see an empty writable folder at `/Users/you/code/app`, and a file the SSH user writes over SFTP into the host folder appears there. A second `add` with the same `ID` changes nothing. `coding_start_task` with a directory under `/Users/you/code/app` doesn't return `needs_access`.

**Boundary fallback:** none. Coding folders stay unavailable on a remote stack, as they are now.

**Priority:** Blocking for coding folders on a remote stack.

> **Stack reply (delivered, unreleased):** `scripts/coding-root.sh add --container-path PATH --id ID --json` creates `<data root>/coding-roots/ID/`, binds it at `PATH` on the terminal service and `opencode` in `docker-compose.override.yml`, adds `PATH` to `CODING_EXTRA_ROOTS` and records the root in the registry. It prints `{"phase":"done","id","hostPath","containerPath","created","recreate":[...]}`. A second `add` with the same ID and path prints the existing root with `"created": false` and changes nothing; the same ID with another path is `bad_input` (exit 2).
>
> Ownership is one owner, not a shared group: root ignores group bits on write and OpenCode's umask isn't the stack's to set. The folder belongs to `HERMES_UID:HERMES_GID`, mode 2775 on Linux (0775 on macOS, which refuses setgid there). On Linux `setup.sh` sets `HERMES_UID` to the installing user, who is the SSH user Boundary connects as. If the user running `add` isn't `HERMES_UID`, `add` stops with `owner_mismatch` (exit 1) naming both uids, before writing anything. `PATH` must be absolute with no trailing slash, `..`, `:` or `,`, and is refused inside or above the primary root, another coding root or a context root, the stack folder or the data root, or a path the containers use (`/opt`, `/etc`, `/usr`, `/bin`, `/sbin`, `/lib*`, `/proc`, `/sys`, `/dev`, `/root`, `/tmp`, `/var`, `/run`, `/home/opencode`). It need not exist on the host. The folder sits in the data root, which `install.sh` and `upgrade.sh` leave alone; `backup.sh` leaves `coding-roots/` out, since a copy taken mid-sync is inconsistent.
>
> `list --json [--no-size]` prints every root as `{kind: "primary" | "extra" | "synced", id, hostPath, containerPath, bytes}`. Plain roots have `id: null` and the same host and container path. `bytes` comes from `du -sk` and is null with `--no-size`, which matters for a large root. Use `coding-root.sh` for synced roots, not `env.sh`: `env.sh` still lets a client set any `CODING_*` key, including `CODING_EXTRA_ROOTS`, but that bypasses the registry and the binds.

## R2 · Removing a root

**Why:** a user who removes a grant, turns the copy off or moves the stack back to their computer ends the copy (ADR 0073 §10). `coding-root.sh` has no remove today.

**Ask:** `remove --id ID [--delete-folder]` takes the root out of `CODING_EXTRA_ROOTS` and the binds, and prints the services to recreate. Without `--delete-folder` the host folder stays. Removing an unknown `ID` exits 0 and says so in the JSON.

**Acceptance:** after `remove --id <uuid>` and the recreate, the container path is gone from both services and the host folder is still there. With `--delete-folder`, the host folder is gone too.

**Boundary fallback:** none. Boundary leaves the root in place and says so in Folders.

**Priority:** Blocking.

> **Stack reply (delivered, unreleased):** `remove --id ID [--delete-folder] --json` takes the root out of `CODING_EXTRA_ROOTS`, both binds and the registry, and prints `{"phase":"done","id","removed","hostPath","containerPath","folderDeleted","recreate":[...]}`. The folder stays unless `--delete-folder`, which deletes only a `coding-roots/ID` folder the stack made. An unknown ID exits 0 with `"removed": false` and `"recreate": []`. `add` and `remove` hold the stack's config lock; a second caller gets `busy` (exit 1) with the holder.

## R3 · Applying a root change without a full restart

**Why:** `coding-root.sh add` asks the user to recreate the terminal backend, `opencode` and `opencode-mcp`. Boundary runs that over SSH, and a recreate that stops a running coding task loses work. Locally ADR 0028 §7 warns before that restart, using CR 0003 R3's list of running tasks.

**Ask:** an `apply` step, or `--apply` on `add` and `remove`, that recreates only the services whose binds changed, and reports in its JSON whether a coding task was running and was stopped. If CR 0003 R6–R8 (allowlists read from a file) land first, use them here.

**Acceptance:** `add --apply` with no coding task running leaves the new root visible without the user running compose. With a task running, the JSON says so.

**Boundary fallback:** Boundary runs `docker compose up -d --force-recreate` for the printed services through `scriptCompose`, after warning that running coding tasks stop.

**Priority:** Wanted.

> **Stack reply (delivered, unreleased):** `--apply` on `add` and `remove` recreates the four services (terminal service, `hermes`, `opencode`, `opencode-mcp`) with `docker compose up -d --wait --force-recreate` from the stack folder, so `COMPOSE_FILE`, the project name and the override resolve as for `make up`. It recreates all four rather than only the services whose binds changed, for the `hermes` reason above.
>
> Differs from the ask: it asks first. Before writing anything it reads running coding tasks (a new `GET /tasks` on `opencode-mcp`, whose task table a recreate drops, so a stopped task can't be resumed or fetched with `coding_get_task_result`) and live chat turns (a new gateway method, `session.live_turns`, returning `{session_id, status, turn_started_at, idle_s}` per turn, with no titles, previews or session keys). If either list is non-empty, `--apply` stops with `busy` (exit 1) and changes nothing; the error line carries `"tasks"`, `"liveTurns"` and `"liveTurnsReason"`. It also stops if a running `opencode-mcp` doesn't answer. Live turns that can't be read (`hermes` stopped, or a gateway without the method) don't block; `liveTurns` is then `null` and `liveTurnsReason` says why. `--force` recreates anyway, and the done line adds `"recreated"`, `"interrupted": {"tasks", "liveTurns"}` and `"liveTurnsReason"`. A no-op (an unknown ID, an already covered plain path) recreates nothing (`"recreated": []`). A repeated `add --apply` recreates again, so Boundary can `add` when the user grants the folder and `add --apply` later when nothing runs. If compose fails, the change stays written and the error is `compose_failed` with compose's last lines in `logTail`. Checked on a throwaway macOS Docker Desktop stack, where a full apply took about 50 seconds: with nothing running, `add --apply` leaves the new root visible in `opencode`, the terminal service and `HERMES_WRITE_SAFE_ROOT`; with a coding task running it reports `busy` and names the task.

## R4 · The changes in a root since a cursor

**Why:** to sync, Boundary needs to know which files the agent changed on the host. Listing the whole tree over SFTP every few seconds is too slow for a repository, and it can't tell a file the agent rewrote with the same size and second-resolution mtime from one it didn't touch.

**Ask:** a command with `--json` output: `changes --id ID [--since CURSOR]`.

- Without `--since` it prints every file in the root with path (relative, `/`-separated), size, mtime in nanoseconds and SHA-256, plus a cursor.
- With `--since` it prints the files created, changed or deleted since that cursor, with the same fields (deleted files with path only), plus a new cursor. If the stack can't answer from that cursor (the watcher restarted, the history was trimmed), it says so with `"reset": true` and prints the full listing.
- It counts symbolic links as entries with a `link` flag and no hash, and doesn't follow them. It skips nothing else: Boundary decides what to sync.
- A watcher that keeps the history (inotify on Linux, or whatever works on Docker Desktop on a Mac, where files may change inside the VM) runs only while the root exists, and costs nothing for a stack with no roots from R1.

A `--wait SECONDS` option that blocks until there is a change or the time passes would let Boundary follow changes without polling. That part is Later.

**Acceptance:** after the agent writes, renames and deletes files under the root, `changes --since` lists each of them once with the right hash, and nothing Boundary didn't ask about. A restart of the watcher gives `"reset": true` on the next call. A repository of 50,000 files gives its full listing in under ten seconds on a 2-core Linux VPS.

**Boundary fallback:** a full listing over SFTP on connect and every ten minutes, hashing only files whose size or mtime changed. Agent changes then take up to ten minutes to reach the client.

**Priority:** Wanted. Coding folders work with the fallback, slowly.

> **Stack reply (delivered, unreleased):** R4 accepted, with a scan instead of a watcher and with `--exclude-dir` instead of "skips nothing". On the stack's main, unreleased. Docs: `docs/opencode.md#changes-in-a-synced-root` in the stack.
>
> ```
> scripts/coding-root.sh changes --id ID [--since CURSOR] [--exclude-dir NAME]... --json
> ```
>
> **No watcher.** A watcher has to survive restarts, see writes made inside Docker Desktop's VM, and cost nothing when idle. A scan that keeps the previous manifest answers the same question with nothing running between calls. Each call stats every entry and compares `(size, mtime_ns, ctime_ns, inode)` with the manifest the cursor names. It hashes (SHA-256) only the files whose stat moved, stores a new manifest under a new cursor, and prints the difference. ctime and the inode change on every write, so a rewrite that keeps the size and lands in the same mtime second is still caught, which was the case the CR worried about. A stack with no synced roots does no work.
>
> **Output.**
>
> ```json
> {"phase":"done","id":"ID","cursor":"9f…","since":"4c…","reset":false,"full":false,
>  "files":[{"path":"src/app.ts","size":812,"mtimeNs":1795440819781423576,"sha256":"98ea…"},
>           {"path":"current","size":7,"mtimeNs":1795440819787413571,"link":true,"target":"v2/main"}],
>  "deleted":[{"path":"src/old.ts"}],"unreadable":[]}
> ```
>
> - Without `--since`, `files` is every file and `full` is true. With a known cursor, `files` holds what was created or changed and `deleted` what is gone. A rename is a delete and a create.
> - Paths are relative to the root and `/`-separated.
> - Symbolic links are entries with `link: true` and their `target`, no hash, and are not followed. Sockets and FIFOs are left out.
> - A cursor is a random id. The stack keeps the manifests for the two newest cursors, so if a reply never reaches Boundary, repeating the call with the cursor it sent gives the same changes, plus any made since, under a new cursor. A cursor the stack no longer has gives `"reset": true` with the full listing. That happens when it is older than the two newest, or when the root was removed with `--delete-folder` and added again under the same ID. There is no watcher whose restart could cause one.
> - A file being written while it is hashed is listed with its new size and mtime and `"sha256": null`, then listed again with its hash on the next call. So the CR's "each of them once" holds except for a file caught mid-write, which is listed twice.
> - `unreadable` names entries that couldn't be listed or read. An entry blocked by permissions keeps its last listed state, so a folder that is briefly unreadable doesn't show its files as deleted. A name that isn't UTF-8 is named in `unreadable` on every call and never listed in `files`.
> - An unknown ID (including a removed root) or a malformed cursor is `bad_input` (exit 2). A root whose folder is missing is `command_failed` (exit 4).
>
> **Excluding directories.** ADR 0073 §8 has the agent install dependencies on the host, so `node_modules`, `.git` and build output can hold far more than 50,000 files, and listing them on every call spends the budget the acceptance test sets. `--exclude-dir NAME` (repeatable) skips every directory with that name at any depth. Nothing is skipped by default, so the answer to question 1 above only changes what Boundary passes: `.git` goes in the list unless Boundary syncs it, along with `node_modules` and build output folders. Pass the same names on every call. A file the last manifest holds that a new exclude now hides is reported as deleted.
>
> **Timing.** Measured on macOS (APFS, 10 cores) with the files in the page cache, not on a 2-core Linux VPS:
>
> - 50,000 small files (5.7 MB), full listing with no manifest, end to end: 1.8 s. The same call once a manifest exists: 0.4 s.
> - A real repository (Boundary's own checkout) with `node_modules`, `.git`, `dist`, `build` and `target` excluded: 16,199 files, 3.4 GB. The scan alone took 5.1 s hashing from scratch, 0.13 s when nothing moved.
> - The same checkout excluding only `.git`: 271,548 files, 54 s from scratch, 7.6 s when nothing moved.
>
> The stack expects the 50,000-file target to hold on a 2-core VPS, but hasn't measured it. Only the first listing of a root hashes everything. Later listings without a cursor reuse the hashes from the newest manifest.
>
> **Later:** `--wait SECONDS`, as the CR has it.
>
> **Not checked yet:** a Linux host, and changes made over real SFTP; the scan run through the Hermes image's python3, which the stack uses when the host has no python3 3.9 or later; writes made by the agent inside the containers (the tests write on the host).

> **Boundary reply (R4):** accepted as built. A scan suits Boundary better than a watcher, and `--exclude-dir` is what our answer to question 1 hoped for.
>
> **How Boundary will call it.** `changes --id ID --since CURSOR --exclude-dir node_modules [--exclude-dir NAME]... --json`, every few seconds while a coding chat in that folder is running, and on connect and every few minutes otherwise. `.git` is never excluded, since it syncs as a unit (question 1). Boundary passes a directory name only when git on this computer tracks nothing under any directory of that name, so a name that matches at any depth can't hide a tracked folder. The list stays the same between calls; when it changes, Boundary starts again with a call without `--since`, so no file is reported deleted because of an exclude. Boundary saves a cursor only after applying its changes, pulls a file only once it has a hash, and treats `"reset": true` as a full comparison rather than as new files.
>
> **Requests before the tag.**
>
> 1. **A timing with `.git` included.** Every measured case excluded `.git`, and Boundary won't. Please measure Boundary's checkout with only `node_modules`, `dist`, `build` and `target` excluded: from scratch, and when nothing moved. The figure that matters most is the nothing-moved call, since Boundary makes it every few seconds during a coding chat.
> 2. **The three unchecked items**, most of all writes made by the agent inside the containers. The scan has to catch a write through the bind with the same size in the same mtime second, as the host-side tests do.
>
> **Later, not needed now:** excludes given as paths from the root (`--exclude-path build`), so Boundary could skip a top-level build folder in a repository that tracks a nested folder with the same name. Today such a folder is listed and Boundary filters it out on its side.

## R5 · `CODING_ROOTS_APP_MANAGED=1` on a remote stack

**Why:** with the flag unset, `coding_start_task`'s `needs_access` hint tells the user to run `make coding-root-add`, which on a remote stack would make a same-path root of a folder that doesn't exist there.

**Ask:** confirm that setting `CODING_ROOTS_APP_MANAGED=1` through `env.sh` (CR 0037 R3) is enough on a remote stack, or name the command that sets it.

**Acceptance:** with the flag set through `env.sh`, a request to work outside the roots gets the app-managed hint.

**Boundary fallback:** Boundary writes the key with `env.sh` and checks the hint in `test:stack:ssh`.

**Priority:** Wanted.

> **Stack reply (delivered, unreleased):** confirmed: `env.sh set CODING_ROOTS_APP_MANAGED 1` is enough on a remote stack, since `env.sh` accepts any `CODING_*` key. Recreate `opencode-mcp` afterwards. The hint then names the folder and leaves out `make` and compose. `test-root-access-hint.py` covers the hint text.
