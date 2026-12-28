# 0065 · Terminal approvals: ask about a reply's commands together in Boundary's sessions

**Serves:** approval cards in chat ([stack contract](../stack-contract.md), terminal approvals).
**Status:** Sent; no stack reply yet

## Background

Read in the Hermes v1.0.0 container of stack v0.3.25, overlays applied: `agent/terminal_approval_batch.py`, `agent/tool_executor.py` (`execute_tool_calls_sequential`), `approval/gateway_wait.py` (`_await_gateway_decision`), `tui_gateway/server.py` (`_set_session_context`) and `tui_gateway/agent_factory.py` (`_gui_surface_toolsets`).

When a reply holds two or more `terminal` calls in a row, Hermes can publish their approval requests together. The commands still run one at a time, in order. `terminal_approval_batch` does this only when `HERMES_SESSION_SOURCE` is `desktop`. That value is the `source` the session was created with, and Boundary's is `boundary`.

So in a Boundary chat the second request appears only after the first command has been approved and has finished. If the first takes ten minutes, the person has to come back after ten minutes to approve the second, or it expires after `approvals.timeout` (300 s by default) and doesn't run. On a run with two such commands, stopped while the first was waiting, Hermes logged `skipping 1 remaining tool call(s)` and the second was never asked about.

Boundary can't create its sessions as `desktop` to get this. `desktop` also adds the `desktop_ui` and `catalog` toolsets, which are for Hermes's own app, and Boundary uses `boundary` to tell its own chats apart.

## R1 · Let a session source other than `desktop` have its terminal approvals batched

**Why:** a person can answer for every command in a reply in one visit, and sees the later commands before approving the first.

**Ask:** `terminal_approval_batch` also batches for sessions whose source is `boundary`. Sources that aren't named keep today's behaviour, since a client that can show only one request at a time shouldn't get several.

One way is an overlay on the source check that reads a list, with the stack setting it to `desktop,boundary`:

```python
# HERMES_APPROVAL_BATCH_SOURCES: comma-separated session sources; unset means desktop only.
sources = {s.strip() for s in os.environ.get("HERMES_APPROVAL_BATCH_SOURCES", "desktop").split(",")}
if (len(calls) < 2 or get_session_env("HERMES_SESSION_SOURCE") not in sources
```

The variable is new and the name is only a suggestion. A capability the client declares would suit upstream better, but it would have to be kept with the session, because a turn can outlive the connection that started it. The edit hasn't been run.

Nothing else in the batch code needs to change for Boundary. These follow from it as it is, and Boundary accepts them:

- Each request's time limit starts when it is published, so all of them have to be answered within the same 300 s.
- After a command fails or is denied, Hermes asks again about the later ones, even if they were already approved.
- Answering the first with "for this session" or "always" doesn't withdraw a later request already on screen for the same kind of command.

**Acceptance**, in a session created with `source: "boundary"`, for a reply with two `terminal` calls that each need approval:

- Two `approval` requests with different `request_id`s arrive before either is answered, and `approval.pending` lists both.
- Approving the second first runs nothing until the first is answered. The commands then run in the reply's order.
- With both approved and the first succeeding, the second runs with no further request.
- With the second already approved, and the first then denied, or approved and failing, the second is asked about again before it runs.
- `session.interrupt` while both wait clears both, and neither command runs.
- A session with a source that isn't named still gets one request at a time.
- A `boundary` session's toolsets are the same as before.

**Boundary fallback:** none needed. Boundary shows each request as it comes. It already keeps several for one chat, shows them one card at a time with a count (`1 / 2`), answers each by its `request_id`, and clears them all on Stop. Unit tests cover the count and clearing two on Stop; answering two real terminal requests from one reply hasn't been tried. When R1 ships, Boundary updates the terminal approval row in its stack contract and the `stop-settles` test package, which now expects one request at a time.

**Priority:** Later. Approvals work without it.
