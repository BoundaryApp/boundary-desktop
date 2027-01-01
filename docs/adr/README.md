# Architecture decision records

This tree is the source of truth for decisions that should outlive a chat or a canvas. New work cites the relevant ADR instead of restating it.

Format is [Nygard](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions): Context, Decision, Consequences. Status is one of `Proposed`, `Accepted`, `Experimental`, `Superseded`, `Deprecated`.

## Tree

```
0001 Record architecture decisions
 ├── 0002 Chat is the product home after ready
 │    ├── 0015 Two stored inference connections, Settings is the destination
 │    │    └── 0016 Chat inference override and honest apply
 │    │         └── 0017 Project inference pin and resolve order
 │    │              └── 0033 Inference chains and a host-side router (amends 0016 §4)
 │    │                   ├── 0035 Turn admission and a model gate in the router (amends 0033 §5–6)
 │    │                   ├── 0047 Confidential providers in pools, routed by expected cost (proposed, would amend 0033 §2, §4–7)
 │    │                   │    ├── 0081 Boundary zones: who could read each route out of a chat
 │    │                   │    └── 0083 Inference is a stack of models; providers are connections (amends 0047 §1)
 │    │                   └── 0074 A slot for each catalog provider (proposed, would amend 0015 §1, 0033 §1, §4)
 │    ├── 0003 Workbench chrome (A + B affordances + light theme)
 │    │    ├── 0013 Project sources inspector (H + I)
 │    │    │    ├── 0028 Coding folders (L)
 │    │    │    └── 0080 Folder projects appear to the agent at their own path (amends 0013, 0028 §3, 0067)
 │    │    ├── 0014 Tabbed inspector (J)
 │    │    │    ├── 0069 Inspector starts closed (proposed, amends 0014)
 │    │    │    └── 0078 Files in the Project tab, no Session tab (amends 0013 §3, 0014 §1–2, §4, 0069 §6)
 │    │    ├── 0020 Centered transcript column
 │    │    │    ├── 0021 Right-aligned user turns and message hover rows
 │    │    │    └── 0030 Hermes's board is a view of Tasks
 │    │    │         └── 0086 Step plans: the app holds an agent's plan to the user's rules
 │    │    └── 0018 Design tokens and primitives
 │    │         ├── 0019 Onboarding in the workbench frame
 │    │         │    └── 0029 A full-window start-up screen (supersedes 0019 §6)
 │    │         │         └── 0059 Release notes shown on an upgrade, with generated guide screenshots (proposed)
 │    │         ├── 0060 App stylesheets in cascade layers (proposed)
 │    │         ├── 0061 One Button (proposed, amends 0018 §5)
 │    │         ├── 0063 One text field and select (proposed, amends 0018 §5)
 │    │         ├── 0064 One checkbox, radio and switch (proposed, amends 0018 §5)
 │    │         ├── 0066 Choice cards, chips and segments (proposed, amends 0018 §5 and 0064 §3)
 │    │         ├── 0068 Menus and listboxes (proposed, amends 0018 §5 and 0066)
 │    │         └── 0087 The shared UI is a package, @boundaryapp/ui (proposed, amends 0018 §1, §3, §5, 0060 §1, §6, 0071 §1, §4)
 │    ├── 0004 Instrument composer (steal C)
 │    │    └── 0022 Run control in the composer
 │    ├── 0005 Folder-first create flow (D)
 │    ├── 0006 Tool-approval interrupt (E)
 │    ├── 0007 Multi-agent DMs, roster, Recent, and @ agents
 │    ├── 0008 Multi-agent channels, membership, and mention-wake
 │    │    ├── 0009 Channel default is post
 │    │    └── 0010 Durable attribution and room lifecycle
 │    │         ├── 0088 Deleting an agent (proposed)
 │    │         └── 0075 Agent souls belong to the person; the app's rules move to a pinned skill (amends 0008 §7, 0010 §4, §6)
 │    ├── 0023 Chat types: Hermes home, one-thread DMs, side chats, Mentions (supersedes 0007 §1–3)
 │    ├── 0024 Chats belong to projects (amends 0003, 0017 §3, 0023)
 │    │    ├── 0025 WebUI chats are filed by their workspace (amends 0024 §9)
 │    │    ├── 0067 Removing a project (proposed, amends 0024)
 │    │    └── 0084 Quiet start: where you are and who is here (amends 0014 §1, 0023 §2–3, §6, 0024 §3–4, §7–8, 0069 §2–4, 0078 §4–7)
 │    ├── 0070 Moving chat history between installs (proposed)
 │    └── 0011 Resources is an icon-rail destination
 │         └── 0012 Host Compose inventory lives on Resources
 ├── 0026 The model key lives in the proxy's memory, not on disk
 ├── 0027 A host bridge gives Hermes the host's browser and capabilities
 │    ├── 0040 Developer-only agent access to app state
 │    ├── 0045 The Mac's calendars reach agents through the host bridge (proposed)
 │    ├── 0065 The browser relay has a second client for the credential backend (proposed, amends 0027)
 │    ├── 0077 The agent can act anywhere on the host; Boundary sets friction by consequence (amends 0027 §7)
 │    │    └── 0079 `host_run` on Windows: a low-integrity, write-restricted token (amends 0077 §5–7 on Windows; not built)
 │    └── 0082 Integration keys stay in Boundary and reach APIs through the host bridge
 ├── 0031 Checks on the stack contract and on drift
 │    ├── 0062 The stack runs on a stack host, local or reached over SSH (proposed)
 │    │    └── 0073 Folders on a remote stack: file tools for sources, a synced copy for coding (proposed)
 │    └── 0071 Import boundaries between areas (proposed)
 ├── 0046 Long-running actions can be cancelled or undone
 │    ├── 0055 The container engine is sized to what is turned on (proposed)
 │    └── 0085 Long-running work is a durable run that resumes after a relaunch
 └── 0032 Circles: invite-only groups that network peer to peer
      ├── 0034 Sharing a local model with a Circle
      │     ├── 0036 A shared model as the app default (amends 0033 §5)
      │     └── 0039 Shared models that can't serve (amends 0034 §3, 0036 §5)
      ├── 0038 Changing Circle operations after release
      ├── 0048 Sharing a service with a Circle (proposed)
      │     └── 0072 Sharing a connected instance with a Circle (proposed, would amend 0048 §5, §10, §12)
      │           └── 0076 Any add-on with a share block can be shared with a Circle (proposed, would amend 0072 §6, §8)
      ├── 0049 Shared folders: a folder replicated to every member of a Circle (proposed)
      └── 0042 Circle chats: channels in the Circle's log at format 2, each Circle a place in the chat (proposed)
          ├── 0043 Circles live in the chat, models live in Inference (proposed)
          ├── 0044 Circle calls: live audio and video between members, kept nowhere (proposed)
          ├── 0050 GIFs in Circle chats: the bytes travel through the Circle (proposed)
          ├── 0051 Notifications and mentions in Circle chats (proposed)
          ├── 0052 A Circles destination for talking, and the built-in agent over every screen (proposed, would amend 0042 §10, 0043 §1, §7–8)
          │   └── 0058 The agent button outside the app window (proposed, would amend 0052 §7–9)
          ├── 0053 Replies in Circle chats: a reference stored at format 3 (proposed, would amend 0042 §3, 0051 §2, §7, §10)
          ├── 0054 Direct messages in Circles: peer signals with an outbox (proposed, would amend 0042 §14)
          └── 0057 Reactions in Circle chats, stored as kept member records (proposed, would amend the Circle chats spec, decision 11)
```

