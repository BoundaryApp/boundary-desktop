# Coding task progress build plan

- Date: 2026-10-27
- Status: Phases 1 and 2 built, Phase 3 not started
- Change request: [0013](change-requests/0013-coding-task-sessions.md)
- Related: [ADR 0028](adr/0028-coding-folders.md) (coding folders), [task activity spec](kanban-activity-ux-study/spec.md)

## Progress

| Phase | Status | Depends on |
|---|---|---|
| 1. Follow a task's session | Built | OpenCode 2.x (stack v0.3.23 or later) |
| 2. The progress panel in the chat | Built; the check with a real coding task is still to do | Phase 1 |
| 3. Reopened chats and board tasks | Not started | Phase 2; change request 0005 R1 for board tasks |

## Goal

While Hermes waits on a coding task, the chat shows what OpenCode is doing: how long it has run, when it last did something, the step it is on, and its text as it writes. A user who has waited eight minutes can tell a working task from a stuck one without opening the OpenCode WebUI.

## What the user sees today

Hermes calls `coding_start_task`, then `coding_wait_for_task`, which blocks for up to 600 s per call and returns only when the task ends or the wait times out. The chat shows the tool card for `coding_wait_for_task` and nothing else. `opencode-mcp` keeps a 500-character `progress` snapshot, but Hermes sees it only in the final result.

## How it fits together

```
Hermes gateway (/api/ws)                       OpenCode (loopback port, basic auth)
  tool.complete coding_start_task  ──► task_id
  tool.start coding_wait_for_task  ──► task_id
                                     │
                     find session    ├─► GET /api/session?parentID=null&order=desc&limit=50
                                     │     (or session_id from the result once 0013 R1 lands)
                     follow          ├─► GET /api/event   (one stream, filtered by sessionID)
                     backfill        └─► GET /api/session/{id}/message, /permission, /form, for the session and its children
                                             │
main: openCodeTaskWatch  ──► 'hermes-chat:coding-progress' ──► renderer: progress panel under the ToolCard
```

## OpenCode API (confirmed in 2.5.1)

Checked against the `/openapi.json` served by the running 2.5.1 container and the `v2.5.1` source. The plan was first written for 1.17.6, whose paths and events are different. On 1.x there is no panel.

- **`GET /api/event`** is a server-sent event stream for every session. Each event is `{ id, type, created, data }`. It sends `server.connected` first and a heartbeat comment every 15 s. It doesn't replay: a subscriber gets only events published after it connects. `types`, repeated, limits it to those types, and an unknown one is answered 400.
- **Steps.** `session.tool.input.started` carries the tool's `name` and `session.tool.called` its `input`, both with the call's `id`. `session.tool.success` or `session.tool.failed` ends it.
- **Text.** `session.text.delta` streams a block, and `session.text.ended` carries the whole block.
- **Retry.** `session.retry.scheduled` carries the provider's error. The next step or text ends the wait.
- **Waiting on the user.** `permission.asked` and `form.created`, each ended by its reply. The stack's OpenCode config allows every permission for headless use, so a delegated session shouldn't stop on them. Boundary shows them in case a local config differs.
- **Subagents** run in child sessions, and the parent session can go idle while they do. A child's events count as the task's activity, and its running tool shows as the step.
- **Lookup and backfill.** `opencode-mcp` puts `hermes-delegate-<task_id[:8]>` in the session's `metadata.title`. OpenCode writes the session's own title, and `search` matches only that, so Boundary lists the newest root sessions and compares the metadata. `GET /api/session/{id}/message` with `order=desc` gives the newest messages first.

## Phases

Each phase lands as its own commits and passes `bun run test` and the type check before the next starts. Each phase ends with a short checklist for in-app testing.

### Phase 1: follow a task's session (main process only)

