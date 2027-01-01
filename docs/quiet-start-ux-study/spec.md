# Quiet start: living spec

|           |                                                                                                                                                                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status    | Accepted (scope on the left, who's here on the right, one agent thread per scope)                                                                                                                                                                                                                 |
| Visuals   | [quiet-start.html](quiet-start.html) (click-through of rounds 4 to 6); earlier rounds in [first-launch.html](first-launch.html), [inspector-tabs.html](inspector-tabs.html), [prototype.html](prototype.html), [option-d.html](option-d.html) and [project-scope.html](project-scope.html)          |
| Decisions | [ADR 0084](../adr/0084-quiet-start-chat-screen.md)                                                                                                                                                                                                                                                |
| Started   | 11 Dec 2026                                                                                                                                                                                                                                                                                       |
| Builds on | [ADR 0023](../adr/0023-chat-types-and-hermes-home.md), [ADR 0024](../adr/0024-chats-belong-to-projects.md), [ADR 0052](../adr/0052-circles-destination-and-floating-agent.md), [ADR 0069](../adr/0069-inspector-closed-by-default.md), [ADR 0078](../adr/0078-files-in-the-project-tab.md), [ADR 0081](../adr/0081-boundary-zones.md) |

## Progress

| Phase                                                                     | Status      | Depends on |
| ------------------------------------------------------------------------- | ----------- | ---------- |
| 0 Prototypes: six rounds                                                  | Done        | —          |
| 1 One column on first launch: the left panel tucks, peeks and pins        | Built; in-app check pending | —          |
| 2 Boundary ring in the top bar; the What left tab goes                    | Done                        | — |
| 3 Scope header, switcher and scope chip                                   | Built; in-app check pending | 1 |
| 4 Search and Go to; the All chats, Mentions and Tasks rows go             | Done                        | 3          |
| 5 The project's panel on the left; the Project tab goes                   | Done                        | 3 |
| 6 Who's here: agents and the channel dock on the right                    | Built; in-app check pending | 3          |
| 7 Details one level deep: channel, agent, check, file                     | Done                        | 5, 6       |
| 8 Agents added to projects                                                | Done                        | 6          |
| 9 One thread per agent per scope                                          | Built; in-app check pending | 8          |
| 10 Waiting marks across scopes                                            | Built; in-app check pending | 3, 6       |

## Goal

A new user opens Boundary to a composer and nothing else, as in other chat apps. The rest of the screen arrives when they ask for it or when there is something in it, and when it arrives it doesn't push what is already there. Once it is open, the left panel says where the user is and the right panel says who is there.

## Decisions

1. **The first launch is one column.** Both panels are hidden: the window is the icon rail and the chat, with the composer centred in an empty chat. The left panel opens from a sidebar button at the top left of the chat, a hover at the window's left edge, or ⌘\\. Opened by hover or button it peeks over the chat; its pin keeps it beside the chat, and the pinned state is remembered across launches. The right panel opens from the button at the top right of the chat and starts closed, as the inspector does (ADR 0069 §1).
2. **The left panel says where the user is.** Its header is the scope and the switcher for it. At Home it reads **Home ▾**. In a project it reads as a breadcrumb: a house button, which goes to Home, then **project ▾**. Home replaces today's **No project**: it holds chats with no project.
3. **Home lists chats and nothing else.** Projects are listed in the switcher, not in Home's list, so making the first project adds nothing to Home. With no projects, the switcher lists Home, a line on what a project is, and **New project…**.
4. **A project's panel has fixed sections from the moment it is made:** **Chats**; **Files** with **Recent** and **All files** (ADR 0078 §2–5, ⌘P focusing its search); **Folders**, each with its access tag (Can edit, Read only, Not visible) and a **+** to add one; and the project's model in the footer (ADR 0078 §8). This is today's inspector Project tab, moved. An empty section shows a line saying so rather than being left out. The project page goes: its composer, chats and channels are in the empty chat and the two panels.
5. **Switching scope changes both panels and nothing else.** The left panel shows the new scope's lists and the right panel who is in it. A hidden panel stays hidden. The chat area opens the last conversation open in that scope, or the empty composer for it.
6. **The scope chip.** From the first project on, the chat's top bar has a chip naming the scope, to the right of the title, so nothing moves when it arrives. It opens the same switcher as the left header. Before the first project there is no chip.
7. **The right panel says who is here.** Agents in the current scope are listed at the top. Channels in the scope are docked at the bottom, under a dock heading that is there from the start with "None yet". The dock grows upward to about half the panel and then scrolls on its own. Side chats are indented under what they branched from on a guide line: a channel's under the channel (ADR 0023 §4), an agent thread's under the agent, in that thread's scope only. Each channel, each agent with side chats and the dock heading collapse, show a count when collapsed, and remember their state.
8. **Agents are global and are added to projects one at a time.** At Home the right panel lists every agent, each with the projects it is also in. In a project it lists the agents added to it; the others are behind **Add an agent…**, which carries their count. The Add menu says what each agent would gain in this project: its folders, and the channels it is invited to. Adding one is a crossing: a note says what the agent can now reach, and the project keeps a record of it (see open question 2 for where it shows). The main agent is in every project and can't be removed from one. Agents are made at Home.
9. **One thread per agent per scope.** An agent has a separate thread at Home and in each project it is in. Opening an agent from the right panel opens its thread for the current scope. A single thread with each message tagged by scope was rejected: it would carry a project's details into other scopes with no crossing recorded. Open question 1 covers what this does not keep apart.
10. **Details replace the right panel's list, one level deep.** A row's main click opens the conversation. A **›** that shows on hover opens the row's details in place of the list, with **‹ Who's here** to return. Channel details are today's Room tab without its link to the project, since the scope is already in the header and the chip. Agent details are today's Agent tab plus the scopes the agent is in; **Message** opens its thread for the current scope and **Remove** takes it out of this project only. A conversation's title menu also opens its details. There is no second level and no tab strip.
11. **Check and file previews open as details.** **Check** under a reply, and checking a project file, open the writing check (today's Check tab) as details. A file chosen in the left panel's Files, or named in a reply's Files line, opens its preview (ADR 0078 §6) as details, with **Add to chat**, **Open** and **Show in Finder**; the file list stays where it was. If the right panel was hidden, either opens it, and **‹ Who's here** hides it again.
12. **The right panel stays on what the user opened.** Changing conversation doesn't change what the right panel shows. This replaces the inspector's per-conversation tab choice (ADR 0069 §2, ADR 0014 §1).
13. **What left this chat moves to a boundary ring in the top bar.** Every open conversation's top bar has the ring after the scope chip. It reads **Nothing left** until something crosses the boundary, then the count, such as **3 left**, with an amber fill, changing in place. Clicking it opens the same list as today's What left tab (boundary zones decision 10), and clicking again closes it. The empty composer has no ring, since there is no conversation yet.
14. **Waiting items are marked where they are.** A conversation or agent row gets a dot and a line saying who asked when it holds a clarify question waiting for an answer, a task the board counts as needing the user, or an unseen reply to the user's @-mention (today's Mentions count). With the right panel hidden, its button carries the count of waiting items in this scope. When something waits in another scope, the switcher and the scope chip get a dot, and the switcher names that scope and what waits. Nothing is added to the top of a list to say so.
15. **Nothing moves on its own.** Sections and the dock heading exist before they hold anything, so the first item fills room that was already there. While the pointer is over a panel, a row that gets a new message keeps its place; the list re-sorts when the pointer leaves. A new chat goes at the top of Chats, which is the one movement the user caused.
16. **New is one button.** A **+** in the left header opens **Chat** (⌘N), **Channel**, **Project** and **Agent**, each with a line on what it is. Chat and Channel are made in the current scope (open question 3).
17. **Search is a button that opens ⌘K.** A search button sits in the left header before **+**; ⌘K opens the same palette with the panels hidden. Before typing, it lists recent conversations and **Go to**: **All chats**, **Mentions** (with its count of new replies) and **Tasks**, each opening its page in the chat area as it does today. Typed, it searches every scope and labels each result with its scope; opening one switches to that scope. All chats gets a scope filter and a scope chip per row in place of its project column (ADR 0024 §8).
18. **Circles are not a scope.** Circles keep their own destination (ADR 0052). The switcher lists Home and projects only.
19. **Project warnings follow the Project tab.** The Not visible, Writable and Stale banners (ADR 0013, ADR 0069 §4) show in the project's left panel above Folders. While the left panel is hidden, the sidebar button carries the amber dot and names the problem in its tooltip.
20. **An agent's memory is shared across its scopes.** Separate threads keep transcripts apart, but an agent's memory and `session_search` cover every scope it is in, so it can recall at Home something it learned in a project. Agent details say so. Splitting memory by scope was considered and not taken; it would need the agent stack to scope memory and search per project.

## Open questions

1. **Is an agent's memory split by scope like its threads?** Settled by decision 20: no. Each agent is a Hermes profile (ADR 0007), and in Hermes v0.23.6 the `memory` tool keeps one store per profile (`tools/memory_tool.py`) and `session_search` searches every session in the profile (`tools/session_search_tool.py`), with no filter by project or working folder.
2. **Where does a project's crossing record show?** Adding an agent is recorded (decision 8), and the ring lists what left one conversation. Whether the left panel also shows crossings for the whole project, including agents added, is open.
3. **Does + always make things in the current scope**, or ask? The prototypes assume the current scope.
4. **Does a pinned panel remember its width?**
5. **Does Home list projects** in its body as well as in the switcher?
6. **Does an agent's Home thread keep a Works in folder?** Today an agent's one thread has its own folder (ADR 0024 §7). A project thread uses the project's folders. Phase 9 keeps the existing folder on the Home thread until this is decided.
7. **What does a pinned left panel do below 1280px?** ADR 0069 §5 makes the inspector an overlay there. The prototypes don't show a narrow window.
8. **Data model.** Per-scope agent threads and agent membership in projects look like Boundary-side records: the agent thread map (`standingDmByAgent`) is kept by Boundary, and a thread's working folder is set per turn with `session.cwd.set` (ADR 0024 §2). If a phase turns out to need the stack, for example to scope memory (question 1), it goes in a change request under `docs/change-requests/`.

## Phases

### Phase 1: One column on first launch

The chat rail becomes a left panel that can be hidden. Its contents don't change in this phase. Hidden is the default on a new install; an existing install keeps the panel pinned, since its user already has the rail open. The empty chat centres the composer, as today's start-up screen does.

Acceptance criteria:

1. [x] On a new install, the chat opens with the icon rail, the chat and no left or right panel.
2. [x] The sidebar button, a hover at the left edge and ⌘\\ each show the panel over the chat; moving the pointer off a hover-opened panel hides it again.
3. [x] Pinning puts the panel beside the chat, and the pinned state survives a restart; unpinning hides it.
4. [x] An existing install opens with the panel pinned.
5. [x] The empty chat shows the composer centred, with nothing above it but the greeting.
6. [x] A mounted chat screen test covers peek, pin and the restart state.

### Phase 2: Boundary ring in the top bar

The What left tab leaves the inspector and becomes the ring after the title (after the scope chip once phase 3 ships). It reads the same crossing list the tab reads today.

Acceptance criteria:

1. [x] Every open conversation's top bar shows the ring; the empty composer doesn't.
2. [x] The ring reads **Nothing left** with no crossings and **N left** with an amber fill after one, without the top bar's other items moving.
3. [x] Clicking the ring opens the What left list (destinations and counts, never content); clicking again or Escape closes it.
4. [x] `inspectorTabsFor` no longer returns `left`, and `InspectorCrossingsPane`'s list renders inside the ring's popover.

### Phase 3: Scope header, switcher and scope chip

The left panel's top becomes the scope header (decision 2) and replaces the **Go to project** picker and the Project page row. **No project** becomes **Home**. The chip appears in the top bar from the first project on. The rows below the header (All chats, Mentions, Tasks, the main agent's section, Channels, Direct messages) stay until phases 4 and 6 move them.

