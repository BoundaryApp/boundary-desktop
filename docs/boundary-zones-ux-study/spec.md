# Boundary zones: living spec

| | |
| --- | --- |
| Status | Accepted ([ADR 0081](../adr/0081-boundary-zones.md)) |
| Visuals | [prototype.html](prototype.html) (click-through) |
| Started | 9 Dec 2026 |
| Builds on | [ADR 0047](../adr/0047-confidential-provider-pools.md), [confidential inference UX study](../confidential-inference-ux-study/spec.md), [ADR 0033](../adr/0033-inference-chains.md) |

## Progress

| Phase | Status | Depends on |
| --- | --- | --- |
| 1 Prototype of every flow | Done | — |
| 2 Zone model: zones for model routes and a table of tool destinations, in shared code with unit tests | Done | 1 approved; an ADR |
| 3 Ring mark and the composer zone line | Done | 2 |
| 4 Crossing lines in the transcript | Done | 2 |
| 5 What left this chat, in the inspector | Done | 4 |
| 6 Private project floor for tools | Not started | 3; a stack change for per-chat tool lists (open question 1) |
| 7 Help page | Done | 3 |

## Goal

At any moment a user can tell, without reading settings, who could read what they're about to send, and afterwards what left the chat and where it went. The answer covers every route out of the chat, not only the model.

## Zones

A zone says who could read the data. It's set by where the data goes and what Boundary checks there, not by what a provider promises.

| Zone | Who could read it | Model routes | Tools |
| --- | --- | --- | --- |
| **Inside** | Only you | A model on this Mac; a confidential provider at level A | Tools that run in the stack and reach nothing past it, such as a local add-on |
| **At the edge** | Nobody, if the provider runs what it says | A confidential provider at level B | none yet |
| **Outside** | The company that receives it | A confidential provider at level C; any cloud model | Web search, page reads, the browser, a connected add-on on someone else's server, and any tool not in Boundary's table |

Level A counts as inside because ADR 0047 decision 6 defines it as checked hardware and code: the data leaves the Mac but nobody can read it on the way or where it lands. The ring keeps that visible with a center dot that only data staying on this Mac gets.

## Decisions

1. **One mark for the zones: a ring.** Inside is a closed ring, with a center dot when the data stays on this Mac. At the edge is a dashed ring. Outside is an open ring with an arrow leaving it. The shape carries the zone, so the mark reads without color and at 12 px. Color follows the shape: inside uses the success color, at the edge the brand color, outside the muted text color.
2. **Outside is never styled as an error.** Choosing a cloud model or turning on web search is a reasonable choice. No red, no warning fill, no alert icon. Level C's badge moves from the warning colors to neutral to match, so the level badges and the rings agree.
3. **The zone is worked out per route, not per chat.** A chat has one route for its words (the model) and one for each tool that can send data out. The composer and the transcript show each route on its own. Nothing shows a single "privacy score" for a chat.
4. **The composer zone line says where the next message will go.** It sits above the message field and holds two summaries: one ring and a short label for the words, and one ring and a count for the tools ("Words: inside, on this Mac · Tools: 3 outside, 12 inside"). The tools ring takes the lowest zone among them, and the count is by tool, not by group. With every route inside, the line shrinks to one ring and **Inside the boundary**. Selecting the line opens a popover with the words' destination and reason, then **Tools that send data out**, one compact row per group (ring, name, destination) that opens to its reason and tool names, then **Tools that stay inside** as one row that opens to their names. An earlier draft gave each outside tool its own place on the line; with add-ons and MCP servers that ran to two dozen entries, so the line now sums them up and the popover holds the detail.
5. **A pool shows the provider that will answer.** Once the session has resolved its pool (ADR 0047 decision 7), the words ring follows that provider's level. Before then, it shows the lowest level the pool may use, so the line never claims more than the floor allows.
6. **A fallback that changes zone is named before it happens.** If a later rung of the chat's stack is in a lower zone than the one answering now, the popover says so ("If Local is busy, this chat falls back to OpenRouter: outside"). When it happens, the transcript gets a crossing line.
7. **Crossing lines mark what left, after each turn that sent anything past the inside.** One line per turn, under the reply, in the transcript's quiet style: the ring, then the kinds of data with counts and the first destination ("Left the boundary: 2 web searches, 1 page read (example.com)"). The line never wraps. Unknown MCP tools are grouped by server, other unknown tools are grouped together, and the line names the two largest groups and counts the calls in the rest ("13 budget_my_finances calls, 4 tool calls and 1 more"). Its **Details** button opens every group with its count, destination, hosts and tool names, the same way the composer line does. Words that go where the composer line said get no line each turn, so a cloud chat isn't lined on every reply. A change of zone for the words does get one ("Local couldn't answer. This reply went to OpenRouter: outside"). A turn that stayed inside gets no line; silence is the inside state.
8. **Crossing lines use metadata only.** They name the tool, the destination's host and a count. They never quote the query, the page text or the reply. The host comes from the tool's arguments, which Boundary already receives in `tool.start`.
9. **A tool Boundary doesn't know counts as outside.** Boundary keeps a table from tool names to destinations. A tool missing from it, including any MCP tool an add-on or skill adds, shows as outside with the reason "Boundary doesn't know where this tool sends data". The table only ever moves a tool inward once its destination is confirmed in the tool's source.
10. **The inspector lists what left this chat.** A **What left this chat** section groups crossings by destination: the ring, the destination, the kinds of data, a count and the last time. A note says the list holds counts and hosts, never content. It's kept with the chat's metadata and goes when the chat is deleted. It has its own **What left** tab in every open conversation. Quiet start moves the list from that tab to the boundary ring in the top bar ([ADR 0084](../adr/0084-quiet-start-chat-screen.md) decision 7).
11. **A private project's floor covers tools as well as the model.** The project header shows the floor's ring. Today the floor stops a send whose model is below it (confidential inference study, decision 10). Tools follow it only once the stack can switch tools off for one chat (open question 1). Until then, the composer line for a private project lists any outside tool that's on with "can still run in this project", rather than implying the floor covers it.
12. **Circles get their own mark, not a zone.** Sharing with a circle answers "who did you choose to share with", not "where did it go". A circle chat keeps its existing marks. A tool served by a circle member's add-on shows as outside, with the member's name as the destination.
13. **The help page explains the three zones** with the ring for each, what puts a route in each zone, why level A counts as inside, why an unknown tool counts as outside, what the crossing lines and the inspector list record, and what the private project floor does and doesn't cover yet.

