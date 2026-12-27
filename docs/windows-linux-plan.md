# Windows and Linux plan

| | |
| --- | --- |
| Status | Phased parity decided 13 Nov 2026 |
| Related | [Updates plan](updates-plan.md), [Bundled Podman fidelity](bundled-podman-fidelity.md) |
| Started | 13 Nov 2026 |

## Progress

| Phase | Status | Depends on |
| --- | --- | --- |
| 1 Linux builds against the distribution's Docker or Podman | In progress | — |
| 2 Windows builds against Docker Desktop | Built; Windows checks pending | — |
| 3 Linux preview releases | Not started | 1 |
| 4 Bundled engine on Windows over WSL2, then Windows releases | Not started | 2, bind-mount spike |
| 5 Updates on Windows and Linux | Not started | 3 |

## Goal

Boundary on Windows and Linux does what it does on macOS: one install, then the agent stack runs without the user setting up a container engine. The platforms get there by different routes.

On macOS Boundary ships Podman with a krunkit VM. On Windows the equivalent is a Podman machine on WSL2. Turning WSL2 on needs administrator rights and can need a restart and BIOS virtualization, so first run has a step the Mac doesn't. On Linux containers run without a VM, but Podman depends on conmon, crun, netavark, pasta and `/etc/subuid` entries that distributions already package. Linux uses the distribution's Docker or Podman, and Boundary helps install it rather than shipping its own.

The first Windows users are expected to be non-technical, on their own machines rather than managed corporate ones. They won't install Docker Desktop themselves, so Windows isn't released until the bundled engine works. Until then Windows builds come from CI for testers only, and need Docker Desktop. Home users are normally administrators, so WSL2's administrator requirement is acceptable; the restart it can need is a first-run step to design.

## Phase 1: Linux

- `scripts/setup-dependencies.js` joins `PATH` with `path.delimiter`.
- Deb and Rpm packages carry `src/assets/icon.png`.
- System Docker detection tries, after the active Docker context: Docker Desktop at `~/.docker/desktop/docker.sock`, `/var/run/docker.sock`, rootless Docker at `$XDG_RUNTIME_DIR/docker.sock`, then Podman's API socket at `$XDG_RUNTIME_DIR/podman/podman.sock` and `/run/podman/podman.sock`. A Podman socket still needs a `docker` CLI with Compose on `PATH`. Rootless engines are untested with the stack's bind mounts, which run rootful on macOS.
- `BOUNDARY_SMOKE_EXIT=1` makes a packaged build exit 0 once the main window has loaded, and 1 if it fails to load or takes longer than the timeout. CI launches each package this way under `xvfb-run`.
- Test Build runs on `ubuntu-latest` as well as macOS.

Local check: `scripts/linux-build-check/run.sh` builds the deb and rpm in an Ubuntu 24.04 container on Docker Desktop and smoke-launches the package under Xvfb. It defaults to the host architecture; pass `amd64` to match the runner, or add `--check` to run `bun run check` in the container first.

## Phase 2: Windows

