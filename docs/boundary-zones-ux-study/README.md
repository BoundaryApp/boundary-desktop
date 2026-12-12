# Boundary zones UX study

A click-through for showing where a chat's data goes: inside the boundary, at its edge, or outside it. It covers the ring mark for each zone, the composer line that says where the next message will go, the transcript line that marks a crossing, the inspector's list of what left a chat, a private project's floor and the help page.

| File | Role |
| --- | --- |
| [spec.md](spec.md) | Living spec: decisions, phases, open questions and acceptance criteria |
| [prototype.html](prototype.html) | Click-through, one tab per flow |

Open `prototype.html` in a browser. The controls along the top set where the chat's words go (a model on this Mac, a confidential pool answering at level A or B, or a cloud model), which tools are on, where the CRM add-on runs, and the theme. Provider names, tool names and counts are placeholders.

The trust levels come from [ADR 0047](../adr/0047-confidential-provider-pools.md) and its [confidential inference UX study](../confidential-inference-ux-study/README.md).
