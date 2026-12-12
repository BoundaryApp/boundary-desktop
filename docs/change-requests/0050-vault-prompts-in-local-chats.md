# 0050 · `create_login` and `capture_secret` report `prompt_unavailable` in a Boundary chat

**Serves:** agent sign-up for model providers ([provider sign-up spec](../provider-signup-ux-study/spec.md)); follows [CR 0024](0024-browser-sign-up.md).
**Status:** R1–R2 released in v0.3.20 · Boundary keeps **Paste a key** until the in-app Connect check passes on v0.3.20

## Background

Checked on an install running stack v0.3.19 and Hermes v0.23.2, with Boundary's agent browser on.

In two Boundary chats on 2026-12-02 the agent opened a sign-up form, typed the identifier the user gave, and called `browser_vault(action="create_login")`. Both calls returned `prompt_unavailable` ("This session cannot ask the user to approve a new login"). One chat was a provider sign-up Boundary started; the other was an ordinary chat on the stack's practice site, `practice.expandtesting.com/register`. Boundary received no `vault.create_login` server request in either, so Hermes refused before asking the viewer. Boundary sends every chat turn with `prompt.submit` on the gateway socket (the dashboard's `/api/ws`) and answers `vault.create_login` and `vault.capture_secret` with cards.

What was checked, read-only:

- `compose/hermes/vault_create_login.py` returns `prompt_unavailable` when `PROMPT_SLOT.get()` is `None` or `can_prompt(can_prompt_here, prompt)` is false. `vault_capture_secret.py` makes the same check, so a `viewer` capture would fail the same way.
- The container log shows `[patch-vault-create-login] already applied (vault prompt slots)` and the same for `capture-secret` on every start, and no `vault prompt slot for … failed` warning. The anchors in `PROMPT_SCOPE_EDITS` are present in the image's `gateway/session_vault_prompt.py` (lines 71 and 78).
- `vault_prompt_scope` installs the slots only when `local_viewer_turn(turn)` is true (`gateway/run_turn_progress.py`): the turn has an `_approval_owner` and its source platform is `Platform.LOCAL`, or it is a detached route. Otherwise it installs only the one-time-code card.
- `can_prompt_here` (`agent/vault_backends/unlock.py`) is false when `_no_user_can_answer()` is true: single-query, cron or an unattended platform.
- The slots are ContextVars. `propagate_context_to_thread` copies the context into tool workers, but a worker started another way would see `None`.

Reading the source doesn't show which of these fails for a gateway `prompt.submit` turn. The stack's own checks (`scripts/test-vault-create-login.py`, the tool-calling eval) cover only the `prompt_unavailable` path, so the approve path has not run against a live viewer.

> **Stack reply (unreleased):** none of the checks above was the cause. Boundary's `/api/ws` is the dashboard on port 9119, a separate process from the gateway runner, so its socket has no session authority. A `prompt.submit` there runs in `tui_gateway`'s own turn loop (`tui_gateway/prompt_turn.py`), which sets Hermes's own vault prompts (unlock, save login, one-time code) in `tui_gateway/agent_callbacks.py` `_wire_callbacks` at the start of each turn. The stack's overlays installed the `create_login` and `capture_secret` prompts only in `gateway/session_vault_prompt.py` `vault_prompt_scope`, which that loop never calls, so the slot was empty and the action refused before asking anyone. The patch log was right: the patch applied, in a place Boundary's turns never reach.

## R1 · Ask the viewer in a local gateway chat

**Why:** without it the agent can't create a login or hand a key to Boundary, so the `browser-signup` skill stops at the password step in every Boundary chat.

**Ask:** make a `prompt.submit` turn from a gateway client get the `create_login` and `capture_secret` prompts, so `vault.create_login` and `vault.capture_secret` reach the client.

**Acceptance:** a gateway client that sends `prompt.submit` on a session and answers server requests gets `vault.create_login` when the agent calls `create_login` on the practice site, and `vault.capture_secret` for a `capture_secret` call. A test drives this through the gateway, not only by calling the action with a slot set by hand.

**Boundary fallback:** the person creates the account in their own browser and uses **Paste a key** on the Inference screen.

> **Stack reply (unreleased):** accepted and built. Both vault overlays now also install the prompts in `_wire_callbacks`, with the same `ask` Hermes's own vault prompts use, so a `prompt.submit` turn on the dashboard socket sends `vault.create_login` and `vault.capture_secret` to the client. Turns on a session authority keep the existing install. Nothing changes on the wire. The stack's new `scripts/test-vault-prompt-gateway.py` sends `session.create` and `prompt.submit` through the dashboard dispatcher (`tui_gateway.server`) in the pinned image; a fake model calls `create_login` and then `capture_secret` with `destination: viewer`, a stand-in client answers, and the test checks both requests arrive (with origin and identifier, then a `capture_id`) and both calls succeed. The page is faked (no Chromium); the browser part stays covered by `test-vault-create-login.py` and `test-vault-capture-secret.py`. Not yet run against Boundary or the practice site. **Paste a key** can stay until Boundary's pin has it.

**Priority:** Needed for agent sign-up.

## R2 · Say which check refused

**Why:** the next refusal can be read from the log instead of the source.

**Ask:** when either action returns `prompt_unavailable`, log one line naming the check that failed (`no_slot`, `no_user_can_answer` or `no_callback`) with the session id and the turn's platform. No identifier, origin or value.

**Acceptance:** the line appears for an `api-server` call and names the check.

> **Stack reply (unreleased):** accepted and built. A `prompt_unavailable` from either action logs one line at INFO: `browser_vault <action>: prompt_unavailable check=<check> session=<id> platform=<platform>`, with `check` one of `no_slot` (the turn installed no prompt), `no_user_can_answer` (single-query, cron or an unattended platform such as `api_server`) and `no_callback` (Hermes reports no prompt callback). The line never holds the identifier, origin or value. The stack's test covers `no_slot` outside a turn and `no_user_can_answer` with `platform=api_server`.

**Boundary fallback:** none.

**Priority:** Wanted.
