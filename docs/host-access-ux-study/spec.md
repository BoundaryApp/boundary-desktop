# Host access: the agent works on the computer, Boundary keeps it reversible

**Status:** building (phases 1 to 4 built, in-app checks pending)

Decision: [ADR 0077](../adr/0077-host-access-by-consequence.md). Builds on the host bridge ([0027](../adr/0027-host-bridge.md)) and its approval card ([0006](../adr/0006-tool-approval-interrupt.md)).

A person asks their agent to do something on their computer, in any chat, with or without a project. The agent does it. Most of the time the person sees the work and the result, and nothing else. When a step can't be undone, they see one card that says what will be lost, and they decide.

## Goals

- Any request a person could carry out in Terminal or Finder can be carried out by the agent, without a feature built for it first.
- Reads and reversible changes never interrupt.
- Every change the agent makes in a turn can be undone from that turn, for 7 days.
- A card appears only for a change that can't be undone, and it names the loss in plain terms.
- People who want no limits on reading can grant Full Disk Access and get it.

## Non-goals

- Screen control (computer use).
- Running as root. Anything that needs `sudo` goes through a card and the macOS password prompt, which the person answers.
- Undo for effects outside the file system: sent messages, remote API calls, changes on another machine.
- A Windows sandbox in the first release. The UI and classes are platform-neutral.

## Anti-goals

These would make it a failure even if it works:

- The agent asks "are you sure?" in chat before acting on a plain request.
- A card shows text the agent wrote instead of Boundary's reading of the call.
- A person loses data without having seen a card that said it would be lost.
- The agent reads or changes Boundary's tokens, grants or audit log.
- A web page the agent read can make the agent send data off the machine without a card.

## The three moments a person sees

### 1. Work in the transcript

Host calls show as tool rows, the way other tool calls do, with a short label Boundary writes from the parsed command: "Read system log, last 10 minutes", "Searched files modified since Nov 7 for *Jane Doe*", "Edited `~/.zshrc` (kept original)". A row expands to the exact command and its output. Reads have no badge. Changes have a small **Kept original** mark.

### 2. Undo at the end of a turn

A turn that changed files ends with one line under the reply: **Changed 3 files · Undo**. Clicking Undo restores every original from that turn, removes files the turn created, and adds a marker to the transcript: *Undid 3 changes*. The marker is shown but never sent to Hermes; the next turn tells the agent the files were restored, so it doesn't build on stale state.

If a file changed again after the turn (by the person or a later turn), Undo lists it and asks whether to restore that file anyway. That is the only time Undo asks.

### 3. The consequence card

A lasting change pauses the turn in the composer's interrupt slot, like the current host bridge approval.

```
Delete 4 files on "home" (Synology)
Network shares have no Trash. These files can't be recovered after this.

  report-final.docx            2.1 MB
  report-final (1).docx        2.1 MB
  ~$report-final.docx          162 B
  .DS_Store                    6 KB

[ Do it ]  [ Not now ]          ☐ Don't ask again for deletes on "home"
```

Rules for the card:

- The title is the action in Boundary's words. The second line is the loss: what can't be undone and why.
- The details are Boundary's parse: files and sizes, the setting and its new value, the host data goes to and roughly how much.
- **Do it** is the default button. The card doesn't scold, warn in red, or repeat itself; the second line carries the consequence.
- **Not now** returns "The person chose not to do this" to the agent. The agent says what it would have done and moves on.
- **Don't ask again** appears only when the kind is narrow enough to name, and never for the floor (`sudo`, launch agents, shell start-up files, sending data from a chat that read untrusted content).
- In a chat that has read untrusted content, an outbound card adds one line: "This chat has read web content. Check that you asked for this." This is the only place the card mentions prompt injection.

## Settings → Computer access

One page, reached from Settings and from the composer's access chip.

- **Access level:** Off / Standard / Full access, as segments. Full access explains that macOS will ask to grant Boundary Full Disk Access and opens the System Settings pane. Boundary reads whether the grant is in place and shows it.
- **What the agent can't see:** at Standard, the personal stores listed in ADR 0077 §5. At Full access, only Boundary's own data. This list is shown, not editable, except for a person-added list of extra folders to hide.
- **Don't ask again:** each saved choice with its scope and the date, with Remove.
- **Recent changes:** turns with undo entries, newest first, each with Undo and a link to the chat.
- **Activity:** the audit log, filterable by class and chat.

The composer shows a chip while host access is on: **This Mac · Standard**. Clicking it opens a menu with the level and **Turn off for this chat**. Until Hermes can turn one MCP tool off for one chat ([CR 0054](../change-requests/0054-per-chat-mcp-tools.md)), the menu has the level and a link to this page, and Off covers every chat.

## Phases