- Squirrel.Windows starts the app with `--squirrel-install`, `--squirrel-updated`, `--squirrel-uninstall` or `--squirrel-obsolete`. `src/main/squirrelGate.ts` is the first module `src/main/index.ts` imports: on those runs it waits on a promise that never settles, so no later module loads, nothing opens a store in userData, and the single-instance lock and migrations don't run. `electron-squirrel-startup` quits once Update.exe has added or removed the shortcuts, and the gate exits after 8 seconds if it never does, inside the 10 seconds Squirrel allows an uninstall run before killing it. Uninstall leaves `%LOCALAPPDATA%\boundary_desktop` behind on purpose: Squirrel deletes the install folder, then recreates it with a `.dead` file so a machine-wide install isn't reinstalled at the next sign-in, and Update.exe can't delete itself while it runs. The main bundle is built as one file (`codeSplitting: false` in `vite.main.config.ts`); with shared chunks, `index.js` imported them ahead of its own code and they ran before the gate.
- `src/assets/icon.ico` comes from `scripts/build-icons.sh` with the other icons. Packager swaps the icon's extension for the platform, so `packagerConfig.icon` stays `icon.icns` and Windows gets `icon.ico`. The Squirrel maker's `setupIcon` uses the `.ico` beside `BOUNDARY_APP_ICON` when one exists, else the default. The uninstall list in Windows Settings still shows Electron's icon: Squirrel's `iconUrl` needs an http URL.
- Docker detection on Windows tries the current Docker context, then Docker Desktop's `npipe:////./pipe/dockerDesktopLinuxEngine` and `npipe:////./pipe/docker_engine`. It looks for `docker.exe` on `Path` (whatever the key's case), then in `resources\bin` under `C:\Program Files\Docker\Docker` and `%LOCALAPPDATA%\Programs\DockerDesktop`, Docker Desktop's all-users and per-user install folders. It skips the login-shell probe. The runtime's environment has one `Path` key.
- The stack binds host folders at the same path inside its containers and reads them back as colon-separated lists (`HERMES_WRITE_SAFE_ROOT`, `CODING_EXTRA_ROOTS`, `CONTEXT_EXTRA_ROOTS`). A Windows path can be neither, so on Windows a host path maps to `/mnt/<drive>/...` (`src/main/services/assistant/stackPaths.ts`), the layout WSL2 uses, and the lists keep the stack's colon format. This applies only to a stack on the same machine: host folders are bound only when the stack host has the `hostFolders` capability ([ADR 0062](adr/0062-the-stack-runs-on-a-stack-host.md)), which an SSH host doesn't. Agent replies that name a file then use the `/mnt/c/...` path; links in chat don't map it back yet.
- Stack setup, add-on scripts and the profile sync are bash scripts. The local stack host runs them (`src/main/services/stackHost/localScript.ts`), and on Windows it uses Git Bash, found on `Path` or under `Program Files\Git` (`localBash.ts`). It skips `bash.exe` in System32, which is WSL's launcher and doesn't get Boundary's environment. Without Git Bash a script exits 127 with a line saying to install Git for Windows, and setup stops with the same message before its python3 check. An SSH stack host runs the scripts on that host, so a Windows Boundary using one needs neither Git Bash nor Docker Desktop. Phase 4 may run them inside the Podman machine's distribution instead.
- Test Build on `windows-latest` runs the type check, a named set of unit tests with no POSIX host paths, `make` for the Squirrel installer (uploaded as a build artifact for testers) and a smoke launch. The rest of the unit suite joins once its tests stop hard-coding POSIX host paths.

### Testing Windows builds

Windows builds are for testers. They need Docker Desktop running Linux containers, Git for Windows (for Git Bash) and Python 3.9 or newer that `python3` reaches from Git Bash. Install with the `Setup.exe` from a Test Build run's artifacts. Docker Desktop needs WSL2, which needs virtualization turned on: Task Manager's Performance tab shows it under CPU.

Local check: an x64 Windows PC or cloud machine, or a Windows 11 ARM VM in UTM or Parallels, which runs x64 builds under emulation. A cloud machine may not offer nested virtualization, and then can't run Docker Desktop.

## Phase 3: Linux preview releases

Build and Release's matrix gains `ubuntu-latest`, and the release notes call the Linux packages a preview. Updates stay off: `buildFeedBase()` already returns no feed off macOS.

## Phase 4: bundled engine on Windows

Windows joins Build and Release when this phase works end to end. Windows builds need a code-signing certificate by then, or SmartScreen warns on install.

Before committing to WSL2, a spike measures bind-mount speed and permissions for host folders under `/mnt/c`, which shared folders, coding mounts and project sources all use. Memory sizing (ADR 0055) needs a WSL2 equivalent through `.wslconfig`.

## Other macOS-only features

- Calendars use a Swift EventKit helper. They stay macOS-only until another source is chosen. On Windows and Linux, Settings offers only CalDAV providers, and main never starts the helper or lists its tools to agents.
- `safeStorage` uses DPAPI on Windows. On Linux it uses libsecret or KWallet and falls back to an unencrypted mode when neither is running; Boundary should check `safeStorage.getSelectedStorageBackend()` and warn.
- Updates need MSIX on Windows and AppImage or the distribution's package manager on Linux ([updates plan](updates-plan.md)).