| ADR | Status | Title |
| --- | --- | --- |
| [0001](0001-record-architecture-decisions.md) | Accepted | Record architecture decisions |
| [0002](0002-chat-as-product-home.md) | Accepted | Chat is the product home after ready |
| [0003](0003-workbench-chrome.md) | Accepted | Workbench chrome |
| [0004](0004-instrument-composer.md) | Accepted | Instrument composer |
| [0005](0005-folder-first-create-flow.md) | Accepted | Folder-first create flow |
| [0006](0006-tool-approval-interrupt.md) | Accepted | Tool-approval interrupt |
| [0007](0007-multi-agent-dms-and-roster.md) | Accepted · §1–3 superseded by 0023 | Multi-agent DMs, roster, Recent, and @ agents |
| [0008](0008-multi-agent-channels-and-wake.md) | Accepted | Multi-agent channels, membership, and mention-wake |
| [0009](0009-channel-default-is-post.md) | Accepted | Channel default is post |
| [0010](0010-durable-attribution-and-room-lifecycle.md) | Accepted | Durable attribution and room lifecycle |
| [0011](0011-resources-destination.md) | Accepted | Resources is an icon-rail destination |
| [0012](0012-resources-compose-inventory.md) | Accepted | Host Compose inventory lives on Resources |
| [0013](0013-project-sources-inspector.md) | Accepted | Project sources are a right-rail inspector |
| [0014](0014-tabbed-inspector.md) | Accepted · §1 amended by 0084 | Right rail is a tabbed inspector |
| [0015](0015-inference-provider-slots.md) | Accepted | Two stored inference connections, Settings is the destination |
| [0016](0016-chat-inference-override.md) | Accepted · §4 amended by 0033 | Chat inference override and honest apply |
| [0017](0017-project-inference-pin.md) | Accepted | Project inference pin and resolve order |
| [0018](0018-design-tokens-and-primitives.md) | Accepted | Design tokens and primitives |
| [0019](0019-onboarding-in-workbench-frame.md) | Accepted · §6 and part of §1 superseded by 0029 | Onboarding in the workbench frame |
| [0020](0020-centered-transcript-column.md) | Proposed | Centered transcript column |
| [0021](0021-right-aligned-user-turns.md) | Proposed | Right-aligned user turns and message hover rows |
| [0022](0022-run-control-in-the-composer.md) | Proposed | Run control in the composer |
| [0023](0023-chat-types-and-hermes-home.md) | Accepted · §2–3, §6 amended by 0084 | Chat types: Hermes home, one-thread DMs, side chats, and Mentions |
| [0024](0024-chats-belong-to-projects.md) | Accepted · §9 amended by 0025; §3–4, §7–8 by 0084 | Chats belong to projects |
| [0025](0025-webui-chats-filed-by-workspace.md) | Accepted | WebUI chats are filed by their workspace |
| [0026](0026-model-key-lives-in-proxy-memory.md) | Accepted | The model key lives in the proxy's memory, not on disk |
| [0027](0027-host-bridge.md) | Accepted | A host bridge gives Hermes the host's browser and capabilities |
| [0028](0028-coding-folders.md) | Proposed · amended 2026-10-07 | Coding folders: the coding agent works in folders the user grants |
| [0029](0029-full-window-startup-screen.md) | Proposed | A full-window start-up screen |
| [0030](0030-board-is-a-view-of-tasks.md) | Proposed | Hermes's board is a view of Tasks |
| [0031](0031-checks-on-the-stack-contract-and-drift.md) | Proposed | Checks on the stack contract and on drift |
| [0032](0032-circles.md) | Accepted | Circles: invite-only groups that network peer to peer |
| [0033](0033-inference-chains.md) | Accepted · amends 0016 §4 · §5 amended by 0036 | Inference chains and a host-side router |
| [0034](0034-shared-models.md) | Accepted · §3 amended by 0039 | Sharing a local model with a Circle |
| [0035](0035-turn-admission-and-model-gate.md) | Accepted in part · amends 0033 §5–6 | Turn admission and a model gate in the router |
| [0036](0036-shared-model-app-default.md) | Accepted · amends 0033 §5 · §5 amended by 0039 | A shared model as the app default |
| [0037](0037-update-rail-button.md) | Accepted | Updates live in a rail button and card |
| [0038](0038-changing-circle-operations.md) | Accepted | Changing Circle operations after release |
| [0039](0039-shared-models-that-cant-serve.md) | Accepted · amends 0034 §3, 0036 §5 | Shared models that can't serve |
| [0040](0040-developer-agent-app-access.md) | Proposed | Developer-only agent access to app state |
| [0041](0041-electron-updater.md) | Accepted · replaces the updater in updates plan decision 4 | App updates use electron-updater |
| [0042](0042-circle-chats.md) | Proposed | Circle chats: channels in the Circle's log at format 2, each Circle a place in the chat |
| [0043](0043-circles-live-in-the-chat.md) | Proposed | Circles live in the chat, models live in Inference |
| [0044](0044-circle-calls.md) | Proposed | Circle calls: live audio and video between members, kept nowhere |
| [0045](0045-mac-calendars-through-the-host-bridge.md) | Proposed | The Mac's calendars reach agents through the host bridge |
| [0046](0046-cancel-or-undo-long-running-actions.md) | Accepted | Long-running actions can be cancelled or undone |
| [0047](0047-confidential-provider-pools.md) | Proposed · would amend 0033 §2, §4–7 | Confidential providers in pools, routed by expected cost |
| [0048](0048-sharing-a-service-with-a-circle.md) | Proposed | Sharing a service with a Circle |
| [0049](0049-shared-folders.md) | Proposed | Shared folders: a folder replicated to every member of a Circle |
| [0050](0050-gifs-in-circle-chats.md) | Proposed · would amend 0042 §3 | GIFs in Circle chats: the bytes travel through the Circle, not from a GIF service |
| [0051](0051-circle-notifications-and-mentions.md) | Proposed · would amend 0042 §3, 0050 §9 | Notifications and mentions in Circle chats: decided on each device, mentions stored at format 3 |
| [0052](0052-circles-destination-and-floating-agent.md) | Proposed · would amend 0042 §10, 0043 §1, §7–8, 0051 §5, §7 | A Circles destination for talking, and the built-in agent over every screen |
| [0053](0053-replies-in-circle-chats.md) | Proposed · would amend 0042 §3, 0051 §2, §7, §10 | Replies in Circle chats: a reference to the earlier message, stored at format 3 |
| [0054](0054-direct-messages-in-circles.md) | Proposed · would amend 0042 §14 | Direct messages in Circles: peer signals with an outbox, kept only on the two Macs |
| [0055](0055-container-engine-sized-to-what-is-on.md) | Proposed | The container engine is sized to what is turned on |
| [0056](0056-writing-voices.md) | Proposed | Writing voices: calibrated from samples, set per agent for chat replies and drafts, picked per message |
| [0057](0057-circle-reactions.md) | Proposed · would amend the Circle chats spec, decision 11 | Reactions in Circle chats, stored as kept member records |
| [0058](0058-agent-button-outside-the-app-window.md) | Proposed · would amend 0052 §7–9 | The agent button outside the app window |
| [0059](0059-release-notes-on-upgrade.md) | Proposed | Release notes shown on an upgrade, with generated guide screenshots |
| [0060](0060-css-cascade-layers.md) | Proposed | App stylesheets in cascade layers |
| [0061](0061-one-button.md) | Proposed | One Button |
| [0062](0062-the-stack-runs-on-a-stack-host.md) | Proposed | The stack runs on a stack host, local or reached over SSH |
| [0063](0063-one-text-field-and-select.md) | Proposed | One text field and select |
| [0064](0064-one-checkbox-radio-and-switch.md) | Proposed | One checkbox, radio and switch |
| [0065](0065-relay-credential-client.md) | Proposed | The browser relay has a second client for the credential backend |
| [0066](0066-choice-cards-chips-and-segments.md) | Proposed | Choice cards, chips and segments |
| [0067](0067-removing-a-project.md) | Proposed | Removing a project |
| [0068](0068-menus-and-listboxes.md) | Proposed | Menus and listboxes |
| [0069](0069-inspector-closed-by-default.md) | Proposed · §2–4 amended by 0084 | The inspector starts closed and opens on request |
| [0070](0070-moving-chat-history-between-installs.md) | Proposed | Moving chat history between installs |
| [0071](0071-import-boundaries-between-areas.md) | Proposed | Import boundaries between areas |
| [0072](0072-sharing-connected-instances.md) | Proposed · would amend 0048 §5, §10, §12 | Sharing a connected instance with a Circle |
| [0073](0073-folders-on-a-remote-stack.md) | Proposed | Folders on a remote stack: file tools for sources, a synced copy for coding |
| [0074](0074-a-slot-for-each-catalog-provider.md) | Proposed · would amend 0015 §1, 0033 §1, §4 | A slot for each catalog provider |
| [0075](0075-agent-souls-and-the-app-rules-skill.md) | Accepted · amends 0008 §7, 0010 §4, §6 | Agent souls belong to the person; the app's rules move to a pinned skill |
| [0076](0076-any-shareable-add-on.md) | Proposed · would amend 0072 §6, §8 | Any add-on with a share block can be shared with a Circle |
| [0077](0077-host-access-by-consequence.md) | Accepted · amends 0027 §7 | The agent can act anywhere on the host; Boundary sets friction by consequence |
| [0078](0078-files-in-the-project-tab.md) | Accepted · amends 0013 §3, 0014 §1–2, §4, 0069 §6; §4–7 amended by 0084 | Files in the Project tab, and no Session tab |
| [0079](0079-host-run-on-windows.md) | Accepted · amends 0077 §5–7 on Windows | `host_run` on Windows: a low-integrity, write-restricted token |
| [0080](0080-folder-projects-at-their-own-path.md) | Accepted · amends 0013, 0028 §3, 0067 | Folder projects appear to the agent at their own path |
| [0081](0081-boundary-zones.md) | Accepted | Boundary zones: who could read each route out of a chat |
| [0082](0082-integration-keys-through-the-host-bridge.md) | Accepted | Integration keys stay in Boundary and reach APIs through the host bridge |
| [0083](0083-a-stack-of-models.md) | Accepted · amends 0047 §1 | Inference is a stack of models; providers are connections |
| [0084](0084-quiet-start-chat-screen.md) | Accepted · amends 0014 §1, 0023 §2–3, §6, 0024 §3–4, §7–8, 0069 §2–4, 0078 §4–7 | Quiet start: the chat screen says where you are and who is here |
| [0085](0085-long-running-work-is-a-durable-run.md) | Accepted | Long-running work is a durable run that resumes after a relaunch |
| [0086](0086-step-plans.md) | Accepted | Step plans: the app holds an agent's plan to the user's rules |
| [0087](0087-ui-package.md) | Proposed | The shared UI is a package, @boundaryapp/ui |
| [0088](0088-delete-agent.md) | Proposed | Deleting an agent |

