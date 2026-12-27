# 0054 · One chat's MCP tools: turning a tool off for a chat, and the chat behind a call

**Serves:** [ADR 0077](../adr/0077-host-access-by-consequence.md) and the [host access spec](../host-access-ux-study/spec.md) ("Settings → Computer access", phase 2).
**Status:** R1 and R2 accepted as upstream Hermes requests; not built in the stack

## Background

Checked against Hermes v0.23.2 (`nousresearch/hermes-agent:v0.23.2`, read-only, `docker run --rm --network none`).

Boundary's host bridge is one MCP server (`boundary`) that every Hermes session lists. It now offers `host_run`, which runs commands on the person's Mac. The spec gives the composer a chip with **Turn off for this chat**, and phase 2 gives each turn an Undo for the files its calls changed. Both need Hermes to treat one chat's use of an MCP tool apart from another's. Today it can't:

- `tools.configure` (`tui_gateway/methods_tools.py`, `_configure_session_tools`) accepts `server:tool` targets, but `_apply_mcp_change` (`hermes_cli/tools_config_mcp.py`) writes them to `mcp_servers.<server>.tools.exclude` and `save_config` stores the profile's `config.yaml`. With `session_id` it rebuilds that session's agent, but the change is for every chat on the profile. Toolset names go the same way, through `_apply_toolset_change(cfg, "cli", …)`.
- `tools/call` carries no chat. `_call_tool_racing_stdio_death` (`tools/mcp_tool_handlers.py`) sends `call_tool(tool_name, arguments=args)` with only a progress token in `_meta`, and the MCP connection, its headers and the identity header (`_apply_identity_header`) belong to the server connection, which all sessions of a profile share.

## R1 · Turn an MCP tool off for one session

**Why:** "Turn off for this chat" on the access chip. Also Boundary's composer **Tools** switch, which today sends `tools.configure` with `session_id` and so writes the profile's `platform_toolsets.cli`: switching tools off in one chat leaves them off for new chats on that profile until the same chat switches them back on.

**Ask:** a way to exclude toolsets and `server:tool` targets for one session without changing `config.yaml`. For example `tools.configure` with `scope: "session"`, held with the session (so a resumed or reopened session keeps it) and applied when its agent is built. `tools.list` and `tools.show` with that `session_id` reflect it.

**Acceptance:** with two sessions A and B on one profile, `tools.configure {session_id: A, scope: "session", action: "disable", names: ["boundary:host_run"]}` leaves `config.yaml` unchanged; `tools.show` for A has no `mcp__boundary__host_run` and for B still has it; A keeps the exclusion after the gateway restarts and A is resumed.

**Boundary fallback:** the chip offers the level only, which covers every chat (Off in Settings or the chip). The Tools switch keeps its current behaviour.

> **Stack reply (accepted as an upstream request, not built):** holding a per-session exclusion across restarts and applying it when the agent is built touches three or four Hermes files, more than the stack carries as an overlay. An upstream issue is drafted (not filed) asking for `tools.configure` with `scope: "session"`, with this acceptance check. The fallback stands.

**Priority:** Wanted.

## R2 · Name the session in each MCP tool call

**Why:** phase 2 keeps the originals of files a `host_run` call changes and offers Undo per turn. The bridge has to know which chat and turn a call belongs to. It also lets the bridge refuse a tool per chat on its own, and lets the audit log name the chat.

**Ask:** each `tools/call` carries the Hermes session id and the turn (or the id of the user message that started it) in `params._meta`, under a namespaced key such as `hermes/session_id` and `hermes/turn_id`, for every server or for servers whose config opts in (`mcp_servers.<name>.send_session_meta: true`).

**Acceptance:** a stand-in MCP server registered with the opt-in sees both keys on every `tools/call`; the session id matches the id `session.create` returned to the client and the `session_id` on that call's `tool.start` event; two chats calling the same tool at once report their own ids.

**Boundary fallback:** match each bridge call to the `tool.start` event Boundary sees for `mcp__boundary__host_run` (same arguments, within a short window). A call with no match, which happens when a session has tool progress off, goes to an unattributed entry in Recent changes, with no per-turn Undo line.

> **Stack reply (accepted as an upstream request, not built):** in Hermes v0.23.6 the call is in `tools/mcp/handlers.py` (`_call_tool_racing_stdio_death`), and the image's MCP SDK takes `meta=` on `call_tool`, so the session id is a small change. The turn id isn't reachable there: it lives on the agent, which the MCP tool handler doesn't receive, and the stack hasn't checked that it equals `message.start`'s `turn_id`. The upstream draft names `hermes/session_id`, `hermes/turn_id` and the `send_session_meta` opt-in. The fallback stands.

**Priority:** Wanted. Blocking for per-turn Undo without the fallback.
