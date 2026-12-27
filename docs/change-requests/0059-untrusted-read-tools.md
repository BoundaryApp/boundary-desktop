# 0059 · Read tools on untrusted MCP entries that run without asking

**Serves:** [calendar connect spec](../calendar-ux-study/spec.md) and [ADR 0076](../adr/0076-any-shareable-add-on.md) (shared add-on instances).
**Status:** R1 released in v0.3.24 (stack overlay on the pinned Hermes) and wired in Boundary · R2 open

## Background

Checked in `nousresearch/hermes-agent:v1.0.0` (stack v0.3.23), read in a throwaway container and diffed against v0.23.6.

Boundary registers every calendar entry (`calendar-mac` on the host bridge, `calendar-<slug>` on caldav-mcp) with `trust: untrusted`, so Hermes asks the user before a tool changes a calendar. The stack does the same for shared add-on instances. Up to Hermes v0.23.6 only tools without an exact `readOnlyHint: true` were gated (`tools/mcp/handlers.py` `_trust_gate_check`), so reads ran without a prompt.

Hermes v1.0.0 gates every call on an entry that isn't `trust: full`: `tools/mcp/policy.py` line 247 sets `gated = trust != _TRUST_FULL`, and `_tool_is_read_only` (lines 63–66) returns False for any untrusted server. The prompt adds "Server-declared readOnlyHint=true is ignored on untrusted servers". Upstream's reason holds: an untrusted server could mark a write as a read. The result for Boundary:

- An agent that looks at a calendar raises an approval for each read tool until the user answers Always for that tool. Reading a week, then an event, then free time is three prompts.
- In a cron or unattended run (`approvals.cron_mode` and `unattended_mode` default `deny`) the consent declines, so a scheduled job can read a calendar only for the read tools the user has already answered Always for.
- `trust: full` would remove the prompt from the change tools too, so it isn't a way out.

The server isn't the party Boundary is asking Hermes to believe. For `calendar-mac` Boundary wrote the server, and for caldav-mcp and the add-on instances the stack chose the image. The client that writes the entry knows which tool names are reads.

## R1 · A list of read tools on an untrusted entry, set by whoever writes the entry

**Why:** a calendar agent reads far more often than it changes anything, and an approval for each read teaches the user to approve without looking, which weakens the approvals on changes that matter. A list in the entry comes from config the user's client wrote, not from the server's own annotations, so it keeps upstream's reason for ignoring `readOnlyHint`.

**Ask:** an optional per-entry key, for example `mcp_servers.<name>.read_tools: [tool, …]`, honoured only with `trust: untrusted`. A call to a listed tool runs without the trust prompt; every other tool on the entry asks as now. Names that don't match a discovered tool are ignored. `hermes config set` and `_validate_config_key` accept the key. If upstream won't take it, a stack overlay on `tools/mcp/policy.py` beside `patch-mcp-trust-details.py` would do.

**Acceptance:** with `trust: untrusted` and `read_tools: [caldav_get_events]` on an entry, a turn that calls `caldav_get_events` sends no `approval` server request and the call runs; a call to `caldav_create_event` on the same entry still asks. In a cron run the listed read runs and an unlisted tool is declined as now. An entry without the key behaves as in v1.0.0.

**Boundary fallback:** the approval card words each calendar read ("Read events", "Check when you're free") with Allow and Don't allow, and keeps Allow this session and Always allow in More, so the user can stop the asks for one read tool on one calendar account. Calendar settings say that agents ask before reads and changes, and that a scheduled job reads only where the user chose Always allow. Once the key lands, Boundary writes its eight read tool names (`MAC_READ_TOOLS` in `macCalendarTools.ts`; caldav-mcp's query tools) into each calendar entry, and the read card is left for entries without it.

**Priority:** Wanted.

> **Stack reply (released in v0.3.24 as the overlay `patch-mcp-read-tools.py`):** `mcp_servers.<name>.read_tools` on an entry with `trust: untrusted`. A call to a listed tool runs without the trust prompt in chats and cron runs; every other tool asks, and is declined in cron. A name the server didn't register is ignored, a value that isn't a list of strings counts as none, and where a managed config sets the entry's `trust` only the managed entry's list counts. Hermes reads the list on each gated call. Documented under "MCP approvals for untrusted servers" in the stack's `docs/extending.md`; checked by its `scripts/test-mcp-read-tools.py`.
>
> **Boundary:** checked in `nousresearch/hermes-agent:v1.0.0`: the overlay's anchor in `_trust_gate_check` (`tools/mcp/policy.py`) matches, and `_validate_config_key` accepts `mcp_servers.calendar-mac.read_tools` (`mcp_servers` is free-form, so Hermes without the overlay accepts the key and ignores it). On a stack whose checkout has the overlay, Boundary writes the eight read tools into every `calendar-mac` and `calendar-<slug>` entry, and adds the list to calendar entries a profile already has at the next settings apply, without restarting Hermes. Calendar settings then say agents read without asking and ask before each change. On an older stack nothing changes and the read card stays.

## R2 · The same list for the stack's own untrusted entries

**Why:** shared add-on instances are written by the stack (`addon_cli.py connect-endpoint`), not by Boundary, so only the stack can list their read tools.

**Ask:** where the stack writes an untrusted entry for an add-on whose manifest names its read tools, it writes them as `read_tools` too. caldav-mcp's eight query tools are the first case if the stack's own `caldav-<slug>` entries are untrusted.

**Acceptance:** after connecting a shared instance of an add-on whose manifest names read tools, its entry in `config.yaml` has `trust: untrusted` and those names in `read_tools`.

**Boundary fallback:** the generic approval card, with Allow this session and Always allow.

**Priority:** Later.