1. **Session finder.** `coding/openCodeSessions.ts` takes the `session_id` from a `coding_continue_task` or (after 0013 R1) `coding_start_task` result, or otherwise compares the metadata as above, for up to 15 s, because `opencode-mcp` creates the session after `coding_start_task` returns. More than one match, or none, means no panel.
2. **One event stream.** `coding/openCodeEvents.ts` keeps the stream open while at least one task is followed. It drops events for other sessions before parsing them. It redials after 1, 2, 4, 8, 16 and then every 30 s, and treats 40 s of silence as a dropped stream. A refusal, or an answer that isn't an event stream, ends it.
3. **Task state.** `coding/openCodeTaskState.ts` keeps the last activity, the current step, a wait or a retry, and the last 4 KB of text. After each connect `coding/openCodeTaskWatch.ts` reads the session and its subagents' again and then applies the events that arrived meanwhile.
4. **Wire it to turns.** `coding/codingTurnProgress.ts` starts a watch when `coding_start_task` or `coding_continue_task` returns, or when `coding_wait_for_task` names a task from an earlier turn. It sends `hermes-chat:coding-progress` at most every 500 ms. A watch ends when a tool result says the task completed or failed, or when the turn ends. The session going idle doesn't end it.
5. **Stop.** `coding/codingTurnStop.ts` stops the tasks a stopped turn started or continued. A task the turn only waited on keeps running. `coding/openCodeTaskStop.ts` interrupts the task's session and its subagents and ends the commands they left in the background, until nothing of the task runs, for up to 30 s. The chat doesn't wait for it.

### Phase 2: the progress panel in the chat

1. While a coding tool runs, `ToolCard` (ToolCards.tsx) shows a panel under it:
   - **First line:** `OpenCode · Working · 6m · last activity 4s ago · now: shell npm test`. The elapsed time is the task's, across several waits.
   - **Waiting:** "waiting for permission", "waiting for an answer" or "retrying: <message>" in place of the current step.
   - **Text:** a collapsed **Output** disclosure with the streamed text, which follows the end while open.
   - **Link:** an **Open in OpenCode** link to the session in the OpenCode WebUI, in the system browser. A press opens a one-time page that Boundary serves on `127.0.0.1`. The page signs the browser in with OpenCode's pairing code if it isn't signed in, then redirects to the session. It answers one request and closes after a minute without one.
2. "Last activity" turns amber after 3 minutes without an event, the same threshold as the task activity strip.
3. When the task ends, the panel collapses to one line: duration and the last step. A wait that runs out while the task still works leaves the panel running. The panel goes with the turn's tool cards when the reply is done.
4. While a tool runs before any text, the turn stays on the tool rather than going back to **Preparing**, which clears its tool cards.
5. The panel shows only for turns this window started. A chat reopened mid-task has no `tool.start` to start from, and gets the panel in Phase 3.

### Phase 3: reopened chats and board tasks

1. **Reopened chats.** When a chat opens with a running turn whose last tool is a coding tool (`runningTurnToolNames`), find the running sessions in `GET /api/session/active` whose `metadata.title` starts with `hermes-delegate-` and follow one if exactly one matches the turn's directory.
2. **Board tasks.** A board worker's turns run in the worker container, so Boundary sees no `tool.start` for them. Once change request 0005 R1 reports the current tool in heartbeats, the task page shows the same panel for a task whose current tool is a coding tool, found the same way.

## Privacy and logging

The panel shows the user their own OpenCode session, the same content the OpenCode WebUI shows them. The debug log gets metadata only: task id, session id, tool name and status, and whether **Open in OpenCode** had to sign the browser in. No text, tool input or output, and no pairing code, cookie or address of the one-time page. Fixtures are synthetic.

## Stack contract

[stack-contract.md](stack-contract.md) has rows for the event stream, the session reads, the web UI address, the pairing calls, `opencode-mcp`'s task results and Hermes's `tool.complete` result. The `test:stack` case `openCodeEvents.stack.test.ts` checks that the stream accepts the event types and that `/openapi.json` still has the fields. Following a real task needs a model call and writes a session into OpenCode, so it stays a manual flow: start a coding task in a chat and watch the panel.

## Dependencies

- **OpenCode 2.x.** The stack pins 2.5.1 from v0.3.23. Anything that doesn't parse as described above means no panel.
- **Change request 0013 R1** replaces the metadata search. Phase 1 doesn't wait for it.
