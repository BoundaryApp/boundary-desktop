# Files in the Project tab: living spec

| | |
| --- | --- |
| Status | Accepted |
| Decision | [ADR 0078](../adr/0078-files-in-the-project-tab.md) |
| Visuals | [01-files-in-project-tab.html](01-files-in-project-tab.html) |
| Started | 8 Dec 2026 |

## Progress

| Phase | Status | Depends on |
| --- | --- | --- |
| 1 No Session tab; browse a folder one level at a time | Built; checked in the app | — |
| 2 Preview in the panel, Add to chat, Files line links | Built; checked in the app except **Open** on a `.command` file from its preview | 1 |
| 3 Recent, name search and ⌘P | Built; checked in the app except after a restart and Escape on an empty search | 1, 2 |
| 4 Inference as a footer | Built; checks pending for a project with its own stack, scrolling search results and the private warning | 1 |

[ADR 0084](../adr/0084-quiet-start-chat-screen.md) moved Files and the Inference footer from the inspector to the left panel. Previews open in the right panel. Where this spec says the Project tab or the inspector, the checks were made there.

## Goal

A user sees and opens the project's files from the Project tab without going to Finder, and the list stays short enough to scan.

## Phases

### 1. No Session tab; browse a folder one level at a time

Marlow chats show Agent and Project, with Project selected (ADR 0078 §1). In the Project tab's folder list, each folder's name opens a browser in the panel, one level at a time (§4):

- Breadcrumbs: **Folders**, then the folder, then each subfolder. **Folders** returns to the folder list.
- Subfolders first, then files, each sorted by name. Files show when they were last changed.
- `.git`, `node_modules` and names starting with a dot are left out and counted in one "N hidden items · Show" line. **Show** lists them; **Hide** leaves them out again.
- A level with more than 40 entries shows the first 40 and **Show N more**.
- Clicking a file opens it in its default app. A file row's **Show in Finder** reveals it. Apps, scripts and other files that would run a program (by extension or executable bit) aren't opened; the panel says to use **Show in Finder**.
- Switching to another project closes the browser.

The main process lists one level per call and refuses any path that leaves the folder, including through a symbolic link. A stack without host folders gets the same refusal as the other project-source calls.

Acceptance:

- [x] In a project, the left panel shows Files beside a Marlow chat, and the right panel has no tabs (reworded for ADR 0084; was "No Session tab in any conversation; Marlow chats open on Project")
- [x] A folder opens to its top level; subfolders open in place; breadcrumbs go back
- [x] Hidden entries are counted, and Show lists them
- [x] A 214-entry folder shows 40 rows and **Show 174 more**
- [x] A file opens in its default app, and **Show in Finder** reveals it
- [x] A `.command` file or an executable isn't opened, and the panel says why
- [x] `..`, absolute paths and symbolic links out of the folder are refused

### 2. Preview in the panel, Add to chat, Files line links

ADR 0078 §6 and §7. A file's name in the folder browser opens a preview over the list (§6):

- The header has **Back**, the file's name, and its folder and path. **Back** or Escape returns to the same folder level. Escape is the preview's while focus is in the panel or nowhere; in the composer it keeps its own meaning.
- Markdown renders, with HTML left out. Images (png, jpg, gif, webp, svg) show as images. Other text shows as plain text. Text over 1 MB, images over 8 MB and other kinds show their name, size and kind only.
- Actions: **Add to chat**, **Open** in the default app (refused for files that could run a program, as in phase 1) and **Show in Finder**. Each file row offers the same three on hover or focus.
- Switching to another project closes the preview.

**Add to chat** puts an `@file:` reference to the file in the composer, which shows each reference as a chip above the input; removing the chip takes the reference out of the message. Hermes reads the file into the turn when the message is sent. References resolve against the chat's working folder, which is the project's main folder, so **Add to chat** is offered for main-folder files only, and only while the center pane shows a conversation.

