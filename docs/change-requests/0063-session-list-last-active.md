# 0063 · `session.list`: the last-activity time on each row

**Serves:** Boundary's chat list, which sorts the built-in agent's and other agents' chats by last use ([stack contract](../stack-contract.md), `session.list`).
**Status:** Sent; no stack reply yet

## Background

Checked in Hermes v0.23.6 and v1.0.0 (stack v0.3.25 pins v1.0.0): `tui_gateway/methods_session.py` `_listing_rows`, `_session_row_summary`, the `session.list` handler and `_session_list_by_title`; `tui_gateway/contracts/sessions.py` `SessionListRow`; `persistence/sqlite/conversation/_store/sql_common.py` `_sql_freshest_of`. In the stack: `compose/client-gateway/client_gateway/hermes/backend.py` `list_sessions`.

`session.list` orders its rows by last activity: the later of `last_activity_at` and the newest message's time, else `started_at`. `_listing_rows` returns row dicts that hold that time as `last_active`, and `_session_row_summary` leaves it out. A client gets the order and `started_at`, so it can't show when a chat was last used, or merge the list by time with another profile's or with chats of its own.

The stack's client gateway has the same gap. `list_sessions` sets `updatedAt` from `row.get("last_active") or row.get("started_at")`, and `last_active` is never there, so an ACP client gets the time the chat started.

## R1 · `last_active` on `session.list` rows

**Why:** a chat started last month and used this morning in Telegram or the CLI should sort with this morning's chats.

**Ask:** each `session.list` row carries `last_active`, in epoch seconds like `started_at`: the value the listing is ordered by, or `null` when Hermes has none. It takes two edits, as an overlay on the pinned Hermes or upstream:

- `_session_row_summary` adds `"last_active": tip_row.get("last_active")`.
- `SessionListRow` adds `last_active: float | None = None`. The model forbids extra fields, so without this Hermes logs `result of 'session.list' violates its wire contract` (the rows are still sent).

A lookup with `title` builds its row from the session record, which has no `last_active`, so the first edit gives `null` there. `persistence.sessions.last_active(<tip id>)` has the value. Boundary doesn't need it on that path.

Tried with both edits on made-up sessions in throwaway v0.23.6 and v1.0.0 containers: three sessions started a minute apart, the oldest with a message 30 minutes later. The oldest was listed first with that message's time, the other two with their own, and nothing was logged. Compressed chats weren't tried.

**Acceptance:** with sessions A, B and C started in that order and a later message in A, `session.list` returns A first, its `last_active` is that message's time, and `last_active` never increases down the list. A compressed chat's row has the time of its newest part. No contract warning is logged. The client gateway's `session/list` gives A an `updatedAt` of the later message.

**Boundary fallback:** Boundary dates a chat by the latest of three times: a lower bound from the row order (no earlier than any chat listed below it), WebUI's `last_message_at`, and Boundary's own last send. A chat used only outside Boundary and WebUI gets the lower bound alone, so it can sort below chats from another profile that were used before it. `listSessions` (hermesGatewaySession.ts) already reads `last_active` when a row has it, so Boundary needs no change when R1 ships. The lower bound stays for older stacks.

**Priority:** Wanted.