## Host bridge research

The evidence behind [0027](0027-host-bridge.md).

| File | Role |
| --- | --- |
| [prior-art.md](../host-bridge/prior-art.md) | Research report: prior art, shipping apps, security practices |

## Chat reference mocks

These mocks are the visual record of the chat ADRs.

| File | Role |
| --- | --- |
| [index.html](../chat-ux-study/index.html) | Study board and accepted-decision summary |
| [01-workbench.html](../chat-ux-study/01-workbench.html) | Living spec for 0003 + 0004 |
| [02-quiet-hub.html](../chat-ux-study/02-quiet-hub.html) | Source for project cards and light tokens |
| [03-instrument.html](../chat-ux-study/03-instrument.html) | Source for the composer phase machine |
| [04-folder-first.html](../chat-ux-study/04-folder-first.html) | Source for 0005 |
| [05-approval.html](../chat-ux-study/05-approval.html) | Source for 0006 |
| [06-channels.html](../chat-ux-study/06-channels.html) | Source for 0007 (DMs, Recent, @ agents), 0008 (channels, members, wake), and 0009 (post default) |
| [07-agents.html](../chat-ux-study/07-agents.html) | Source for 0007 (roster, create), 0008 (Add to channel, draft-from-chat), and 0009 (post language) |
| [08-sources.html](../chat-ux-study/08-sources.html) | Living spec for 0013 (source directories + Open) |
| [09-add-source.html](../chat-ux-study/09-add-source.html) | Source for the 0013 add-folder honesty flow |
| [10-inspector.html](../chat-ux-study/10-inspector.html) | Living chrome spec for 0014 (tabs, quieter copy, contrast) |
| [phase-2.md](../chat-ux-study/phase-2.md) | Phase 2 remount shipped; leftover forbidden list |
| [01-closed-by-default.html](../inspector-ux-study/01-closed-by-default.html) | Click-through for 0069 (closed by default, toggle, warnings, narrow overlay) |
| [01-files-in-project-tab.html](../project-tab-ux-study/01-files-in-project-tab.html) | Click-through for 0078 (Recent, one-level browser, search, in-panel preview, no Session tab) |