A name in a reply's Files line opens the inspector on Project with that file's preview, and a line above it says **Changed in this chat** (§7). Previews opened from the folder browser have no such line until Recent knows the chat's files (phase 3). Without host folders the names stay plain text.

The main process reads one file per call, inside the folder as in phase 1, and reads at most the cap plus one byte.

Acceptance:

- [x] A Markdown file renders in the panel; an image shows; a CSV shows as text; a PDF shows its name, size and kind
- [x] **Back** and Escape return to the folder level the file was opened from
- [x] **Add to chat** puts a chip in the composer, and the sent message gives the agent the file
- [x] Removing the chip takes the reference out of the message
- [x] An added folder's files have no **Add to chat**
- [ ] **Open** on a `.command` file is refused with the reason; **Show in Finder** reveals the file
- [x] A Files line name opens the inspector on Project with the preview and **Changed in this chat**, including when the inspector was closed
- [x] A file over 1 MB of text shows its size and "Too large to preview"

### 3. Recent, name search and ⌘P

ADR 0078 §2, §3 and §5. Under the project header and banners, the Project tab has a name search and two views, **Recent** and **All files** (§2). All files is phase 1's folder list and browser. The tab opens on Recent, or on All files while both Recent groups are empty, and keeps the view the user picks for that project.

Recent has two groups (§3):

- **From this chat**: the files the conversation's write tools touched, newest first, each tagged **Changed**. These are the paths each reply's Files line shows. Hermes history keeps the tool calls, so the list is the same after a reload.
- **You opened**: the last five files the user previewed, opened or added to a message from the panel in this project, newest first. A file listed under From this chat isn't repeated here. The list is kept on this Mac.

Each group shows eight rows and **Show N more**. A row's name opens the preview; hover offers **Add to chat** (main-folder files), **Open** and **Show in Finder**. A preview of a file this chat changed says **Changed in this chat**, wherever it was opened from.

Name search (§5) matches file names, not contents, in every folder of the project, skipping `.git`, `node_modules` and dotfiles. It shows the top 12, each with its folder, the number of matches, and a note when the project has more files than one search looks at. Escape clears the search. ⌘P (File → **Find a File…**) opens the inspector on Project and focuses the search, closing a preview.

The main process walks each folder breadth first, stops after 20,000 entries per folder or two seconds in all, and follows a symbolic link only when its real path stays inside the folder. Folders on a remote stack host aren't searched (ADR 0078, Consequences).

Acceptance:

- [x] A chat whose replies wrote files opens the tab on Recent, with those files newest first and tagged Changed
- [ ] The same list shows after the app restarts
- [x] A chat that changed nothing, in a project with nothing opened, opens on All files
- [x] Eleven changed files show eight rows and **Show 3 more**
- [x] Files previewed or added to chat from the panel appear under You opened, newest first, at most five
- [x] A file this chat changed, opened from All files or search, shows **Changed in this chat**
- [x] Typing a name lists matches from every folder with their folder; contents don't match
- [x] ⌘P opens the inspector on Project with the search focused, from a closed inspector and from a preview
- [ ] Escape clears the search; with it empty, Escape closes an overlay inspector
- [x] The view picked for a project is still picked after the inspector closes and opens

### 4. Inference as a footer

ADR 0078 §8. The Project tab ends with a one-line **Inference** footer naming the project's first model, with "· Private" when the project is private. It starts closed and opens in place to the project's stack, **Edit stack**, **Back to Chat stack** and the **Private** switch. It stays at the bottom of the pane while the list scrolls, and shows in Recent, All files, inside a folder and during a search. A private project whose stack can't send says so under the footer even while it is closed.

Acceptance:

- [ ] The footer names the project's first model, and the Chat stack's first model for a project that inherits it
- [x] Clicking it opens the stack and its actions in place; clicking again closes it
- [ ] It stays visible at the bottom while a long file list scrolls, inside a folder and while searching
- [ ] A private project that can't send shows its warning with the footer closed