| Phase | What | Depends on |
| --- | --- | --- |
| 1 | `host_run` for reads only: Seatbelt write-deny profile, Standard deny list, floor, transcript labels, audit entries, Settings level Off/Standard | — |
| 2 | Reversible changes: write predictor, restore area, per-call write allowlist, Undo line and marker, Recent changes | 1 |
| 3 | Consequence cards and Don't ask again | 2 |
| 4 | Full access level and the Full Disk Access check | 1 |
| 5 | Taint tracking and outbound cards | 3; a confirmed source of Hermes tool events |
| 6 | Remote stack hosts through the callback path | 0062 callbacks live-checked |

Phase 1 alone answers most "what's going on with my computer" requests.

## Acceptance criteria

- [x] A read-only command of any kind runs with no prompt and can't write anywhere, checked by a test that tries writes from inside the profile.
- [ ] Reads of the Standard deny list and of the floor fail at both levels as ADR 0077 says, checked by tests per path.
- [x] A reversible change keeps every original it touches, and Undo restores them byte for byte.
- [x] A write the predictor missed fails with `EPERM` and changes nothing.
- [x] A delete on a volume without Trash, or over the copy cap, raises a card naming the files.
- [ ] `sudo`, `osascript`, launch-agent and shell start-up writes raise a card even with every Don't ask again saved.
- [ ] No card or label shows agent-written text.
- [ ] `api-server`, cron runs and Circle guests have no `host_run`.

## Open questions

- ~~Size cap for copies into the restore area, and whether it is a setting.~~ Clones on the same
  APFS volume don't count. Copies are capped at 1 GB per call and 10 GB in the restore area, and
  Recent changes shows the copied total. Not a setting; reconsider after phase 3, when a call over
  the cap gets a card. Files on network volumes are never copied, so changing one is a lasting
  change.
- ~~Whether the write predictor runs in the bridge process or a separate helper, given parser size.~~
  In Boundary's main process, with Boundary's own word splitter (shared with the transcript labels)
  and no grammar library. It reads a small set of programs (`cp`, `mv`, `rm`, `rmdir`, `touch`,
  `mkdir`, `chmod`, `ln`, `sed -i ''`, `tee`, `>` and `>>`); other commands run read-only.
- Where Hermes tool events come from for taint tracking, to be checked in Hermes's source.
- Whether a per-project override of the level is wanted, or the level is app-wide only.

## Linux

`host_run` and Undo run on Linux under Landlock and a seccomp filter in place of the Seatbelt
profile. The classes, deny lists and refusals are the same, with these differences, all from what
Landlock can express:

- The names, sizes and times of files inside a hidden folder can be listed; their contents can't
  be read.
- Deleting a single file, renaming, `sed -i`, links, and making a folder in the same call as
  removing one nearby are refused as changes that can't be undone, because Landlock can only allow
  them on a whole folder. Writing the result back through the file
  (`sed … > "$TMPDIR/f" && cat "$TMPDIR/f" > f`) works.
- A change that makes a folder can also make other empty folders under the same parent, one that
  removes a folder can also remove other empty folders under its parent, and any change can alter
  the permissions and times of the person's files. None of that is in Undo.
- On kernels before 6.12 a command can't send signals, except to its own process group.
- Kept originals are always copies, counted against the caps.

It needs Linux 5.13 or newer with Landlock turned on, seccomp, and python3 (which the agent stack
also needs). Without them `host_run` refuses and Settings → Computer access says why; a command
never runs without the sandbox.

## Progress

| Phase | Status | Dependencies |
| --- | --- | --- |
| 1 | built behind the `BOUNDARY_HOST_RUN` feature flag: `host_run`, Settings level Off/Standard, transcript labels, composer chip with the level (per-chat off waits on CR 0054); in-app check pending | — |
| 2 | built behind the `BOUNDARY_HOST_RUN` feature flag: write predictor, restore area (APFS clones, 1 GB / 10 GB copy caps), per-call write allowlist, Undo line and marker, Recent changes in Settings; lasting changes are refused until phase 3; in-app test run passed except the command rows' labels and Kept original mark (re-run pending); quitting mid-copy and reopening, Recent changes → Open chat, and the conflict prompt's Restore anyway / Keep it still need a check by hand | 1 |
| Linux | phases 1 and 2 built on Linux under Landlock and seccomp (see Linux above); live sandbox tests not yet run on Linux | 2 |
| 3 | built behind the `BOUNDARY_HOST_RUN` feature flag: consequence cards for network shares, changes too large to keep, a full restore area and start-up items; Don't ask again per volume, listed in Settings; `launchctl`, `diskutil`, `tmutil`, `defaults` and `tccutil` verbs run after the card on macOS; `sudo` (allow-listed programs) runs as root after the card and the macOS password dialog, which asks every time; the rest hand the command back; in-app test run passed for `defaults`, `diskutil unmount`, `sudo` and a cancelled password; `launchctl`, `tmutil` and `tccutil` still need a check | 2 |
| 4 | built behind the `BOUNDARY_HOST_RUN` feature flag: Full access level, in effect on macOS while Boundary has Full Disk Access (calls run as Standard until then, and Settings links to the System Settings pane); in effect at once on Linux; the floor stays hidden at every level; in-app check pending | 1 |
| 5 | not started | 3 |
| 6 | not started | 0062 callbacks |
