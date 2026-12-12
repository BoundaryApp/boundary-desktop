# 0077. The agent can act anywhere on the host; Boundary sets friction by consequence

- Date: 2026-12-07
- Status: Accepted · amends 0027 §7
- Parent: [0027](0027-host-bridge.md)
- Related: [0006](0006-tool-approval-interrupt.md) (approval UI), [0024](0024-chats-belong-to-projects.md) (*No project* chats and DMs), [0028](0028-coding-folders.md), [0062](0062-the-stack-runs-on-a-stack-host.md) (remote stack hosts), [0075](0075-agent-souls-and-the-app-rules-skill.md) (the app rules skill), [host access study](../host-access-ux-study/spec.md)

## Context

0027 §7 gave Hermes a fixed list of host tools: notifications, open a URL, clipboard, and read or write files the user picked in a native dialog. It ruled out a shell. Folders reach the agent one at a time through projects (0013, 0028). The result is that a chat can only touch what the user handed it in advance.

People now expect a desktop agent to act on their computer the way they would: answer "why did my Mac restart?", find "the doc that mentions Jane Doe from last month", work out why `touch` fails on an SMB share. These requests have no common shape. They need any read the user could do in Terminal, and sometimes a change. A list of typed tools answers the requests it was designed for and fails on the rest. Asking before every step turns the agent into a form to fill in.

Some people will grant Full Disk Access and want no limits on what the agent sees. Others don't know what a command they approve will do. Boundary has to serve both without arguing with either.

Three facts shape the design:

1. **Limits enforced at the operating system hold for any command.** A process in a macOS Seatbelt profile (`sandbox-exec`) that denies file writes can't write, whatever the command is. Claude Code and Codex CLI run agent commands this way. Seatbelt is deprecated as a public interface but still ships and is what both tools rely on.
2. **The risk in a change is whether it can be undone, not what kind of change it is.** Editing a file in the home folder is harmless when the original is kept. Deleting a file on an SMB share is not, because network volumes have no Trash.
3. **The user's approval is for their own request.** Prompt injection (0027 Context §6) means a chat that has read a web page or an untrusted file may be acting on that text. The user said yes to their agent, not to the page.

## Decision

1. **The bridge gets a host shell.** A new MCP tool, `host_run(command, cwd?)`, runs a command on the host as the user. Every call runs under a Seatbelt profile that Boundary generates for that call. This replaces the "no shell" line in 0027 §7. The typed tools stay; new typed tools may be added for cleaner output or redaction, but they never define what the agent is allowed to do.

2. **Friction follows consequence.** Boundary sorts each call into one of three classes before running it:

   | Class | Examples | What Boundary does |
   | --- | --- | --- |
   | Read | `log show`, `mdfind`, `grep -r`, `smbutil statshares`, `cat` | Runs it with writes denied. No prompt. |
   | Reversible change | edit, create, move or remove files whose originals Boundary can keep | Saves the originals, runs it, records an undo entry. No prompt. |
   | Lasting change | delete with no Trash or too large to keep, erase or format, system settings, `launchctl`, sending data off the machine | One consequence card, then runs it. |

   The class is decided by what the sandbox will allow, not by a command allowlist. A read runs with a write-deny profile, so any command can be a read. A call that needs writes is a change.

3. **Reversible changes are made reversible by Boundary.**
   - Before the call, Boundary parses it (a shell parser such as tree-sitter-bash) and predicts the paths it writes: redirections, `cp`, `mv`, `rm`, `touch`, `sed -i`, `tee` and so on.
   - It saves each predicted path that exists: an APFS clone when the file is on an APFS volume, a copy into the restore area otherwise, up to a size cap.
   - The Seatbelt profile allows writes to exactly those paths, plus a per-call scratch folder. A write the parser didn't predict fails with `EPERM`, the agent sees the error, and it can retry with an explicit path. No unpredicted write ever runs without a saved original.
   - Each turn's changes become one **Undo** entry in the transcript and in Settings → Computer access, kept for 7 days.
   - Boundary's own `write_file` and file-editing tools go through the same restore area.
   - A call Boundary can't parse, or whose originals exceed the cap, is a lasting change.

