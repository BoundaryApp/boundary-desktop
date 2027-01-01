# 0028. Coding folders: the coding agent works in folders the user grants

- Date: 2026-10-07
- Status: Proposed, amended 2026-10-07 (deleting folders after review; coding parent folders behind per-task sandboxing; grants no longer restart Hermes; grants share the host bridge's model; restart-free route is a spike between Landlock and native OpenCode), amended 2026-10-08 (stack R1/R2: app-managed flags and project aliases), amended 2026-12-30 (one coding container per folder: §4, §7 and §14)
- Change requests: [0003](../change-requests/0003-coding-folders.md), [0071](../change-requests/0071-coding-server-per-folder.md)
- Parent: [0013](0013-project-sources-inspector.md)
- Related: [0027](0027-host-bridge.md) (grants, approvals, audit), [0005](0005-folder-first-create-flow.md), [0006](0006-tool-approval-interrupt.md), [0024](0024-chats-belong-to-projects.md), [credential-handling-plan.md](../credential-handling-plan.md)
- Mock: [`docs/chat-ux-study/12-coding-folders.html`](../chat-ux-study/12-coding-folders.html)
- Build plan: [`docs/coding-folders-plan.md`](../coding-folders-plan.md)

## Context

Hermes hands coding work to OpenCode through `opencode-mcp`. In Boundary's stack, OpenCode can only see one host folder, `<stack home>/workspace`, mounted at its own path (`resources/assistant/docker-compose.boundary.yml`). Nothing in the app adds another.

- **Host-folder projects aren't reachable.** The projects overlay binds a host-folder project into `hermes`, `hermes-worker` and `hermes-webui` at `/opt/projects/<slug>`, but not into `opencode`. When Hermes delegates work in the project, the coding agent can't find the files.
- **The stack already has the mechanism.** `opencode-mcp` allows a task directory only if it equals or sits under `OPENCODE_WORKSPACE_HOST` or an entry in `CODING_EXTRA_ROOTS` (colon-separated, read once at process start). Outside those it returns `{needs_access: true, path, hint}`, and the `delegate-coding` skill tells the user to run `make coding-root-add` and recreate containers. Packaged users can't act on that.
- **Coding roots are host-absolute everywhere.** `coding-root.sh` binds each root read-write at its own path on the terminal service (`hermes-worker` with the ssh backend) and `opencode`. `HERMES_WRITE_SAFE_ROOT` on `hermes` appends `${CODING_EXTRA_ROOTS}`, which is why the variable carries a leading colon. Nothing translates `/opt/projects/<slug>` to a host path, and the skill says not to invent `/opt/...` aliases.
- **The grant is larger than Hermes's own edits.** OpenCode runs headless with every permission allowed. Hermes asks before risky tool calls (0006); the coding agent never does.
- **One coding agent serves every project.** Mounts and `CODING_EXTRA_ROOTS` are per container, not per project.
- **A restart loses work in flight.** `opencode-mcp` keeps tasks in memory only. Recreating it, or `opencode` mid-task, fails or orphans the running task. OpenCode's own sessions survive in the `opencode_data` volume, and `GET /session/status` reports which ones are busy.
- **Mounts are fixed when a container is created.** Every new grant costs a restart. Granting a parent folder once (such as `~/Code`) would make later folders under it free, but the coding agent could then reach every repo under the parent. Instructions, `opencode-mcp`'s allowlist and OpenCode's `external_directory` permission are all checked by the agent's own side. Prompt injection, the threat in the credential plan, gets past them. Inside a container only the kernel can enforce a narrower view.
- **The container engine shares only part of the disk.** Boundary's Podman machine, like Docker Desktop's default, shares the home folder. A path on an external volume mounts empty or fails.

## Decision

1. **Every project folder has one of two access levels.** *Read-only* is today's context root (0013). *Coding* means the coding agent can edit files and run commands there, and Hermes can edit it too from its next restart (§4). The UI says "the coding agent", never OpenCode. The Project tab's Sources list becomes **Folders**, and each row shows its level as a pill and a "who can do what" line.
2. **Grants are made per project and are reachable from every project.** The user grants coding access from a project (its Folders list, its own folder, or a chat in it). The consent step and Settings both state that chats in other projects can reach the folder too. We don't pretend to isolate projects the containers don't isolate.
3. **Boundary owns the grant list.** A coding grant is a record in Boundary's store: host path, the project that added it, where it came from (`add`, `project-folder`, `chat`, `new-folder`), and whether Boundary created the folder. `sources.yaml` keeps listing extra folders so `INDEX.md` covers them, but it doesn't carry access levels, because it is the stack's format. The project's own folder is granted by a flag on the project record.

   Coding grants use the host bridge's grant shape (0027 §7): capability `coding`, resource = the folder's host path, `createdAt`, and `expiresAt` (always null for coding). The coding-specific fields sit beside these. Until the bridge's store merges, coding grants live in their own store with that shape, so joining the two is a move, not a migration of meaning. The in-chat card (§9) shares the interrupt frame with the bridge's approval card rather than using that card, since it offers more than Allow and Deny: creating a missing folder, turning on coding for a project's own folder, and waiting for a running task. Coding grants, revokes and deletes are written to the bridge's audit log.
4. **Grants become identity mounts and `CODING_EXTRA_ROOTS`.** On every change Boundary:
   - writes the grant paths to `CODING_EXTRA_ROOTS` (colon-prefixed) in the stack `.env` and in the compose environment it passes, with `CODING_ROOTS_APP_MANAGED=1`, `CONTEXT_ROOTS_APP_MANAGED=1` and `CODING_PATH_ALIASES` (one `/opt/projects/<slug>=<host path>` pair per host-folder project; change request 0003 R1, R2);
   - adds a read-write bind `P:P` for each grant on `opencode` and on the terminal service, in the generated projects overlay;
   - recreates `opencode`, `opencode-mcp` and the terminal service (`hermes-worker`, since Boundary runs the ssh backend). It doesn't recreate `hermes` or `hermes-webui`, so chats keep streaming through a grant.

   `HERMES_WRITE_SAFE_ROOT` is fixed when `hermes` starts. Hermes's own edits in a newly granted folder therefore start at its next restart, while the coding agent can work there at once. That restart comes with app launch, a stack restart, a read-only source change, or *Restart Hermes now* on the folder's row. Change request R8 would remove the lag.

   *With a stack that supports a server per folder (§14)*, `opencode` gets no granted folder and a grant recreates neither it nor `opencode-mcp`. Boundary writes the folder into a servers file that `opencode-mcp` reads on each task. The terminal service keeps its mounts, so it is recreated when no chat turn is running. Until then the row says Hermes can't edit there yet.

   A granted project folder keeps its `/opt/projects/<slug>` bind and also gets the identity bind, so Hermes and the coding agent agree on its host path. A grant already covered by another grant adds no mount.
5. **Refuse folders that are too broad or Boundary's own.** Never grant `/`, the home folder, any ancestor of the home folder (such as `/Users`), system folders (`/System`, `/Library`, `/usr`, `/bin`, `/sbin`, `/etc`, `/var`, `/private`, `/dev`, `/cores`, `/Applications`), the user's `~/Library`, Boundary's user data and stack home, or any folder that contains one of these. On Windows, where case is ignored, the same goes for the root of any drive, `Windows`, `Program Files`, `Program Files (x86)`, `ProgramData` and the user's `AppData`. The stack's own check only blocks `/` and the exact home path, so Boundary enforces the rest before writing anything.
6. **Hide secrets at mount time.** For each granted folder, Boundary shadows top-level `.env` and `.env.*` files (not `.env.example`, `.env.sample` or `.env.template`) with an empty read-only file on `opencode` and the terminal service, as the stack's override example recommends. Boundary rescans on every remount. A `.env` created after the grant isn't hidden until the next remount, and the consent step says secrets in `.env` files are hidden, not all secrets.
   Boundary also hides any sovereign-agent-stack checkout it finds in a mounted folder: a folder holding `docker-compose.yml` and `data/hermes`, at most two levels below a project folder, context root or coding grant, skipping `node_modules`, `.git` and `worktrees` (the stack's `make doctor` rule, change request 0040). That checkout's `data/` holds Hermes's `state.db`, every profile's `.env` and `SOUL.md`, so each service that shows it (`hermes`, `hermes-worker`, `hermes-webui`, `opencode`) gets an empty read-only folder over it, at the path that service sees. The stack masks its own checkout through `ASSISTANT_STACK_DIR`; this covers the others.
7. **Say when a restart will stop work, and don't claim success early.**
   - Before recreating, Boundary checks for a busy OpenCode session (`GET /session/status`) and for a running chat turn whose last tool is a coding tool. If either is busy, it offers *Add when it finishes* (the default) or *Stop task and add*.
   - A grant shows Connecting until Boundary has run `test -d <path>` inside `opencode` and it passed. A failed check leaves the row *Not visible*, with the container engine's file-sharing limits as the stated cause.
   *With a container per folder (§14)*, a grant interrupts nothing, so it doesn't ask. Removing a folder asks only when a task runs in that folder, and stops only that one. The visibility check runs in the folder's own container.
8. **Boundary only ever creates new, empty folders.** *New folder…* takes a name and an existing parent, refuses a name that's already taken, and offers *Use existing folder* instead. *Start a git repo* is on by default and makes an empty first commit with the host's `git`. Without host `git`, the option is off and says why.
9. **Hermes asks, the user grants, then the chat resumes.** When a `coding_start_task` result carries `needs_access`, Boundary replaces the skill's `make` hint with a coding-access card in the thread (the 0006 interrupt family). If the path doesn't exist on the host, the card offers to create it (decision 8). After the grant succeeds, Boundary sends a short visible follow-up turn ("Coding access to `<path>` is ready.") so Hermes retries. Hermes never grants access itself.
10. **Removing access downgrades by default.** Removing a grant keeps the folder as read-only reference in its project unless the user picks *Remove from project*. Neither option touches files on disk.
11. **Boundary deletes a folder only after the user reviews and accepts it.**
    - **Where:** *Delete the folder from this Mac…* is the last option when removing a grant, in Settings and in a Folders row's menu. It is never the default.
    - **Scope:** it applies only to granted coding folders, and never to a project's own folder.
    - **Review step:** the user always sees one first. It shows:
      - the path, file count and size;
      - when the folder last changed;
      - whether Boundary created it;
      - its git state: commits on no remote and files with uncommitted changes.
    - **Confirming:** if the folder has unpushed commits or uncommitted changes, or Boundary didn't create it, the user types the folder name to enable the button. A folder Boundary created that is clean and fully pushed needs one click.
    - **Running tasks:** while a coding task runs in the folder, deleting is disabled until the task stops.
    - **How it deletes:**
      - Boundary removes the grant and recreates the containers so nothing holds the mount.
      - It then moves the folder to the Trash with `shell.trashItem`.
      - It never deletes permanently and never empties the Trash, so every deletion can be undone in Finder.
      - A failure at any step stops before the folder moves.
    - **Hermes can't trigger this.** Agents have no path to Boundary's delete action. Inside a granted folder the coding agent can still delete files with its own tools, which is part of what the consent step describes.
12. **Defaults never grant silently.**
    - A new project made from a git repo starts with coding on, and the switch states the consequence.
    - Other new projects start with coding off.
    - Existing projects stay off after upgrading.
    - Changing a project's folder turns coding off; the new folder needs its own grant.
13. **Local-stack mode isn't managed.** When Boundary drives a developer's own stack checkout, Folders shows each folder's real visibility and gives the `make coding-root-add DIR=…` command instead of granting. That stack's compose files and override belong to the developer.
14. **Restart-free grants: one coding container per folder** (chosen 2026-12-30). Each granted folder gets its own `opencode` container that mounts only that folder. Until the stack supports it (change request 0071), and on a stack on another computer, §4's mounts with a restart stay.

    A spike tried two ways to mount a parent folder once and hold each task inside its granted folder. The [build plan](../coding-folders-plan.md) has the results.
    - **Landlock in the container** is ruled out. It doesn't cover changes to a file's mode, owner or times, and on Docker Desktop it refuses every file open in a folder shared from the Mac.
    - **A private mount view per server, and OpenCode on the Mac under `sandbox-exec`,** both held the agent in. Neither was chosen. The first keeps the whole parent in the agent's container and needs a looser seccomp profile there. The second gives up the virtual machine.

    With a container per folder the mount stays the limit, and no folder is exposed that wasn't granted. Coding parent folders are dropped.
    - **Starting:** a container starts when a task needs it. `opencode-mcp` writes a lease file naming a granted folder, and Boundary's main process starts the container. Neither `opencode-mcp` nor the agent gets access to the container engine.
    - **Clean-up:** containers are disposable and are removed, never left stopped. A container goes after 15 minutes idle, when its folder is removed, when its config is out of date, when it stops answering for 5 minutes, and when the stack stops or Boundary quits. A command a finished task left running keeps it for up to 60 minutes. At most three run at once. A fourth folder takes the place of the longest-idle one, or waits when all three are working. OpenCode's sessions are kept outside the container, and for 30 days after a folder is removed.
    - **One folder per task:** a task sees only its own folder. Work across two folders is two tasks, unless one granted folder contains both.
    - **What it doesn't limit:** the containers share the stack's network, and `opencode-mcp` takes a task for any granted folder. A hostile agent in one granted folder could ask for a task in another, which is the reach §2 describes.

## Consequences

- **Deleting is recoverable by design.** The Trash is the undo, and the review step is the explicit prompt. A user who empties the Trash afterwards loses the folder, and unpushed commits with it, which is why the review leads with them.
- Delegated coding works in host-folder projects and in any folder the user grants. The `make coding-root-add` reply no longer reaches packaged users.
- **Every grant restarts the coding agent** until the stack supports a server per folder, about 10 seconds. Chats keep working. A coding task in flight is lost, which is why §7 checks first. Hermes's own edits in the new folder wait for its next restart, and the folder's row says so.
- **The grant list is visible in two places:** the project's Folders list (that project's grants) and Settings › Coding folders (every grant, machine-wide).
- **`.env` shadowing is a mitigation, not a boundary.** The coding agent can still read secrets in other files, and in `.env` files created after the last remount. A stack checkout's `data/` is hidden only when the checkout was there at the last remount, and only within the depth the scan covers.
- **The skill's wording follows the app.** From the stack tag after v0.3.1, `CODING_ROOTS_APP_MANAGED` makes the `needs_access` hint say "the app will ask", and `delegate-coding` names the folder and ends the turn. Until Boundary pins that tag, the skill's `make` hint still appears in Hermes's reply above the card.
- **Restart-free grants wait for the stack** (change request 0071). With them, an idle folder container uses about 75 MB, and the first task after a quiet spell waits for one to start. Tools a task installed inside a container go when it is removed.
- **External volumes need a user step.** The Podman machine must share the volume, or the repo must move under the home folder. Boundary explains this; it doesn't reconfigure the machine.
- Code that changes:
  - `hermesProjectsOverlay.ts` (coding binds and shadows), `AssistantStackService.ts` (compose env and the wider recreate set), `hermesContextRoots.ts` (coding roots from the grant store).
  - `hermesProjectSources.ts` and `projectSourcesModel.ts` (access levels, refusals), a new `codingGrants` store and service.
  - `ProjectSourcesRail.tsx` and `AddSourceSheet.tsx`, a new Settings › Coding agent screen, and the chat runtime's tool-result handling.
