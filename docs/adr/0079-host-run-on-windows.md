# 0079. `host_run` on Windows: a low-integrity, write-restricted token

- Date: 2026-12-08
- Status: Accepted · amends 0077 §5–7 on Windows · not built
- Parent: [0077](0077-host-access-by-consequence.md)
- Related: [Windows and Linux plan](../windows-linux-plan.md), [host access study](../host-access-ux-study/spec.md)

## Context

ADR 0077 runs every `host_run` call under a Seatbelt profile built for that call. Seatbelt is macOS-only, and 0077 leaves Windows to its own sandbox with the same classes, cards and floor. Boundary already ships Windows builds to testers. Today `hostRunRefusal` refuses every call on any platform but macOS, so on Windows the tool is listed (when the flag and level are on) and always answers "runs only on macOS".

What a Windows install has:

- The host bridge runs in Boundary's main process on every platform, and the stack runs in Docker Desktop on the same machine, so `host_run` is reachable as soon as the platform check allows it.
- Git Bash is already required on Windows: stack setup and add-on scripts run through it (`localBash.ts`). The write predictor, the transcript labels and the read-helper split all read bash. Running `host_run` in Git Bash keeps them; Windows programs (`ipconfig`, `wevtutil`, `powershell -c ...`) are callable from it and run under the same token.

The sandbox has to enforce what the Seatbelt profile does today:

| Limit | Seatbelt |
| --- | --- |
| Write only to the scratch folder and the predicted paths | yes |
| Deny reads of the Standard list and the floor | yes |
| Deny network | yes |
| No signals to other processes | yes |
| No programs that act for the caller (`osascript`, `open`, `launchctl`) | by program path and Mach service |

### Options

**Low integrity level.** The process runs with a token at Low IL, the level Windows uses for browser sandboxes. Mandatory integrity control stops a Low process writing anything labelled Medium or higher, and objects with no label count as Medium. Hob does this for model-written Python: it copies `python.exe`, labels the copy low with `icacls /setintegritylevel low`, and labels the writable folders `(OI)(CI)low`. Reads and network stay open, and Hob says so.