Acceptance criteria:

1. [x] At Home the header reads **Home ▾**; in a project, a house button then **project ▾**.
2. [x] The switcher lists Home and every project with its folder path, ticks the current one, and ends with **New project…**; with no projects it shows Home, a line on what a project is, and **New project…**.
3. [x] Switching scope changes the panel's lists, keeps hidden panels hidden, and opens the last conversation open in that scope, or the empty composer.
4. [x] The scope chip appears to the right of the title once a project exists, opens the same switcher, and nothing else in the top bar moves when it appears.
5. [x] Making the first project adds no row or section to Home.
6. [x] The project page and its rail row are gone; a link that opened the project page switches to the project instead.

### Phase 4: Search and Go to

The search button and ⌘K palette (decision 17). The All chats, Mentions and Tasks rows leave the panel; their pages stay as they are.

Acceptance criteria:

1. [x] The search button in the left header and ⌘K open the same palette, with or without the panels shown.
2. [x] With no query, the palette lists recent conversations and **Go to** with All chats, Mentions (with its count of new replies) and Tasks, each opening its page.
3. [x] A query returns conversations, files and agents from every scope, each with its scope; opening one switches to that scope.
4. [x] All chats has a scope filter and a scope chip on each row.
5. [x] The panel no longer shows All chats, Mentions or Tasks rows.

