# 0073. Folders on a remote stack: file tools for sources, a synced copy for coding

- Date: 2026-11-22
- Status: Proposed
- Parent: [0062](0062-the-stack-runs-on-a-stack-host.md)
- Related: [0013](0013-project-sources-inspector.md) (project sources), [0024](0024-chats-belong-to-projects.md) (projects), [0027](0027-host-bridge.md) (host bridge), [0028](0028-coding-folders.md) (coding folders), [0049](0049-shared-folders.md) (shared folders), [remote stack plan](../remote-stack-plan.md)

## Context

A local stack sees this computer's folders as bind mounts, usually identity binds (`/Users/x/p:/Users/x/p`): project sources and context roots read-only, coding folders read-write with top-level `.env` files shadowed (0028 §4, §6). A remote stack host can't bind a folder that is on another machine, so 0062 §4 starts remote hosts without `hostFolders`. With a remote location, projects from folders, project sources, coding folders, saving a reply, previews, the writing check's project files and revealing files all refuse. Most projects are made from a folder, so a remote stack today covers chats with no project and little else.

There are three ways to give a remote stack this computer's folders.

- **File tools.** Boundary serves the folders as MCP tools (list, read, search) from this computer, and Hermes calls them over a reverse port forward. The folder stays in one place and Boundary checks every request. Hermes's own file tools and the coding agent see nothing, because no folder exists on the host. 0049 rejected the same shape for shared folders because the coding agent needs a real filesystem. The tools fail while this computer sleeps.
- **A mount back to this computer.** Boundary serves the folders over SFTP (`ssh2` has a server side) through a reverse forward, and the host mounts them with `sshfs` and binds the mount into containers. Agents see a real folder and there is one copy. The host needs FUSE, which a Mac host running its engine in a VM doesn't have in a usable form. Every file operation crosses the network, so `git status`, `rg` and `npm install` on a real repository slow down by orders of magnitude. A sleeping laptop leaves agents blocked in file calls. Mounting on the host is setup the stack would own.
- **A synced copy.** Boundary keeps a copy of the folder on the host and syncs changes both ways over the SSH connection it already holds. Agents and the coding agent get a real local folder at local speed, and keep working while this computer sleeps, which is one of the reasons 0062 gives for a remote stack. The costs are disk on the host, conflicts when both sides edit, and git repositories, whose `.git` both sides write.

The features don't need the same thing. A project source is reference material the agent reads during a turn the user is watching, usually from this computer. A coding folder is where the coding agent runs commands, often in scheduled or long runs that should outlive a closed laptop lid.

## Decision

