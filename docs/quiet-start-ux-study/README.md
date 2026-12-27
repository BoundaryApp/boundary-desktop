# Quiet start UX study

A click-through of five ways to make the chat screen's first launch look like a chat rather than a workspace. The result is planned in [spec.md](spec.md) and recorded in [ADR 0084](../adr/0084-quiet-start-chat-screen.md). Today the rail shows a project box, four navigation rows and the Hermes, Channels and Direct messages sections before the user has typed anything, and most of it reads "No … yet".

| File                             | Role                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------- |
| [spec.md](spec.md) | Living spec: decisions, phases, acceptance criteria and open questions |
| [prototype.html](prototype.html) | Click-through of today's rail and options A to E, with notes underneath |
| [option-d.html](option-d.html)   | Click-through of option D alone, with the panel's layout rules underneath    |
| [project-scope.html](project-scope.html) | Click-through of Home and project scopes, with the panels' contents swapped |
| [first-launch.html](first-launch.html) | Click-through from the first launch to a project, with both panels hidden at the start |
| [inspector-tabs.html](inspector-tabs.html) | Click-through of where the inspector's Room, Agent, What left and Check tabs go |
| [quiet-start.html](quiet-start.html) | Rounds 4 and 5 in one click-through, with a visual pass and proposals for the open pieces |

Open `prototype.html` in a browser. The controls along the top switch between options; the numbered steps walk each one, and the pulsing outline marks what to click next. The arrow keys move between steps, and **No hints** turns the outlines off.

- **A. Sections appear when used.** The rail starts with **New chat**, **Search** and Recent. Projects, Agents, Mentions and Tasks get a row or section once they hold something. Projects are reached from the chat header's project chip; everything else from a **+ New** menu at the foot of the rail. The empty chat centres the composer.
- **B. Tucked rail.** The rail is hidden on first launch and opens with a toggle or a hover at the window edge. Its contents are unchanged.
- **C. One list at a time.** The rail has Chats, Projects and Agents tabs, and a project opens as its own list with a row back.
- **D. Tucked panel, tabs when needed.** B's tucked panel and pin, with C's tabs. With one kind of thing there is no tab bar; the Projects tab appears with the first project and the Agents tab with a second agent, always in the same place. Channels are listed as group chats, Mentions and Tasks become a **Needs you** group at the top of Chats, and direct messages are the Agents tab.
- **E. Chats and a Library.** The panel lists chats only. Projects, agents, group chats and waiting items are cards on a **Library** page, and the user pins what they want in the panel.

The prototype recommends D. The first round recommended A. Review kept B's tucked panel with pinning, and asked for fewer kinds of thing in the panel and for sections not to arrive one by one, which led to D and E. Later rounds moved on from D; the spec records where they ended. D would amend [ADR 0023](../adr/0023-chat-types-and-hermes-home.md) §2 and §6 (the built-in agent's section first in the rail, and the Mentions row) and the rail's project picker from [ADR 0024](../adr/0024-chats-belong-to-projects.md) §3.

`option-d.html` takes D further. The tab row is the panel's header from the first launch, with Chats as its only tab, and new tabs slide into it, so nothing below moves. Channels sit in a dock at the bottom of the panel, with the chats branched from each channel indented under it, and the dock and each channel collapse. Something waiting on the user marks the row it's in rather than adding a group at the top. New chat is no longer the panel's heading: a **+** in the header opens the New menu. Search is left out of this round.

`project-scope.html` explores a different split. The left panel says where the user is: **Home**, above every project, or one project, whose chats, files, folders and model it holds (today's inspector Project tab). The right panel lists the channels in that scope and the agents in it, with agents global and added to projects one at a time. Switching project changes both panels. Two toggles compare a scope header with project tiles in the icon rail, and listing agents outside the project dimmed with hiding them behind **Add**. How an agent's thread works across scopes is settled in `first-launch.html`.

`first-launch.html` starts the project-scope split from the first launch. Both panels are hidden and the window is a centred composer. The left panel's header is the scope and its switcher (**Home ▾**, or a house button then the project's name), projects are listed in the switcher rather than in Home's list, and the right panel lists agents with channels docked at the bottom as in option D. From the first project on, a scope chip in the chat's top bar names the scope when both panels are hidden and opens the same switcher. This round drops round 3's project tiles and puts agents outside a project behind **Add**. Each agent has one thread per scope: Ada at Home and Ada in a project are separate threads, and the right panel opens the one for where the user is. This was chosen over a single thread with each message tagged by scope, because that would carry a project's details to other scopes without a recorded crossing.

`inspector-tabs.html` finds a home for each inspector tab that round 3 didn't move. Room and Agent become channel and agent details that replace the right panel's list, one level deep, opened from a **›** on each row, and Check opens the same way from a reply. What left this chat moves to a boundary ring in the conversation's top bar, after the scope chip. The right panel no longer picks a tab for each conversation; it stays on what the user last opened.


`quiet-start.html` puts rounds 4 and 5 into one click-through in four chapters and gives it a visual pass: one header height across the three columns, one style for section labels, panels that slide in, and rows that don't shift on hover. Its last chapter proposes homes for four open pieces, each marked as a proposal: a file preview opens as details in the right panel; side chats branched from an agent's thread sit under the agent; search returns as a header button opening ⌘K, with results from every scope; and All chats, Mentions and Tasks become **Go to** entries in that palette instead of rows in the panel.

Names, chats and counts in the prototypes are made up.