### Phase 5: The project's panel on the left

The Project tab's contents move into the left panel in a project (decision 4), with the project warnings (decision 19). The file preview opens in the right panel; until phase 7 it fills the inspector with **Back**, as it does in the Project tab today.

Acceptance criteria:

1. [x] A new project's panel shows Chats, Files, Folders and the model footer, each with an empty line where it has nothing.
2. [x] Files has Recent and All files as ADR 0078 §2–5 describe; ⌘P focuses its search and shows the left panel if it was hidden.
3. [x] Folders lists each folder with its access tag, and **+** adds one.
4. [x] A file chosen in Files, or in a reply's Files line, opens its preview in the right panel, opening it if needed; the file list keeps its place.
5. [x] Not visible, Writable and Stale banners show above Folders, and the sidebar button carries the amber dot while the panel is hidden.
6. [x] `inspectorTabsFor` no longer returns `project`.

### Phase 6: Who's here

The right panel becomes the list of agents and the channel dock (decision 7). The main agent's section, Channels and Direct messages leave the left panel; Home's Chats are the main agent's chats with no project.

Acceptance criteria:

1. [x] The right panel lists the scope's agents above a dock headed **Channels**, which shows "None yet" before the first channel.
2. [x] A new channel fills the dock without moving the agents list, and a new agent doesn't move the dock.
3. [x] Side chats show indented under their channel or agent, and each channel, agent with side chats and the dock heading collapse with a count, remembered across restarts.
4. [x] A row that gets a new message keeps its place while the pointer is over the panel and re-sorts when it leaves.
5. [x] Clicking an agent opens its thread; clicking a channel opens the channel.
6. [x] The left panel no longer lists channels or agents.