1. **Project sources reach a remote stack as file tools; coding folders as a synced copy.** No folder is mounted back to this computer. The two routes are separate capabilities on the stack host, replacing `hostFolders` for remote hosts: `folderTools` (sources, needs `hostCallbacks`) and `folderSync` (coding folders). The local host keeps its bind mounts and reports both.
2. **File tools live in the host bridge's MCP server.** The bridge already serves Hermes over Streamable HTTP with a bearer token from the profile's secrets (0027 §3), and the remote stack plan's phase 6 reaches it through a reverse forward. It gains read-only tools: list a folder, read a file (by line range, with a size cap per call), find files by glob, and search contents. A tool names a folder by the project source's id and a path relative to it, never by a host path. Paths with `..`, absolute paths and symbolic links that leave the folder are refused. The folders served are the same set the local host binds as context roots. Top-level `.env` files are hidden as 0028 §6 hides them, and 0028 §5's refused folders are never served.
3. **Hermes is told where sources are.** On a remote stack the project's instructions name each source as a file-tool folder instead of a path, so the agent calls the tools rather than looking for the folder on disk. Search runs on this computer, so a search over a large folder costs this computer's CPU, not the network.
4. **A coding folder opts into a copy on the host.** Granting coding access on a remote stack shows the folder's size and asks to keep a copy on the host by name. The grant record (0028 §3) gains the copy's state. Folders over 2 GB (set in the plan, revisited once there is data) are refused with the size, and the sheet suggests cloning the repository on the host instead.
5. **The copy is bound at the folder's local path.** The copy lives in a folder the stack creates on the host, outside the stack folder, and is bound into containers at the same container path the local host would use, so the agent works in `/Users/x/p` on either host. Paths agents report are this computer's paths, and saving a reply, previews, the writing check and revealing a file need no path translation. A remote stack takes no compose overlay from Boundary (remote stack plan, phase 4), so the stack provides the bind: [CR 0046](../change-requests/0046-synced-coding-folders.md) R1 asks for a coding root whose host folder the stack creates, bound at a container path Boundary names. The copy holds no top-level `.env` files (§8), so it needs no shadowing.
6. **Boundary drives the sync, both ways, over the stack host's connection.**
   - This computer's side uses a file watcher, sending a file once it has stopped changing for two seconds, as 0049 §8 does.
   - The host's side is read with a stack command that lists changes since a cursor (CR 0046 R4), with a full listing over SFTP on connect and every ten minutes as a fallback.
   - Each file's last synced hash is kept on this computer. A file changed on one side since the last sync is copied to the other. A file changed on both sides keeps this computer's version and gets the host's beside it as `<name> (conflict, <host>).<ext>`, as 0049 §7 names conflicts.
   - Writes on both sides go to a temporary file and are renamed into place.
7. **`.git` syncs as a unit, and a conflict there pauses the folder.** The coding agent commits, so `.git` has to travel with the working tree. A conflict copy inside `.git` would corrupt the repository, so when both sides changed `.git` since the last sync, the folder's sync stops and Folders asks which side to keep. Keeping one side copies its `.git` over the other's; nothing is merged.
8. **Some files are never copied.** Files git ignores, symbolic links, files over 100 MB, and top-level `.env` and `.env.*` files (with the exceptions of 0028 §6) stay where they were written. The coding agent installs dependencies on the host, so `node_modules` and build output differ between the two copies by design. Folders lists unsynced files with the reason.
9. **Sync runs while Boundary is connected.** With this computer asleep or Boundary closed, agents keep working on the copy, and their changes arrive when Boundary reconnects. Folders shows each copy's state: up to date, syncing, waiting for the connection, a conflict, or paused on `.git`.
10. **Ending the copy never deletes this computer's files.** Removing the grant, switching the stack location, or turning the copy off runs a last sync, then removes the copy from the host. If the last sync can't finish, the copy stays on the host and Folders says where it is.
11. **Logs carry metadata only.** File tool calls and sync log folder ids, counts, sizes, timings and errors, never paths or contents, as 0049 §14 does.

## Consequences

- Project sources need phase 6 (reverse forwards) before they work on a remote stack. Coding folders need CR 0046 R1–R2 from the stack, and R4 to sync faster than every ten minutes.
- Hermes's built-in file tools and the coding agent can't read project sources on a remote stack; only the bridge's tools can. Instructions that tell the agent to `cat` a source path stop working there. A source the coding agent must read has to be a coding folder.
- Sources are unavailable while this computer sleeps, so a scheduled job that reads a project's sources fails on a remote stack. A per-source copy using the coding folder sync is the later fix if that comes up.
- Each coding folder costs its size in disk on the host, plus whatever the agent installs there.
- Editing the same file on both sides between syncs produces conflict copies, and a user who commits locally while the agent commits on the host gets a paused folder. Folders has to explain this before it happens, in the opt-in sheet.
- Shared folders (0049) mirror into a folder on this computer, so on a remote stack they reach agents the same way as any project folder: file tools as a source, a synced copy with coding access.
- `docs/stack-contract.md` gains rows for CR 0046's root and change commands once the stack ships them.
- `test:sshd` gains sync cases against the stand-in host: both directions, a conflict copy, a `.git` conflict pausing the folder, and a dropped connection resuming.
