# 0081. Boundary zones: who could read each route out of a chat

- Date: 2026-12-09
- Status: Accepted
- Parent: [0047](0047-confidential-provider-pools.md)
- Related: [0033](0033-inference-chains.md), [0034](0034-shared-models.md), [0062](0062-the-stack-runs-on-a-stack-host.md), [stack contract](../stack-contract.md)
- Visuals: [boundary zones UX study](../boundary-zones-ux-study/spec.md) and its [prototype](../boundary-zones-ux-study/prototype.html)

## Context

A chat sends data out on more than one route. The words go to a model, chosen through the chat's inference chain (0033), which may be a model on this Mac, a confidential pool (0047), a cloud slot or a model a Circle member shares (0034). Tools send searches, page requests, commands and records to other places. Today the chat chip names the model and the confidential level badges say what Boundary checks at a provider, but nothing tells the user, per route, who could read what they send.

The UX study settles how this looks: a ring per zone, a composer line, crossing lines after a turn and a list in the inspector. This ADR records the model behind it: what puts a route in a zone, and the rules the UI phases build on.

What Hermes does outside the turn, checked in `nousresearch/hermes-agent:v0.23.2` on 2026-12-09 (study open question 2):

- Every auxiliary task (titles, compression, memory review, vision and the rest) defaults to `provider: auto` (`hermes_cli/config_defaults.py`), and Boundary writes no `auxiliary` block and no `fallback_providers`.
- For text tasks, `auto` means the turn's own provider and model: `_resolve_auto_route` in `agent/auxiliary_client.py` tries the main route first, reading the live runtime that `turn_context._publish_runtime_main` sets for each turn. With a `custom` main provider and no fallback configured, `_discovery_chain_allowed` refuses Hermes's own list of other providers, so a side call that can't reach the main route fails rather than going elsewhere.
- Side calls reach Boundary's router with the chat's session header (the stack contract's "Requests outside a turn" row), so each one is a new request on the chat's chain and can be answered by a later entry, like any turn.
- Vision differs. `_vision_auto_route` uses the main route only when the main model reports image support; otherwise it tries OpenRouter, Nous Portal and DeepInfra (`_VISION_AUTO_PROVIDER_ORDER`), wherever Hermes holds credentials for one. Boundary keeps model keys out of Hermes (0026) and writes none of those, but a user can add one through Hermes directly.

## Decision

1. **Three zones, by who could read the data.**
   - **Inside:** only the user. A model on this Mac, a model on the user's own machine, a confidential provider at level A (0047 §6), and a tool whose destination is confirmed to stay in the stack or on this Mac.
   - **At the edge:** nobody, if the provider runs what it says. A confidential provider at level B.
   - **Outside:** the party that receives it. A confidential provider at level C, OpenRouter and every catalog slot (0074), a model a Circle member shares, web search, page reads, the browser, commands, and every tool not confirmed inside.

   A route that stays on this Mac is also marked `onThisMac`, which the UI shows as the ring's dot. Zones rank inside, then edge, then outside; "lower" below means further out.

2. **The zone model is pure shared code.** One function takes a model route and returns its zone, `onThisMac`, a destination name and a reason. A table maps tool names to a kind, a destination, a zone and a reason. Both live in `src/shared/` so main and the renderer agree, and neither reads settings or the network: callers pass what they already know.

3. **Model routes.**
   - **Local slot:** inside. The caller says where the model runs: this Mac (with the dot), the user's own machine (no dot), or another machine. Until the remote stack host question is settled (study open question 3), a model the caller can't place on this Mac or a machine the user says is theirs counts as another machine, which is outside: its operator could read it.
   - **OpenRouter and catalog slots:** outside, named by the slot's display name.
   - **Shared model (`peer`):** outside, named by the member who shares it. The member's "private" setting (0034 §3) is the user's acceptance that the member can read prompts, which is what outside means.
   - **Confidential pool:** the level of the provider that answers decides: A inside, B at the edge, C outside. Before the session has a provider (0047 §7), the pool shows the lowest level it may use: the lowest level among the user's added providers for that model that meets the floor, or the floor itself when none is known (study decision 5). The UI never claims more than the floor allows.

4. **Side calls follow the words.** Titles, compression and other text side tasks take the chat's own route, including its fallbacks, so they get no route of their own. Vision side calls take the chat's route when its model reads images. When it doesn't, Hermes may send the image to OpenRouter, Nous Portal or DeepInfra if it holds a key for one, so `vision_analyze` is in the tool table as outside with that reason. Pinning vision to the chat's route in Hermes's config is a follow-up, not part of this ADR.

5. **A fallback that changes zone is found from the chain.** Given the zone of each entry in the chat's chain and the one answering now, the model returns the first later entry in a lower zone. The composer popover names it (study decision 6). A fallback to the same or a higher zone isn't named.

6. **Unknown tools are outside, and the table moves a tool inward only on evidence.** A tool name not in the table, including any MCP tool an add-on or skill adds, is outside with the reason "Boundary doesn't know where this tool sends data". A tool enters the table as inside only after its destination is confirmed in its source, and the commit that adds it names that source. Adding a tool as outside needs no such check, since it claims nothing.

7. **Commands count as outside.** `terminal`, `process_manage` and `execute_code` run in the stack's worker container, and `host_run` on this Mac; any of them can run a command that reaches the internet, and Boundary can't tell from the arguments where a command sends data. They're outside with the destination "wherever a command sends it". This is the one place the honest answer is noisy: a coding chat shows commands as an outside route on its composer line. The alternative, counting them inside because they run in the stack, was rejected because it claims a command reaches nothing past the stack, which nothing checks.

8. **Tool kinds.** Each table entry has a kind, which phase 4 uses to word crossing lines: `stack` (stays in the stack), `mac` (stays on this Mac), `web-search`, `page-read`, `browser`, `commands`, `image`, `speech`, `vision`. A page read names the argument that holds its URL, and the model returns only that URL's host, never the rest of the arguments (study decision 8).

9. **MCP tool names are matched as Hermes registers them.** Hermes names an MCP tool `mcp__<server>__<tool>`, with characters outside `[A-Za-z0-9_]` replaced by `_` (`tools/mcp_tool_schema.py`). The table keys MCP tools by that full name, so `searxng_web_search` from the stack's `searxng` server is `mcp__searxng__searxng_web_search`.

## The first table

Inside, confirmed in Hermes v0.23.2 (no network calls in the tool's module; file tools run over the ssh backend in the stack's `hermes-worker`): `read_file`, `write_file`, `patch`, `search_files`, `clarify`, `todo_list`, `memory`, `session_search`, `skills_list`, `skill_view`, `skill_manage`, `cronjob_manage` (its one HTTP call is to the stack's own API server), and the `kanban_*` tools except `kanban_attach_url`. Inside on this Mac, confirmed in Boundary's host bridge (`toolCatalog.ts`): `mcp__boundary__` `read_file`, `write_file`, `pick_files`, `clipboard_read`, `clipboard_write`, `desktop_notification`, `get_app_status`, `get_recent_problems`.

Outside with a named destination: `mcp__searxng__searxng_web_search` and `mcp__searxng__searxng_search_suggestions` (search engines, through the search gate), `mcp__searxng__web_url_read`, `kanban_attach_url` and `mcp__boundary__open_url` (the page's site, host from `url`), Hermes's own `web_search` and `web_extract`, the `browser_*` tools, `image_generate`, `text_to_speech`, `vision_analyze`, and the commands in decision 7.

Every other tool, including `delegate_task`, `computer_use`, `manage_connections` and every add-on's MCP tools, is unknown until someone confirms it.

## Consequences

- A typical install shows several outside routes at first, because add-on tools aren't in the table yet. Each add-on moves inward with its own confirmation, and a local add-on and the same add-on connected to another server (0076) will need different entries.
- The table is a privacy claim. A tool wrongly marked inside is a privacy bug, like a wrong trust level in 0047's catalog.
- The pool's floor rule means a chat on a pool whose floor is B shows "at the edge" before its first reply, even when every added provider is level A. That understates; it never overstates.
- A model on a LAN machine shows outside until the user can say it's theirs.
- Hermes's vision fallback can send an image outside even when the chat's model is inside. The tool table says so, and the follow-up in decision 4 would close it.
- Code that changes: a new `src/shared/boundaryZones.ts` and its tests. The UI phases (composer line, crossing lines, inspector, help page) build on it.