## Resources reference mocks

These mocks are the visual record of 0011 and 0012.

| File | Role |
| --- | --- |
| [index.html](../resources-ux-study/index.html) | Study board and accepted-direction summary |
| [01-stacked.html](../resources-ux-study/01-stacked.html) | Living spec for 0011 |
| [02-quiet-meters.html](../resources-ux-study/02-quiet-meters.html) | Source for quiet density |
| [03-share-cards.html](../resources-ux-study/03-share-cards.html) | Source foil — card-per-bucket, likely reject |
| [04-compose-inventory.html](../resources-ux-study/04-compose-inventory.html) | Living spec for 0012 |
| [phase-2.md](../resources-ux-study/phase-2.md) | Follow-on: GPU and remaining attribution |

## Inference reference mocks

These mocks are the visual record for [0015](0015-inference-provider-slots.md), [0016](0016-chat-inference-override.md), and [0017](0017-project-inference-pin.md).

| File | Role |
| --- | --- |
| [spec.md](../inference-ux-study/spec.md) | Living spec, acceptance criteria, and phase progress |
| [index.html](../inference-ux-study/index.html) | Study board and accepted-direction summary |
| [01-settings.html](../inference-ux-study/01-settings.html) | Living sketch: two provider cards + app default |
| [02-chat-switch.html](../inference-ux-study/02-chat-switch.html) | Source: current-chat provider switch |
| [03-project-default.html](../inference-ux-study/03-project-default.html) | Source: project-level default + resolution |

## Design system

The design system sheet loads `packages/ui/src/styles/tokens.css` directly and is the living sheet for [0018](0018-design-tokens-and-primitives.md).

| File | Role |
| --- | --- |
| [index.html](../design-system/index.html) | Tokens, type, shape, primitives, and setup patterns |

## Onboarding reference mocks

This mock is the visual record for [0019](0019-onboarding-in-workbench-frame.md).

| File | Role |
| --- | --- |
| [index.html](../onboarding-ux-study/index.html) | Setup steps and start-up skeleton in the workbench frame |
