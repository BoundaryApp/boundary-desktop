# 0080. Folder projects appear to the agent at their own path

- Date: 2026-12-09
- Status: Accepted · amends 0013 (where a folder project is mounted), 0028 §3 (`CODING_PATH_ALIASES`), 0067 (how a removed folder project leaves `projects.list`)
- Amended: 2026-12-22 (§10: Hermes's file tools write in folder projects)
- Parent: [0013](0013-project-sources-inspector.md)
- Related: [0024](0024-chats-belong-to-projects.md), [0028](0028-coding-folders.md), [0049](0049-shared-folders.md), [0067](0067-removing-a-project.md), [0075](0075-agent-souls-and-the-app-rules-skill.md), [stack contract](../stack-contract.md)

## Context

A folder project is a folder on the user's computer. Boundary binds it into `hermes`, `hermes-worker` and `hermes-webui` at `/opt/projects/<slug>`, with an empty placeholder at `projects/<slug>` in the user content folder so Hermes's project library lists it. Before each turn Boundary sets the chat's working directory to that path (0024 §2).

Two failures follow. Asked to work in "the project folder", the agent often can't find it and creates a new folder. When it names a path, it gives `/opt/projects/...`, which means nothing on the user's computer.

What the agent is told today, checked in Hermes's source in the running stack on 2026-12-09:

- Hermes's environment block names the working directory only for a local terminal backend (`agent/prompt_builder.py`, `_local_host_hints`). Boundary's stack uses the ssh backend (`terminal.backend: ssh`, `terminal.cwd: /opt/projects`). For remote backends `_remote_backend_hint` says the working directory isn't listed and tells the model to run `pwd`. The prompt never says which folder is this chat's project.
- The stack's prompt describes `/opt/projects` as per-project working directories. For a name that isn't an immediate child, it tells the agent not to invent `/opt/projects/<name>` and to call `coding_list_roots` and use the host path instead. A request about "the project folder" can send the agent searching coding roots for a name match.
- The container-to-host mapping reaches the prompt only as `CODING_PATH_ALIASES`: one `;`-separated list of every folder project, inside the coding paragraph. Boundary writes it to the stack `.env`, so the stack reads it at start, and a project added since then isn't in it.
- Boundary can't add per-chat text. `prompt.submit` and `session.create` have no instructions field. Hermes does load `AGENTS.md`, `.hermes.md` and `CLAUDE.md` from the session's working directory, but writing one there would change the user's files.
- Every file tool result carries the container path, so that is the path the agent repeats.

Coding roots and context roots don't have this problem. They are bound at their own host path (`stackPaths.ts`), so on macOS and Linux the agent's path is the user's path. A coding-granted folder project already gets that identity bind in `hermes-worker` and `opencode`, next to its `/opt/projects/<slug>` bind (0028 §3).

What Hermes needs for a project outside `/opt/projects`, from the same source:

- `projects.list` keeps database rows whose folders are outside the library root (`projects_library.py`, `merge_projects_with_library`). An `fs:` id resolves only for an immediate child of the root, so such a project needs a real row from `projects.create` (`folders`, `primary_path`) rather than one materialized by `projects.set_active`.
- `projects_db` normalizes a folder path with `os.path.abspath` and doesn't check it against a root.
- A row outside the root stays listed after its folder is gone. Removal can't rely on the library dropping it, as 0067 does.
- `projects.tree` checks that folders exist in the `hermes` container, so that container needs the bind too, read-only as today.

## Decision

1. **Folder projects are bound at their own path.** The projects overlay binds a folder project at `stackPathForHost(hostPath)` in `hermes` (read-only), `hermes-worker` and `hermes-webui` (read-write). The `/opt/projects/<slug>` bind and its placeholder go. `containerPath` becomes the new path: the host path on macOS and Linux, `/mnt/<drive>/...` on Windows. A path at or under one the containers use (`/opt`, `/bootstrap`, `/app`, `/data` and the Linux system tree, such as `/tmp` or `/var`) would cover the container's own files, so that project keeps its `/opt/projects/<slug>` bind and library behaviour; only a Linux host has such paths.
2. **The chat's working directory is that path.** `applyConversationFolder` doesn't change; it now sets the host path.
3. **Folder projects get a Hermes database row.** Adding a folder project calls `projects.create` with the path as its only folder and its primary path, and stores the returned id as `hermesProjectId`. Removing one calls `projects.delete` for that id.
4. **Empty projects stay in the library** at `/opt/projects/<slug>`. Their files live in Boundary's data folder, which the user doesn't browse, and the Project tab shows them (0078).
5. **One bind per path per service.** When a folder project is also a coding root or a context root, the service gets one bind at that path, read-write if any of them is. Data masks apply as today.
6. **`CODING_PATH_ALIASES` is written empty.** With identical paths, `opencode-mcp` needs no mapping, and the stack's prompt leaves out the aliases sentence when the value is empty.
7. **The app rules say what "the project folder" is.** The `boundary-app` skill (0075) gains a section: the chat's project folder is the working directory; run `pwd` to get its path; "the project folder" and "this project" mean that folder; never create a folder in its place. On Windows it adds that `/mnt/c/...` is `C:\...`. The skill's version goes up.
8. **Existing folder projects move once.** On the first start after the change, for each folder project Boundary writes the overlay with the new binds, then points the Hermes row at the new path: `projects.add_folder` with `is_primary` (which makes the folder primary, so `projects.set_primary` isn't needed) and `projects.remove_folder` for a project that has a database id, `projects.create` for one that has only an `fs:` id. It updates `containerPath` and keeps the old path as `legacyContainerPath`. The overlay change recreates the three services.
9. **Old paths still resolve.** Wherever Boundary maps a path the agent wrote earlier, it also tries `legacyContainerPath`: tool cards and file links in old transcripts (`hermesToolPaths`), HTML previews, coding access requests, and filing a chat by its last `cwd` (0024 §9, 0025).

10. **Hermes's file tools write in folder projects** (amended 2026-12-22). `write_file` and `patch` refuse a path that isn't on `HERMES_WRITE_SAFE_ROOT`, so a folder project at its own path was writable only through the shell unless it was also a coding root. Boundary lists each folder project's `containerPath` in `HERMES_EXTRA_WRITE_ROOTS` ([CR 0056](../change-requests/0056-project-folder-in-the-prompt.md) R3, stack v0.3.25), which the stack appends to that list and reads nowhere else, so the folder doesn't become a coding root.
    - This isn't new access. The overlay binds the folder read-write on `hermes-worker` (§1), where the agent's shell runs, so the shell could already write there. The file tools now agree with it.
    - Left out: projects under `/opt/projects`, which is a write root already; paths inside another listed path; and paths with a colon or line break, which would split the list.
    - Also left out: a viewer's copy of a shared folder, which is read-only (0049 §8), and a project inside one. A shared folder counts as a viewer's until Boundary has seen that this person can edit it. Boundary keeps the last role it saw, so the list is right before Circles start.
    - The list doesn't depend on coding access, because turning coding on or off doesn't recreate `hermes` (0028 §4).

## Consequences

- Paths in tool results, in the agent's replies and in `coding_start_task` calls are the user's paths, with nothing to translate.
- The prompt still doesn't name the working directory; §7 tells the agent how to find it. [CR 0056](../change-requests/0056-project-folder-in-the-prompt.md) asks the stack for the remote-backend hint to name the session's working directory, and for the `/opt/projects` paragraph to say that the chat's project folder is the working directory and may be outside `/opt/projects`. §7 is the fallback until the stack ships it.
- The write list is fixed when `hermes` is created, as the binds are. Adding, moving or removing a folder project recreates it. A changed role in a shared folder reaches the file tools the next time `hermes` is recreated; until then a new editor's agent can still write there through the shell. A project that holds a viewer's copy somewhere below it stays listed, and the copy's files are protected only by their read-only mode.
- The user's home folder path, including their account name, appears in the agent's context and in Hermes's session rows. It already does for coding and context roots.
- On Windows the agent says `/mnt/c/...`. The app converts it back for display with `hostPathForStack`, but the agent's own replies may keep the Linux form.
- An empty project's path is still `/opt/projects/<slug>`.
- After Change folder clears `legacyContainerPath`, a library placeholder that still holds files is listed as an empty project with the moved project's slug, as Remove leaves one (0067 §2.4). The files stay visible; the user removes that project to clear them.
- Moving a folder on disk still breaks its bind.
- `docs/stack-contract.md` gains rows for `projects.create`, `projects.add_folder`, `projects.remove_folder` and `projects.delete` on folders outside the library root, and its `projects.list` row notes that such rows outlive their folders.
- Live checks: `test:stack` (folderProjectPath.stack.test.ts) runs `pwd` and reads a file in a throwaway container on the worker's image with the overlay's binds, and checks both report the host path; then it creates, re-points and deletes a row outside the library on the live gateway and checks `projects.list` each time. `test:stack` never recreates the live containers, so an agent turn in the folder is an in-app check.