### Phase 7: Details one level deep

Room, Agent, Check and the file preview become details in the right panel (decisions 10 to 12). The inspector's tab strip goes, and the panel stops choosing a tab per conversation.

Acceptance criteria:

1. [x] Hovering a row shows **›**; clicking it replaces the list with that row's details and **‹ Who's here**.
2. [x] Channel details show what's waiting, members with remove, **Add a member…**, Rename and Archive, and no project link.
3. [x] Agent details show the scopes the agent is in, that its memory is shared across them, its role, soul and writing voice; **Message** opens its thread for this scope and **Remove** takes it out of this project only.
4. [x] **Check** under a reply and a file preview open as details, showing the panel if it was hidden; **‹ Who's here** then hides it again.
5. [x] Opening another conversation leaves the right panel on what it showed.
6. [x] A conversation's title menu opens its details.
7. [x] `inspectorTabs.ts` and the tab strip are gone; a mounted test covers details staying open across a conversation change.

### Phase 8: Agents added to projects

Agents become members of projects (decision 8). On an existing install every agent starts in every project, so nothing an agent can reach today changes; the user removes it where it doesn't belong. The main agent is in every project.

Acceptance criteria:

1. [x] In a project, the right panel lists only the agents added to it, and **Add an agent…** shows how many others there are.
2. [x] The Add menu lists each agent not in the project with the folders it would get and the channels it is invited to.
3. [x] Adding an agent shows a note of what it can now reach and records the crossing with the project.
4. [x] At Home every agent is listed with the projects it is in.
5. [x] The main agent can't be removed from a project; **Remove** on another agent takes it out of this project and nowhere else.
6. [x] An agent outside a project can't be @-mentioned in that project's channels.

### Phase 9: One thread per agent per scope

The agent thread map is keyed by agent and scope (decision 9). An agent's existing thread becomes its Home thread, with its Works in folder (open question 6). A project thread is made the first time the user opens the agent in that project, and its turns use the project's folders.

Acceptance criteria:

1. [x] Opening an agent at Home and in a project opens two different threads, each with a line saying which scope it belongs to.
2. [x] Nothing said in one scope's thread appears in another scope's thread.
3. [x] An existing install keeps each agent's thread, unchanged, as its Home thread.
4. [x] A project thread's turns run in the project's folders (`session.cwd.set`).
5. [x] Side chats branched from a project thread show under the agent in that project only.

### Phase 10: Waiting marks across scopes

Decision 14. The marks use the counts Boundary already keeps: clarify questions, the board's needs-you count, and unseen mention replies.

Acceptance criteria:

1. [x] A row holding something waiting shows a dot and a line naming who asked.
2. [x] With the right panel hidden, its button shows the count of waiting items in this scope.
3. [x] Something waiting in another scope puts a dot on the switcher and the scope chip, and the switcher names the scope and what waits.
4. [x] No group or row is added at the top of a list for waiting items.
