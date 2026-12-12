# 0033 · Cron fires skipped by a gate leave empty sessions

**Serves:** The chat list in Boundary.
**Status:** R1–R2 released in v0.3.19 and wired in Boundary

## Background

Read in the `nousresearch/hermes-agent:v0.23.1` image. A cron job whose job is not `no_agent` runs through `cron/scheduler_authority.py` `run_canonical_job`, which calls the gateway's `submit` (`gateway/session_cron.py`). `submit` commits a local session (`commit_local_session`) with `source: "cron"` before `run_job` starts. `run_job` then calls `_prepare_job_prompt`, which returns early when the monitor gate finds the output unchanged (`_apply_monitor_gate`), when a wake-gate script answers `wakeAgent: false`, or for an empty payload. Those returns come before the `try` whose `finally` calls `_finalize_cron_session`, the only place a cron session gets its title and `end_session`.

So every gated fire leaves a row with no title, no messages, no API calls and no end time. A job with a `monitor_url` every 15 minutes makes about 96 a day; one local stack had 998 of them. `startup_orphan_reap` ends them at the next restart but leaves them untitled. `session.list` returns them, while it leaves out empty sessions of other sources.

A person who opens one sees an empty chat. Typing into it ran a normal turn: `session.resume` gave a live session and `prompt.submit` answered, so the person's chat became a cron session.

> **Stack reply:** R1 and R2 accepted, delivered as one overlay on the pinned Hermes (v0.23.2 on the stack's main, unreleased; the background was read in v0.23.1 and the same code paths are there). Two corrections: more early exits leave an empty session than the three named (a corrupt config, a prompt the injection scanner blocks, a script with no output and a refused setup do too), and the overlay covers all of them; and `session.list` has no filter for empty sessions, since other sources write no row until the first message, so a cron row is the only empty one a client sees.

## R1 · No session for a fire the gates skip (Wanted)

**Why:** each skipped fire adds an empty chat to every client's list.

**Ask:** run the monitor, wake and payload gates before `submit` commits the session, or have a gated fire finalize its session as hidden or delete it. Either way `session.list` stops returning it.

**Acceptance:** a `monitor_url` job whose output does not change fires 3 times and adds no row to `session.list`; a fire whose output changed lists one titled session.

**Boundary fallback:** `listSessions` leaves out rows with `source: "cron"` and `message_count: 0`.

> **Stack reply (delivered, unreleased):** the second option: a gated fire's session is settled after the fire. When a fire never reached the agent and its session has no messages, the session gets the title a finished run gets (`<job name> · Nov 22 14:15`), `hidden: true` and `end_reason: "cron_skipped"`. The default `session.list` leaves it out; `include_hidden: true` still lists it and it stays resumable. It isn't deleted, because the scheduler still polls the fire's admission at that point. A fire that reached the agent is untouched. Sessions left by gated fires before this change aren't migrated: a restart ends them and they stay empty, and the dashboard's **Delete empty** button (`DELETE /api/sessions/empty`) removes them along with every other ended session with no messages. The `listSessions` filter can stay until a tag with this is pinned.

## R2 · A cron session refuses a person's turn (Wanted)

**Why:** `gateway.errors.cron_session_read_only` exists for this, but the resume path skips it.

**Ask:** `prompt.submit` on a session whose source is `cron` answers with that error, whichever path made the session live.

**Acceptance:** `session.resume` on a cron session, then `prompt.submit`, returns the read-only error and stores no message.

**Boundary fallback:** none beyond R1's filter, which keeps empty cron sessions out of reach. A cron session that ran its agent can still be opened and typed into.

> **Stack reply (delivered, unreleased):** `session.resume` on a stored session whose `source` is `cron` marks the live session, and `prompt.submit` on it answers RPC error `4087` before anything is written. The message is Hermes's `gateway.errors.cron_session_read_only` text in the profile's language, and `data.error_surface` is `{"layer": "gateway", "code": "cron_session_read_only", "retryable": false}`. Only `prompt.submit` is refused; other methods that start a turn, such as slash commands, are not. Upstream has an open request to allow replies in cron sessions; if Hermes adopts it, the stack will drop the refusal and say so first. The stack's image test covers three unchanged `monitor_url` fires adding no row, a changed fire listing one titled session, and resume then submit returning 4087 with no message stored.

> **Boundary:** wired. A chat whose listed source is `cron` shows a locked composer that says a scheduled job wrote it and to start a new chat (`composerGate`, block `cron`). A send that still reaches Hermes and gets `4087`, or the `cron_session_read_only` surface, shows the same text and keeps no failed send, since a retry would be refused again. The `listSessions` filter for empty cron rows stays for sessions left by fires before v0.3.19.