- Writes: only to objects labelled Low. The scratch folder is Boundary's, so labelling it is fine. A predicted path in the user's folders has to be labelled Low for the call, which is a change to the file's security descriptor.
- Read deny: possible only by labelling the folder Medium with no-read-up. Boundary's own folders can carry that label. The Standard list (browser profiles, `.ssh`, credential folders) would mean labelling the user's own folders.
- Network: open.
- Other processes: user processes carry no-read-up and no-write-up, so a Low process can't open them to terminate or inject. User Interface Privilege Isolation stops it sending messages or input to the user's windows.
- Programs acting for the caller: no deny by path, but Low IL can't write `HKCU` outside `AppDataLow` (Run keys, settings), can't open Medium named pipes (Docker's), and can't activate most Medium COM servers (Task Scheduler, WMI).
- Cost: no administrator rights. Hob's exe-copy trick needs no native code, but copying Git's `bash.exe` breaks its MSYS root unless the copy goes into Git's own folder, which needs administrator rights for a Program Files install. Creating the token directly (`SetTokenInformation(TokenIntegrityLevel)`, then `CreateProcessAsUserW`) needs native calls.

**Write-restricted token.** `CreateRestrictedToken` with `WRITE_RESTRICTED` and a set of restricting SIDs. Reads are checked as usual; a write must also be granted to one of the restricting SIDs. Codex CLI's unelevated Windows sandbox does this, with a capability SID that it grants write on the workspace.

- Writes: precise. An ACE for a per-call SID on each predicted file, and `FILE_ADD_FILE` without `FILE_DELETE_CHILD` on a folder that gets a new file. A leftover ACE after a crash grants nothing, because no later token carries that SID.
- Read deny: none. Codex's own code refuses deny-read without its elevated backend.
- Network: open.
- Other processes and brokers: most need write access, so they are denied unless the object grants a restricting SID. Less studied than Low IL for COM servers, and windows at the same level can still be sent input unless a job object adds UI limits.
- Cost: no administrator rights; needs native calls.

**AppContainer or LPAC.** The token belongs to an app container. Network is denied unless a capability grants it, and other processes and brokers are out of reach. But the user's own files are unreadable unless their DACL grants the container, so "read anything the user could" would mean granting read on the whole home folder. That defeats 0077's read class.

**A separate sandbox user (Codex's elevated backend).** An administrator setup creates local accounts, a Windows Filtering Platform filter blocks their network, and deny-read ACEs name their SID. It enforces all five limits, but the sandbox account can't read the user's home folder without read grants on all of it, and it creates accounts on the user's machine.

**Windows Sandbox.** A disposable VM. It needs Windows Pro or Enterprise, administrator rights to turn on, takes seconds to start, runs one at a time, and sees only folders mapped into it. It can't answer questions about the host it runs on.

No option without administrator rights denies network, and only Low IL denies reads, at the cost of labelling the folders it protects.

## Decision

1. **On Windows, `host_run` runs `bash` from Git Bash under a token that is both Low IL and write-restricted, inside a job object.** A small native helper shipped with the Windows build makes the token and the job and starts the process. The job kills the whole tree when the call ends or times out and sets UI limits (no handles to windows outside the job, no clipboard, no desktop changes). Without Git Bash, `host_run` refuses with the same install message as stack setup.

2. **Writes need both layers.** The scratch folder is created by Boundary, labelled Low and granted to the call's SID. Each predicted path gets a Low label and an ACE for the call's SID for the duration of the call. A new file gets `FILE_ADD_FILE` on its folder, never `FILE_DELETE_CHILD`, so a Low process can't remove the folder's other files through it. Boundary records each change to a security descriptor in the change ledger before making it and puts the original back after the call; start-up restores any left by a crash. Unpredicted files created in a granted folder are found by listing the folder before and after, and Undo removes them. Writes the predictor didn't name fail with access denied, as `EPERM` does on macOS.

3. **The floor is enforced by label.** Boundary labels its own `userData` and the stack's data folder Medium with no-read-up, once, when host access is turned on. These are Boundary's folders, so the label is not a change to the user's files.

4. **The Standard list is not enforced on Windows in this version.** Enforcing it means labelling the user's browser profiles, `.ssh` and credential folders no-read-up, a lasting change to their files under 0077. Settings → Computer access says on Windows that the agent can read these folders, as Hob does. A later decision can add them behind one consequence card that names the folders and is undone by turning host access off.

5. **Network stays open on Windows in this version.** Settings says so. The macOS profile denies it today, but 0077 §7 lets an untainted chat's reads use the network, so Windows differs from the ADR only in tainted chats, which phase 5 introduces. Before phase 5 ships on Windows, a tainted chat needs either an AppContainer run (no network and only granted reads) or a one-time administrator setup of a filtering rule. That is decided with phase 5.

6. **Program denies on Windows are the predictor's.** Windows has no per-program deny without administrator rights. The token and job already block what 0077's deny list exists for (startup entries, scheduled tasks, other apps' windows, Docker's pipe), and the predictor treats `schtasks`, `reg add`, `sc`, `runas`, `start` and `explorer` as lasting changes.

7. **Volumes.** A path on a network drive or a FAT or exFAT volume is a lasting change: SMB servers don't see the client's integrity level, and FAT has no security descriptors, so neither layer holds there.

## Consequences

- Windows host access protects Boundary's own data, keeps every change reversible and keeps the agent away from other apps, but it reads what the user can read and can use the network. Settings states both.
- Boundary ships native code on Windows, built and signed in the Windows CI job. Its token and job setup can only be tested on Windows; the TypeScript side (paths, ACL plans, ledger entries, arguments to the helper) is unit-tested on every platform.
- Every change call edits security descriptors on the predicted paths and puts them back. A subtree (`rm -r`, `mkdir -p`) is labelled and granted recursively, which takes time on large trees, so it counts against the same caps as copies.
- The restore area on Windows has no clones (NTFS has none), so every kept original is a counted copy.
- These need a live check on Windows before the flag is offered there: Git Bash under the token, reads of the system event log and process list (they may need read helpers outside the sandbox, as `log` and `ps` do on macOS), `FILE_DELETE_CHILD` refusal, writes to a mapped SMB drive, and whether DPAPI and Credential Manager answer a Low IL caller.
