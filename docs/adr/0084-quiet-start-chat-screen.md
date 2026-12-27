# 0084. Quiet start: the chat screen says where you are and who is here

- Date: 2026-12-11
- Status: Accepted
- Parent: [0024](0024-chats-belong-to-projects.md)
- Amends: [0014](0014-tabbed-inspector.md) §1 (a tab per conversation); [0023](0023-chat-types-and-hermes-home.md) §2 (the built-in agent's section first in the rail), §3 (one thread per agent), §6 (the Mentions rail row); [0024](0024-chats-belong-to-projects.md) §3 (the rail's project picker), §4 (the project page), §7 (agent threads are global), §8 (All chats' project column); [0069](0069-inspector-closed-by-default.md) §2 (the tab resets per conversation), §3 (actions open the inspector on their tab), §4 (project warnings on the inspector toggle); [0078](0078-files-in-the-project-tab.md) §4 (no separate Folders list), §5–7 (search, preview and Files line links in the inspector)
- Related: [0013](0013-project-sources-inspector.md), [0052](0052-circles-destination-and-floating-agent.md), [0081](0081-boundary-zones.md)
- Visuals: [quiet start UX study](../quiet-start-ux-study/spec.md) and its [click-through](../quiet-start-ux-study/quiet-start.html)

## Context

On first launch the chat screen shows a project box, four navigation rows (Project page, All chats, Mentions, Tasks) and the built-in agent's, Channels and Direct messages sections, most of them reading "No … yet". Other chat apps start with a composer. Next to them Boundary looks like a workspace to learn before typing.

The inspector on the right holds up to five tabs (Room, Agent, What left, Project, Check), and which ones show depends on the open conversation (`inspectorTabsFor`). It picks a tab each time the conversation changes (0014 §1, 0069 §2). Project facts are split between the rail's picker and the inspector's Project tab.

Six rounds of click-throughs in the study tried tucked panels, tabbed rails, a library page and a split by question: the left panel says where the user is and the right panel says who is there. The last three rounds refined that split; this ADR records it.

Checked in Hermes v0.23.6 for decision 6: an agent is a Hermes profile (0007), its `memory` tool stores one set of memories per profile (`tools/memory_tool.py`), and `session_search` searches every session in the profile (`tools/session_search_tool.py`). Neither is filtered by project or working folder.

## Decision

1. **The first launch is one column.** Both side panels start hidden. The left panel peeks from a sidebar button, a hover at the left edge or ⌘\\, and pins; the pinned state is remembered. The right panel opens from the top-right button and starts closed (0069 §1). An existing install starts with the left panel pinned.
2. **The left panel is the scope.** Its header is **Home ▾** or a house button and **project ▾**, and opens a switcher listing Home and every project. This replaces the rail's **Go to project** picker (0024 §3). Home holds chats with no project and nothing else; projects are listed only in the switcher. A project's panel holds its Chats, Files (Recent and All files), Folders with access tags, and its model in the footer: today's Project tab, moved, with Folders as its own section again (amending 0078 §4). The project page goes (0024 §4). From the first project on, a scope chip in the chat's top bar names the scope and opens the same switcher. Circles stay on their own destination (0052) and are not scopes.
3. **The right panel is who is here.** Agents in the scope are listed at the top and the scope's channels are docked at the bottom, with side chats indented under the channel or agent thread they branched from. The built-in agent's rail section (0023 §2) and the Direct messages section go: the built-in agent's chats are the left panel's Chats, and agents are rows here.
4. **Details replace the list, one level deep.** A row's **›**, or a conversation's title menu, opens channel details (today's Room tab, without the project link) or agent details (today's Agent tab, plus the scopes the agent is in) in place of the list, with **‹ Who's here** to return. **Check** under a reply opens the writing check the same way, and a file chosen in Files or a reply's Files line opens its preview the same way (amending 0078 §6–7). Opening details shows a hidden panel, and going back hides it again (amending 0069 §3). The tab strip goes.
5. **The right panel stays on what the user opened.** Changing conversation no longer picks a tab or changes what the panel shows (amending 0014 §1 and 0069 §2).
6. **Agents are global and join projects one at a time; each has one thread per scope.** In a project, agents not added are behind **Add an agent…**, whose menu says what each would gain (its folders and the channels it is invited to); adding one is recorded as a crossing for the project. The built-in agent is in every project. An agent's thread is per scope: a Home thread and one per project it is in (amending 0023 §3 and 0024 §7). One thread with a scope tag per message was rejected because it carries a project's details into other scopes with no crossing recorded. Separate threads keep transcripts apart. The agent's memory and `session_search` stay shared across its scopes, and agent details say so; splitting them would need the agent stack.
7. **What left moves to the top bar.** Every open conversation's top bar has a boundary ring after the scope chip, reading **Nothing left** or **N left**, which opens the What left list (0081, boundary zones decision 10).
8. **Search opens ⌘K, which also holds Go to.** A search button in the left header and ⌘K open a palette that searches every scope and labels results by scope. Before typing it offers **All chats**, **Mentions** and **Tasks**, which leave the rail (amending 0023 §6). All chats replaces its project column with a scope filter and chip (amending 0024 §8). ⌘P focuses the left panel's file search (amending 0078 §5).
9. **Waiting is marked where it is, and nothing moves on its own.** A row holding a clarify question, a task needing the user or an unseen mention reply gets a dot and a line naming who asked; the hidden right panel's button counts them; another scope's waiting items put a dot on the switcher and the chip. Sections and the dock heading exist before they hold anything, and rows don't re-sort while the pointer is over a panel. Project warnings (Not visible, Writable, Stale) show in the project's left panel, and on the sidebar button while it is hidden (amending 0069 §4).

## Consequences

- The rail, the inspector's tab model and the project page are rearranged. `ChatRail`, `RightInspector`, `inspectorTabs.ts` and the Project tab's `ProjectSourcesRail` are replaced by the two panels; the Room, Agent, Crossings, writing check and file preview components move into details and popovers as they are.
- Agent membership in projects and the per-scope thread map are new Boundary records. `standingDmByAgent` becomes keyed by agent and scope; each agent's existing thread becomes its Home thread with its folder unchanged.
- An agent's Home thread can recall something said in a project through its memory or `session_search`. That is accepted: agent details say memory is shared, and no change request is filed.
- The rail's rows for All chats, Mentions and Tasks go, so those pages are one step further away (⌘K and **Go to**), and the Mentions count moves from a rail row into the palette and the waiting marks.
- Phases ship one at a time, as the spec's Progress table orders them; until phase 7 the right panel is still the tabbed inspector, losing the What left and Project tabs as phases 2 and 5 ship.