## Open questions

1. **Per-chat tool lists.** The composer **Tools** switch asks the model not to use tools; Hermes still offers them (stack contract, the Tools switch row). A floor that blocks outside tools needs the stack to accept a tool list per chat or per turn. That's a change request to the stack, with the composer wording in decision 11 as Boundary's fallback.
2. **Auxiliary model calls.** Hermes makes model calls outside the turn, such as titles and context compression (`agent/auxiliary_client.py`). Settled in ADR 0081 decision 4: text side tasks take the chat's own route; vision can go to OpenRouter, Nous Portal or DeepInfra when the chat's model can't read images and Hermes holds a key for one.
3. **A remote stack host.** A stack on another machine (ADR 0062) is inside only if the user owns the hardware. A rented server's operator could read its disk. The likely answer is a question when the host is added ("Is this your own machine?"), with a rented server counting as at the edge or outside. Not decided.
4. **Web search through the search gate.** The gate sends each query to one search engine. The engine sees the query; whether it sees anything that identifies the user hasn't been checked. Web search stays outside either way, and the reason text waits on this.
5. **Tools that run their own model.** A tool such as the coding agent may call a model of its own. Its zone is that model's zone, which Boundary has to read from the add-on's settings.

## Acceptance criteria

1. [ ] The ring renders in all three zones, with and without the dot, at 12, 16 and 24 px, in both themes, and reads in grayscale.
2. [ ] The composer zone line shows one summary for the words and one for the tools, and collapses to **Inside the boundary** when every route is inside.
3. [ ] The popover lists each route with its destination and reason, and names a fallback to a lower zone.
4. [ ] A turn that used an outside tool gets one crossing line naming kinds, counts and hosts; a turn that stayed inside gets none. A unit test checks the line never contains tool arguments other than the host.
5. [ ] A tool missing from Boundary's table shows as outside with the unknown-tool reason.
6. [ ] The inspector's **What left this chat** groups crossings by destination and empties when the chat is deleted.
7. [ ] A private project's composer line names outside tools that can still run, until open question 1 is settled.
8. [ ] Level C's badge uses neutral colors.
9. [x] The help page ships with the text in the prototype, updated for anything the build changes.
