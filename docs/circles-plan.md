# Circles and inference chains plan

Builds [ADR 0032](adr/0032-circles.md) (Circles), [0033](adr/0033-inference-chains.md) (inference chains and the router), [0034](adr/0034-shared-models.md) (shared models) and [0036](adr/0036-shared-model-app-default.md) (a shared model as the app default). The Circles screen's redesign is in [its own spec](circles-ux-study/spec.md).

## Progress

| Phase | Status | Depends on |
| --- | --- | --- |
| 0 Network process packaging spike | Done: Circles ship on this network process, and call setup between two signed builds passed over it (12 Nov 2026). The spike's own code and checklist are removed | |
| 1 Chain model and resolver | Done | |
| 2 Router and chain UI | Built: fallbacks shipped for the app default, project pins and chat overrides; live proxy case passed against a running stack (22 Nov 2026) | 1 |
| 3 Circles: identity, invites, roles, presence | Built; not yet tried in the app or between two Macs | 0 |
| 4 Shared models | In progress: sharing from Inference with away mode, offers, the provider's gateway, shared entries in the router, the ordered chain editor, the Private and Trusted settings, and a shared model as the app default work, and a project's **Private** switch holds its chat sends to private entries; untrusted providers don't serve until change request 0015; metering and quotas are built, not yet tried between two Macs | 2, 3 |
| 5 Circle chats | In progress: [ADR 0042](adr/0042-circle-chats.md) and the [Circle chats spec](circle-chats-ux-study/spec.md); format 2 and the chat service (spec phases 1 and 2) are built, and Circles as places in the chat (phase 3) are in progress | 3 |
| Peer signals | Done: Circle chats send typing and read marks over them, and calls set up over them; call setup passed between two Macs (the call check's **Test call**, 12 Nov 2026) | 3 |
| Camera and microphone | Built; macOS prompts and camera and microphone access confirmed in a signed build on two Macs (the call check's **Test call**, 12 Nov 2026); the denied-device steps of the checklist not yet run | |

Phases 0 and 1 can run at the same time, and so can 2 and 3.

## Phase 0 · Network process packaging spike

**In.** An Electron `utilityProcess` that loads `hyperswarm`, `corestore` and `autobase`, owned by main over a MessagePort. A signed and notarized macOS build. Two Macs on different networks join one topic and replicate a Hypercore. Check how Autobase 7 shows writer entries while no indexer is online (0032 §7).

**Out.** Any UI. Identity.

**Done when.** The packaged app starts on a clean Mac with every native addon loaded, and the two-Mac test replicates.

**Checks.** Autobase's behaviour with no indexer online: [Autobase 7: writers' entries while no indexer is online](circles-autobase-confirmation.md).

## Phase 1 · Chain model and resolver

**In.** The chain type in `src/shared/types/inferenceChain.ts`. Pure functions in `src/main/services/inference/chain/`: resolve which chain applies (chat → project → app default), mark stale entries, cut at the privacy lock, and order the attempts the router makes (fallback triggers, session stickiness, context fit). Unit tests.

**Out.** Storage changes, IPC, UI, the router's HTTP side. Nothing calls the new code yet, so app behaviour doesn't change.

## Phase 2 · Router and chain UI

**In.**
- The router: loopback listener hardened as in 0027 §2, OpenAI-compatible `/v1/models` and `/v1/chat/completions`, the OpenRouter key in memory, `model` rewriting, the served-entry header, session stickiness by Hermes's affinity header.
- Pointing `llm-proxy`'s `chat` and `lightrag` routes at the router through `host.docker.internal`.
- Hermes settings: `model.context_length` from the chain, the stale-stream timeout for the slowest entry, a custom provider with `session_affinity_header`, and `fallback_providers` left empty.
- Storage: app default, project pin and chat override each hold a chain. Existing single slots migrate to one-entry chains.
- UI: a chain editor in Settings and on the project's Inference block, the chip's popover showing later entries, and the provenance line naming the entry that served.
- `docs/stack-contract.md` rows for `model.context_length`, `session_affinity_header` and the proxy's header forwarding, each with a `test:stack` case.

**Shipped so far.** The router, routing when the chain has more than one usable entry, Hermes sized for the chain, and a transcript mark when a fallback answers. The app default, a project pin and a chat override each hold fallbacks. With two providers a chain has at most one fallback, so each level has a switch: in Settings, in the project's Inference block, and in the chip's menu, where turning it on in a chat that inherits gives the chat its own override.

The live case for a request through `llm-proxy` to the router (`inferenceRouter.stack.test.ts`) passed against a running stack on 22 Nov 2026.

**After the stack's next 0.3.x tag.** Pin it, then push OpenRouter as the proxy's fallback behind the router when the chain ends with OpenRouter and no privacy lock cuts it (change request 0014 R1). Once the stack confirms R3 on a live stack, the router keys sessions by the root session id Hermes already sends, which lets chats on different chains run at the same time and puts each fallback mark on the right chat.

**Out.** The `peer` entry type (phase 4).

## Phase 3 · Circles

**In.** Identity and device keys, kept with `safeStorage`. Create a Circle, invite with `blind-pairing`, accept, remove, change role. Live presence. A Circles destination listing Circles and members.

**Out.** Shared models, Circle chats, a second device on one identity.

**Checks.** `bun run test:circles` runs three people on a HyperDHT testnet on 127.0.0.1 through create, invite, join, refused invites, member limits, promotion, removal and leaving, and a Circle with three admins through confirmation with all but one offline ([Autobase 7: writers' entries while no indexer is online](circles-autobase-confirmation.md)). The two-Mac check comes with the first release candidate.

## Phase 4 · Shared models

**In.**
- Provider side: publishing an offer, the gateway's narrow API and queue, availability and away mode with a power-save blocker, metering, and quotas.
- Consumer side: the `peer` entry type in the router, tunnelled over Protomux. An ordered chain editor, which replaces the fallback switches once a chain can hold more than two entries. A shared model as the app default, chosen in Settings or in setup's Model step (0036). Private and trusted settings for each provider. Approval for every side-effecting tool call in turns served by an untrusted provider.

## Phase 5 · Circle chats

**In.** Chat channels stored in the Circle's Autobase, unconfirmed marks until an admin indexes, and an explicit share action from a Hermes chat.

The [Circle chats spec](circle-chats-ux-study/spec.md) holds the phases, and [ADR 0042](adr/0042-circle-chats.md) the decisions: messages are operations at format 2, which also lets `member` records outlive their member and reserves a field for agents' messages, channels are Circle records, typing and read marks are peer signals, and each Circle is a place in the Workbench chat: switching to it makes the chat rail show only that Circle's channels and people, apart from Hermes chats. [ADR 0043](adr/0043-circles-live-in-the-chat.md) then retires the Circles destination: a Circle is managed from a Circle tab in the chat's inspector, starting and joining are sheets from the place switcher, and model sharing and trust move to the Inference destination. [ADR 0044](adr/0044-circle-calls.md) and the [Circle calls spec](circle-calls-ux-study/spec.md) add calls in channels and between two people, set up over peer signals and kept nowhere.

## Peer signals

Short messages between the members of a Circle that nothing keeps, for typing indicators and read marks in Circle chats. A Protomux `signal` channel runs alongside `inference` on each connection, so signals are ordered and need no Autobase operation. Main sends with `sendCircleSignal(circleKey, topic, payload, toIdentity?)` and listens with `onCircleSignal(topic, handler)`.

A connection belongs to a device, not a Circle, so each frame names its Circle. The receiver takes the sender's identity from the connection's device key and drops the frame unless that device is a current member of the Circle. Topics no listener has registered are dropped in the network process. Payloads are limited to 4 KB of JSON. Each peer may send 30 signals a second with bursts of 60, and receivers drop what goes past twice that. A member who is offline misses the signal.

Calls are the one renderer path ([ADR 0044](adr/0044-circle-calls.md) §1). The renderer sends with `circles:call-send` and hears `circles:call`, and only three topics cross: `call.state`, sent every 5 seconds by a device in a call (to the whole Circle for a channel's room, to the other person only for a call with one person), `call.part`, a piece of a compressed offer, answer or goodbye sent to one member, and `call.ring`, sent to one member's identity to ring them (`ring`, `cancel`, `answering`, `decline` or `busy`). Main cleans all three before relaying them, and passes the sending device with each call event, so the renderer can open a call's tunnel to that device. The renderer also opens a call's tunnel with `circles:call-tunnel`: a UDP port on `127.0.0.1` whose packets cross the Circles connection to that member.

## Circle records

Values kept in a Circle's Autobase for a feature, such as Circle settings, member profile fields and phase 5's channel settings. `setCircleRecord(circleKey, app, scope, key, value)` writes one, `deleteCircleRecord` removes it, `getCircleRecords(circleKey, app)` reads an app's records, and `onCircleRecord(app, handler)` reports changes. Main's code calls these directly, so there is no IPC.

A `circle` record is one value that only admins write. A `member` record is one value per member under the author's identity, and `remove-member` deletes them unless they were set with `keep` (format 2). An admin deletes a kept record of someone who is no longer a member by passing their `identity` to `deleteCircleRecord`. `app` and `key` match `[a-z0-9][a-z0-9._-]{0,63}`, and a value is JSON up to 16 KB. `apply` checks shape, size and author and never reads the value, so a reader validates it. A device replicates every record, including apps it doesn't listen to.

Each record has `confirmed`, and a change event fires when that flips. Listeners also get every record of a Circle as it opens. Until a record is confirmed it can be undone or reordered, and two admins writing one key resolve to whichever Autobase orders last.

## Shared services

A member shares a service, for now their local Twenty, as [ADR 0048](adr/0048-sharing-a-service-with-a-circle.md) sets out. The offer is a `member` record of app `services`, keyed by the service's id (`twenty.main` for the local workspace), whose value `parseServiceOffer` (`packages/circles/src/shared/serviceOffers.ts`) checks: `kind`, `name`, `levels` (`read`, or `read` and `write`), `available` and `away`. Grants are never in the log. Main keeps each member's keys encrypted with `safeStorage` (`sharedServices.ts`), and hands them with each service's address to the network process with the `service-sharing` request, which replaces what it had. Taking access away stops the gateway first and revokes the keys in Twenty after; a revoke that fails is retried when Circles next start.

Calls travel on a `service` channel (`boundary/service/1`) beside `inference`, built on the same request-and-reply link (`gatewayLink.ts`). `requestService(circleKey, provider, request)` on the network asks a member's gateway; the gateway (`serviceGateway.ts`) answers only `POST /mcp`, only from a current member's device, and only for a member granted the level asked, and refuses while the offer's `available` is false.

## Circle chat

Channels and messages of a Circle at format 2, read from its view. Main calls `listCircleChannels(circleKey)`, `getCircleMessages(circleKey, channel, { before, limit })`, `postCircleMessage`, `editCircleMessage` and `deleteCircleMessage`, and listens with `onCircleMessage(handler)` and `onCircleMessageChange(handler)`. The renderer has the same over `circles:chat-*` IPC, and the `circles:chat-event` broadcast carries one channel's added, changed and gone messages per update.

Every Circle has `general`, shown as **General**. Any other channel is a `circle` record of app `chat` whose value is `{ name }`, so only admins add, rename and remove channels, with `addCircleChannel`, `renameCircleChannel` and `removeCircleChannel`. A new channel's id is its name in lowercase with a random ending, so a name a removed channel used starts empty. Names are up to 80 characters and unique in a Circle, ignoring case. General can be renamed but not removed. Removing a channel deletes its record: it disappears for everyone and its messages stay in the log. `circles:chat-channels` tells the renderer when a Circle's channel records change. A message is named by its `author` and `id`. Its position can change until it is confirmed, so `before` takes an `author` and `id`, never a position.

A read returns the newest 50 messages by default, or those before `before`, at most 200, oldest first. `onCircleMessage` fires once per message per launch, the first time this device sees it after its Circle opened, so history already there doesn't fire and messages caught up after being offline do. `onCircleMessageChange` reports edits, deletes and confirmation, and a message that was shown unconfirmed and disappeared when its order settled, for example because its author's removal was ordered first.

Typing and read marks are peer signals on `chat.typing` (`{ channel }`) and `chat.read` (`{ channel, author, id }`). Main sends a channel's typing at most once every 3 seconds and its reads at most once a second, keeping the newest read for the end of that second, and drops marks of the wrong shape before the renderer gets them on `circles:chat-presence`. The renderer shows someone as typing until 6 seconds after their last mark, and a member as having seen the newest message when their last read names it.

`CircleThread` takes `compact` for a narrow dock: with `channels` and `onOpenChannel` its header has a channel picker instead of `headerEnd`, message actions sit behind a **…** button, the composer's hint is left out and the composer grows to five lines before it scrolls. `bun run check:circle-compact` renders it at 320px in headless Chromium in both themes and fails if anything scrolls sideways.

A Hermes chat message's **More** menu has **Share to Circle…** for prompts and replies while the user is in a Circle. The sheet posts only the text in its box, with `shared` set to the role and, for a reply, the model the chat's chip showed. Main passes `shared` on, and the network checks its shape as `apply` does. The last Circle and channel shared to are kept in the window's storage and picked first next time.

Each device keeps the newest message read in each channel in its own Circles store, never in the Circle. Unread counts are the messages after that position. When the read message is gone they count messages after its time, which can be off by a few. Posting marks the channel read up to the new message.

## Camera and microphone

The app's page may use the camera and microphone through `getUserMedia`, for calls between Circle members or any other feature that needs them. A call's setup messages can go over peer signals, and the media itself goes between the two devices over WebRTC. Members behind restrictive NATs would need a TURN relay, which doesn't exist yet.

The default session's permission handlers in `src/main/services/media.ts` grant `media` only to the app's own top-level page (the packaged `index.html`, or the dev server's origin), and only for audio, video or both. Other pages and frames are refused, and so is every other permission except clipboard writes. macOS then asks the user once per device. `window.electronAPI.media.getAccess()` reports the OS's answer for each device without prompting, and `requestAccess('camera' | 'microphone')` shows the prompt if it hasn't been answered and returns the status. After a denial only System Settings can change it.

A signed build needs `NSCameraUsageDescription` and `NSMicrophoneUsageDescription` in its Info.plist (set in `forge.config.ts`) and the `com.apple.security.device.camera` and `com.apple.security.device.audio-input` entitlements (in `build/entitlements.mac.plist`). [The media access checklist](testing/media-access.md) covers a signed build.

## Changing Circle operations

[ADR 0038](adr/0038-changing-circle-operations.md) sets the rule: a Circle has a format, what an operation does at a format never changes, and only an admin can move a Circle to a later format. Read it before adding an operation.

## Acceptance criteria

### Chains (0033)

- [x] **1.** Resolve takes the first level that has a chain (chat, then project, then app default) and does not merge levels.
- [x] **2.** A disconnected slot, a left Circle or a withdrawn offer marks its entry stale, and attempts skip it.
- [x] **3.** In a privacy-locked project the chain stops at the first entry that is not private, at every level: chat override, project pin and app default, with or without fallbacks. A chain with no private entry refuses the send. (Chat sends only; 0033's consequences list what the lock doesn't cover.)
- [x] **4.** A shared model counts as private only when its provider is marked private, and then it serves a private project.
- [x] **5.** A session that a later entry served starts its next request at that entry. A new turn starts from the top.
- [x] **6.** An entry whose context is smaller than the request is skipped.
- [x] **7.** Unreachable, 429, 5xx and a header timeout move to the next entry. A reply that has started streaming never moves.
- [x] **8.** The chat's provenance line names the entry that served, with the person and Circle for a shared model.
- [x] **9.** A one-entry chain keeps the Retry-or-OpenRouter stop of 0016 §4.
- [x] **10.** Changing a chain does not restart Hermes unless the model name or context length Hermes sees changes.

### Circles (0032)

- [x] **11.** An invite completes only while an admin is online, and an expired or revoked invite is refused.
- [ ] **12.** A removed member's device gets no new data, and the remove dialog says history they hold stays with them. (The dialog says so, and peers stop replicating with the removed device. A removed member who shares another Circle with a peer, or who makes a new device key, can still fetch the Circle's blocks: see ADR 0032 §6.)
- [ ] **13.** Entries written while no admin is online show as unconfirmed until one is.

The last admin can't leave while others remain. A member can leave while no admin is online: the removal is only in their own log until an admin's device receives it, so their device keeps the Circle open, out of their list and across restarts, until an admin's device confirms it or sends the removal notice. Then it closes the Circle and forgets its key, and the admin's device shows a notification that they left. A Circle's only member deletes it instead: their device closes it, purges the cores Autobase lists and forgets its key. Nothing goes in the log, because no other peer is a member. Older view cores aren't listed, so they stay on disk, encrypted, with the key gone. The [lifecycle check](testing/circle-lifecycle.md) covers leaving, joining again, removal, roles and deleting.

### Shared models (0034)

- [ ] **14.** The gateway refuses any path other than `GET /v1/models` and `POST /v1/chat/completions`, and any model not in the offer.
- [ ] **15.** A turn served by an untrusted provider asks for approval on every side-effecting tool call.
- [x] **16.** Over quota, the gateway answers 429 before any reply bytes, and the consumer's router falls back.
- [x] **17.** Usage counts never appear in the Circle's log.

### A shared model as the app default (0036)

- [x] **18.** With no provider connected, a member can pick a shared model in Settings, or in setup's Model step, and setup finishes.
- [x] **19.** A chain that starts with a shared model routes, with one entry or more, and Hermes takes `model.context_length` from the offer.
- [x] **20.** With nothing else to answer, a provider who is offline, paused, untrusted or no longer offering the model stops the send, and the chat says which.
- [x] **21.** The model can't be picked until its provider is Trusted. In a privacy-locked project, it serves only if the provider is marked Private.
- [x] **22.** The chip, Settings and the project rail name the shared model.
- [ ] **23.** A two-Mac test: [shared model as the app default](testing/shared-model-default.md).

## Change requests to the stack

These are things that would help anyone running the stack, not only Boundary. Each one lists the Boundary fallback that ships until it lands.

- [0015](change-requests/0015-untrusted-reply-approvals.md): Hermes asks before every side-effecting tool call in a reply that carries a header, which Boundary's router would add to replies from untrusted providers. Until then, an untrusted provider's models don't serve; the chain editor and Circles screen say so.
- [0014](change-requests/0014-proxy-fallback-upstream.md): a fallback upstream for each `llm-proxy` route (R1) and a header naming the upstream that served (R2), both done for the next 0.3.x tag. R3 needs no patch: Hermes already sends the conversation's root session id through the providers entry Boundary writes; two live checks are pending on the stack's side.
