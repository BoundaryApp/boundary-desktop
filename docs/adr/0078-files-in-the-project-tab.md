# 0078. Files in the Project tab, and no Session tab

- Date: 2026-12-08
- Status: Accepted
- Amends: [0013](0013-project-sources-inspector.md) §3, [0014](0014-tabbed-inspector.md) §1, §2, §4, [0069](0069-inspector-closed-by-default.md) §6
- Amended by: [0084](0084-quiet-start-chat-screen.md) (§4–7: Folders is its own section, files and previews move to the side panels)
- Related: [0024](0024-chats-belong-to-projects.md), [0028](0028-coding-folders.md), [0073](0073-folders-on-a-remote-stack.md)
- Mock: [`docs/project-tab-ux-study/01-files-in-project-tab.html`](../project-tab-ux-study/01-files-in-project-tab.html)
- Spec: [`docs/project-tab-ux-study/spec.md`](../project-tab-ux-study/spec.md)

## Context

ADR 0013 §3 kept individual files off the rail: the Project tab lists the project's folders, each with Open, and the user goes to Finder to see what is inside. The reasoning was that long file lists would overwhelm people and that they would rather use the OS file manager.

In use, the trip to Finder is the problem. To check a file the agent edited, or to put a file into a message, the user leaves the app, finds the folder, and comes back. The Files line under a reply names what the turn's write tools touched, but nothing in the app opens those files.

The Session tab (ADR 0014 §4) shows a line of text and **Make channel** in Marlow chats. The chat title menu already has **Make channel**, and ADR 0069 §6 kept the tab only as a second place for it. It is the one tab that doesn't describe something: Room, Agent and Project each show a thing the conversation involves.

## Decision

1. **No Session tab.** Marlow chats show Agent and Project, the same as any agent chat, with Project selected by default. The Agent tab shows Marlow's role and soul as ADR 0075 describes. **Make channel** stays in the chat title menu.
2. **The Project tab lists files, short by default.** Under the project header and any warning banners it has a name search and two views, **Recent** and **All files**. It opens on Recent.
3. **Recent** has two groups. **From this chat** lists the files the conversation's write tools touched (the paths the Files line already collects), newest first, tagged Changed. **You opened** lists up to five files the user opened or added to a message from the panel in this project. Each group shows at most eight rows, with a count when there are more. With both empty, the tab opens on All files.
4. **All files lists one folder level at a time**, with breadcrumbs back up. Its root is the project's folders (the main folder and added sources, ADR 0013), each with its access tag (Can edit, Read only, Not visible) and coding state (ADR 0028). **Add folder…** moves to that root, and the separate Folders list goes. Inside a folder, subfolders come first, then files by name. `.git`, `node_modules`, `.DS_Store` and other dotfiles collapse into one "N hidden items · Show" line. A level with more than 40 entries shows the first 40 and **Show N more**.
5. **Name search covers every folder of the project**, matching file names (not contents), and shows the top 12 matches with their folder. ⌘P focuses it and opens the inspector on Project.
6. **A file opens in a preview inside the panel**, over the file list, with Back and Escape to return. The preview renders Markdown and images and shows other text files as plain text; other kinds show their name, size and kind only. If this chat changed the file, a line above the preview says so. Actions: **Add to chat** (a file chip in the composer), **Open** in the default app, **Show in Finder**. A row's hover actions offer the same three.
7. **File names in a reply's Files line open the preview**, opening the inspector if it is closed.
8. **Inference folds into a one-line footer** naming the project's first model, which expands in place to the current section.

## Consequences

- The main process needs a read-only listing and file-read API over the project's folders: one level per call, capped, hidden entries counted rather than sent, and paths checked to stay inside a project folder. Boundary already knows these folders, so this doesn't need the agent stack.
- On a remote stack host (ADR 0073), source folders are not on this Mac. Until that ADR's file tools exist, All files shows those folders' rows without a listing, and their files don't appear in search.
- Recent's **From this chat** group depends on the Files line's paths being kept with the conversation, not only for the live turn. Telling added files from edited ones, and listing files the agent only read, need tool-level detail the Files line doesn't record; the mock shows those tags as a possible later step.
- **Add to chat** needs file attachments in the composer to accept a project path.
- `inspectorTabsFor` drops `session`, and `RightInspector` loses its Session pane. Tests cover the tab list per conversation kind, the 40-row cap and hidden-items line, the preview's Back and Escape, and a Files line link opening the inspector on the preview.
- ADR 0013's rule that extra folders never appear in the picker or composer chip still holds. Only the inspector lists their files.
