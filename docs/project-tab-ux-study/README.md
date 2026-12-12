# Project tab UX study

Proposal to bring files back into the inspector's Project tab and to remove the Session tab. It builds on [0013](../adr/0013-project-sources-inspector.md) (project sources), [0014](../adr/0014-tabbed-inspector.md) (tabbed inspector) and [0069](../adr/0069-inspector-closed-by-default.md) (inspector closed by default). The decision is [0078](../adr/0078-files-in-the-project-tab.md).

| File | Role |
| --- | --- |
| [01-files-in-project-tab.html](01-files-in-project-tab.html) | Click-through for 0078: Before / After, eight-step tour, chat-kind and project-state switches |

The project, files and chat text in the mock are sample content.

What changes in the After state:

- Chats with Marlow show Agent and Project, like any agent chat. Make channel stays in the chat title menu.
- The Project tab opens on Recent: files this chat changed, then files the user opened from the panel.
- All files lists one folder level at a time. Its root is the project's folders, with their access tags and Add folder. The separate Folders list goes.
- Name search covers every folder of the project and shows the top 12 matches.
- A file opens in a preview inside the panel, with Add to chat, Open in the default app and Show in Finder. File names in a reply's Files line open the same preview.
- Inference folds into a one-line footer that expands in place.