4. **A lasting change gets one consequence card, not a question.**
   - The card states what will happen and what can't be undone, in Boundary's words, from its own reading of the call (0027 §7): "Deletes 4 files on `home` on the Synology. Network shares have no Trash, so they can't be recovered."
   - Its actions are **Do it** and **Not now**, plus **Don't ask again for this kind of change** where the kind is narrow enough to name (deletes on one volume, one settings domain).
   - The agent doesn't ask its own "are you sure?" first. The app rules skill (0075) tells it that Boundary shows the card, so it acts on the request and lets the card do the asking.
   - Declining isn't an error the agent argues with. The tool result says the user chose not to, and the agent moves on.

5. **The user picks a trust level.** Settings → Computer access:
   - **Off.** `host_run` isn't offered. The 0027 tools remain.
   - **Standard** (default once turned on). The sandbox denies reads of personal stores: Mail, Messages, Contacts, call history, Keychains, browser profiles, password-manager data, `~/.ssh`. macOS still asks before Boundary first reads Documents, Desktop, Downloads and network volumes.
   - **Full access.** The user grants Boundary Full Disk Access, and the sandbox denies only the floor (§6). Every `Don't ask again` choice is available.

   Changing level takes effect on the next call. The level shows in the composer while host access is on, and one click turns it off.

6. **A floor holds at every level.**
   - **Boundary's own secrets and state.** Reads and writes are always denied to Boundary's `userData` (bridge tokens, grants, approval state, the audit log) and to the stack's data folder. An agent that can read these can approve its own calls.
   - **No privilege change.** `sudo`, `su`, `osascript`, `security` and writes to login items, launch agents and shell start-up files always need a card, even after `Don't ask again`. These are how one injected instruction outlives the chat.
   - **Untrusted input raises friction for outbound actions only.** Once a chat has taken in content from outside the user's own files and words (a web page, web search, a file the agent fetched), any call that needs network access or sends data gets a card for the rest of that chat. Reads and reversible changes are unaffected.

7. **Network access.** Reads and reversible changes run with outbound network denied, except in an untainted chat, where a read that needs the network (`smbutil`, `ping`, `dig`, `curl -I`) runs without a card. A tainted chat gets a card for these, per §6. Mounted volumes are file reads, not network access, so reading an SMB share is a read.

8. **Every call is in the audit log** (`audit.jsonl`, 0027 §7) with its class, the sandbox profile's summary, the paths it changed and its undo entry. Settings → Computer access lists recent calls, undo entries and `Don't ask again` choices, each revocable.

9. **No unattended host access.** `api-server`, cron runs and Circle guests get no `host_run`, as with the browser (0027 §4).

## Consequences

- **The agent can do what the user asks without a tool being designed for it first.** The cost moves into the sandbox profile, the write predictor and the restore area, which Boundary now owns and must test like the request guard. Each gets unit tests for its denials before `host_run` ships.
- **Unpredicted writes fail rather than run.** Some commands write where the parser can't see (an app's cache, a tool's lock file). The agent gets `EPERM` and works around it or the call becomes a lasting change. The predictor's coverage decides how often that happens; the scratch folder and `TMPDIR` pointing into it absorb most of it.
- **Seatbelt is macOS-only and deprecated.** Linux uses Landlock with a seccomp filter, which can't hide names inside a hidden folder or limit a delete or rename to one file ([host access study, Linux](../host-access-ux-study/spec.md#linux)). Windows needs its own sandbox. The classes, cards and floor stay the same across platforms. If Apple removes `sandbox-exec`, the Endpoint Security framework is the fallback, at the cost of a system extension.
- **Taint tracking needs per-chat knowledge of which Hermes tools ran.** The bridge sees its own calls but not Hermes's web search or in-container browser. How Boundary learns this (gateway tool events, or a Hermes hook) is checked against Hermes's source before §6 is built, under the stack contract rules, and added to `docs/stack-contract.md`.
- **Exfiltration is limited, not prevented.** A tainted chat gets cards for outbound calls, but Hermes itself can still send what it has read through its own tools. Restricting Hermes's egress (0027 Consequences) becomes more pressing with host reads on, and stays its own ADR.
- **On a remote stack host (0062), host access means the Mac Boundary is open on.** `host_run` reaches it only through the stack callback path, which isn't live-checked yet. Until it is, host access is local-stack only.
- **The restore area uses disk.** Clones are nearly free on APFS; copies from other volumes count against the cap. Undo entries expire after 7 days or when the user clears them.
- **Computer use (screen control) is not part of this.** It would be a separate decision with its own consequences for what the agent can see.
