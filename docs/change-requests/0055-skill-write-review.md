# 0055 · Skill-write review for an app client

**Serves:** [ADR 0075](../adr/0075-agent-souls-and-the-app-rules-skill.md) (the app rules skill) and the public issue "Review a skill before the agent saves it".
**Status:** R3 released in v0.3.22 ([#64](https://github.com/kaxline/sovereign-agent-stack/issues/64)); R1 and R2 accepted as an upstream Hermes request, not built

## Background

Checked against Hermes v0.23.2 (`nousresearch/hermes-agent:v0.23.2`, read-only, `docker exec` and `grep` under `/opt/hermes`).

`skill_manage` (`tools/skill_manager_tool.py`) is in `_HERMES_CORE_TOOLS` (`toolsets.py`), so a chat agent can create, patch and delete skills in its profile. A saved skill is listed in every later session's `<available_skills>` block (`build_skills_system_prompt`, `agent/prompt_builder.py`), so a write from a turn that read untrusted content keeps affecting later chats. On the stack's profiles `skills.write_approval` is off, so writes happen at once.

With `skills.write_approval: true`, `_run_write_gate` stages every skill write as `$HERMES_HOME/pending/skills/<id>.json` and the tool returns `{"staged": true, "pending_id": …, "gist": …}` (`evaluate_gate`, `tools/write_approval.py`). The only review surface is the `/skills pending | diff <id> | approve <id> | reject <id>` command, which `command.dispatch` answers on the TUI gateway (`_cmd_skills`, `tui_gateway/methods_tools.py`) with text written for a person.

Boundary plans to turn `skills.write_approval` on for chat profiles and show each staged write as a card with the skill's full text and files, plus **Save** and **Don't save**.

## R1 · List and resolve pending skill writes as data

**Why:** the card needs the skill name, the action and each file's full text, and must resolve one write by id. Parsing the `/skills` command's text would tie Boundary to its wording and formatting.

**Ask:** gateway methods `skills.pending.list` (per write: id, skill name, action, origin, created time, and the files it writes with their full text) and `skills.pending.resolve` (`id`, `approve | reject`), scoped to the session's profile the way `_cmd_skills` is, returning JSON. `resolve` reports whether the write was applied, rejected or no longer pending.

**Acceptance:** on a profile with `skills.write_approval: true`, a `skill_manage` create staged in session A appears in `skills.pending.list` for A with the full `SKILL.md`; `resolve approve` creates the skill and `skills_list` shows it; `resolve reject` removes the pending record and creates nothing; resolving the same id again reports it is no longer pending.

**Boundary fallback:** build the card from the `skill_manage` call's own arguments as they arrive in the stream, and resolve with `/skills approve <id>` or `/skills reject <id>` through `command.dispatch`, reading only whether the reply reports success.

> **Stack reply (accepted as an upstream request, not built):** a new gateway module of about 100–130 lines, more than the stack patches itself, so it goes upstream (drafted, not filed). Use the fallback. In v0.23.6 the review commands are answered by `_cmd_skills` (`tui_gateway/methods_tools.py`) through `hermes_cli/write_approval_commands.py`, and the gate moved to `approval/write_approval.py` (it was `tools/write_approval.py` in v0.23.2).

**Priority:** Wanted.

## R2 · An event when a skill write is staged

**Why:** a staged write the client didn't see arrive (written while the app was closed, from another client, or before a restart) would otherwise wait unseen.

**Ask:** a gateway event when a skill write is staged, with its pending id and the session id that staged it. `skills.pending.list` from R1 covers start-up.

**Acceptance:** a client subscribed to session A receives the event when a write is staged in A, with an id that `skills.pending.list` returns.

**Boundary fallback:** cards show only for writes seen in the stream. Writes left pending stay until the next `/skills pending` review.

> **Stack reply:** included in the same upstream draft as an optional part of R1. Not built.

**Priority:** Later.

## R3 · No `skill_manage` where nobody can review

**Why:** with `skills.write_approval` on, a write from a session with nobody at it is staged and never reviewed.

**Ask:** when `skills.write_approval` is on, leave `skill_manage` out of sessions with no review surface, as `_slash_review_surface` (`tools/write_approval.py`) already defines them: `api_server` and webhook platforms, cron (`HERMES_CRON_SESSION`) and kanban (`HERMES_KANBAN_TASK`). `skills_list` and `skill_view` stay.

**Acceptance:** with the gate on, a cron run's tool list has no `skill_manage`; an interactive chat on the same profile still has it.

**Boundary fallback:** Boundary turns the gate on for chat profiles only and leaves `browser` and `api-server` as they are.

> **Stack reply (accepted and built as the overlay `patch-skill-write-surface.py`, landed as `dfbb78e`, released in v0.3.22, [#64](https://github.com/kaxline/sovereign-agent-stack/issues/64)):** with `skills.write_approval` on, `skill_manage` gets a check that leaves it out wherever `_slash_review_surface` (`approval/write_approval.py` in v0.23.6) says nobody can review: cron runs, kanban tasks, and the `api_server` and webhook platforms. `skills_list` and `skill_view` stay; with the gate off nothing changes. `scripts/test-skill-write-surface.py --image` checks a cron fire (no `skill_manage`) and an interactive turn on the same profile (keeps it) with a stub model. Not checked: kanban, `api_server`, webhooks, a running stack, Boundary's client. A profile that serves both Boundary chats and `api_server` loses `skill_manage` on its `api_server` sessions once the gate is on there.

**Priority:** Wanted.
