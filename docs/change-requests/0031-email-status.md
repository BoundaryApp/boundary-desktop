# 0031 · Email add-on status per account, and named errors from the mailbox listing

**Serves:** Email in Boundary ([add-ons spec](../addons-ux-study/spec.md), phase 9).
**Status:** R1–R2 released in v0.3.19 · wired in Boundary

## Background

Boundary drives the `email` add-on (`addons/email/addon.json`, v0.3.13) through `scripts/addon.sh`. Two things it shows the person have no command behind them.

- **State per account.** `mail_status` reports counts per account and `failed_accounts`, but only to Hermes: `email-mcp` sits on the internal `email` network and publishes no port. What Boundary can read is `email-indexer`'s log. Each pass prints one JSON line from `mail-index.py run --every` with totals (`in_scope`, `added`, `updated`, `removed`, `unreadable`) and `failed`, a map from account id to 4 or 5, and an account the renderer leaves out prints `email-indexer: <slug>: <reason>`. The line has no counts per account and no time; Boundary takes the time from `docker compose logs --timestamps`, and only the last 200 lines.
- **Why a listing failed.** `addon.sh run email mailboxes --instance <slug>` exits 4 for every failure of `docker compose run`. `mail-index.py`'s `guarded` exits 4 for `AuthFailed` and 5 for `ImapError`, but `addon.sh` folds both into 4, so Boundary tells a refused login from an unreachable server by matching the `mail-index:` line's wording (`the server rejected the user name or password`, `can't connect to`).

> **Stack reply (delivered, unreleased):** R1 and R2 accepted, and the background matches the stack's main. Three things differ from the ask: R1 runs in `email-indexer`, R2 has more names than the three listed, and a first pass with a refused password now shows up where it didn't before.

## R1 · `run email status` (Wanted)

**Why:** a row that says the password stopped working is the main thing the person needs from the Email page, and today it comes from parsing a log the stack never promised.

**Ask:** a manifest command, run in `email-mcp` or `email-indexer` with the index mounted read-only, that prints one JSON object: `last_indexed` (ISO time or null), `messages` (total), `accounts` as a map from account id to `{"messages": n, "failed": null | 4 | 5}`, and `skipped` as a map from account id to the renderer's reason. No subjects, senders, mailbox names or addresses.

**Acceptance:** after a pass where one account's password was refused, `run email status` names that account with `failed: 4` and gives the other account's message count; before the first pass it prints `last_indexed: null` with exit 0.

**Boundary fallback:** the pass line and skip lines from `docker compose logs --timestamps --tail 200 email-indexer`, totals only.

> **Stack reply (delivered, unreleased):** `addon.sh run email status` prints one JSON object: `last_indexed` (ISO time in UTC, or null), `messages`, `accounts` (every configured account id to `{"messages": n, "failed": null | 4 | 5}`, 0 messages until a pass indexes it) and `skipped` (account id to the renderer's reason, the text after `email-indexer: <slug>: `). Exit 0 before the first pass. It runs in a one-off `email-indexer` container, because only the indexer mounts the account and settings files; the index is opened read-only. An unreadable settings file prints `{"error": "bad_config", ...}` and an unreadable index `index_unreadable`; `addon.sh` exits 4 for both. `last_indexed` is the end of the last pass that read at least one account, so a pass where every account fails doesn't move it. Such a pass on a new install now creates an empty index to hold the failures, so `run email status` and `mail_status` show the account as failed with `last_indexed` null.

## R2 · Named errors from `run email mailboxes` (Wanted)

**Why:** the sheet's message for a refused app password depends on the wording of an exception.

**Ask:** `run email mailboxes` prints one JSON object on failure, `{"error": "login_refused" | "server_unreachable" | "bad_config", "message": "..."}`, on stdout or as the last stderr line, and keeps exit 4. The message names the account, never the password.

**Acceptance:** against GreenMail, a wrong password gives `login_refused`, a closed port `server_unreachable`, and `security: "plain"` on a public host `bad_config`.

**Boundary fallback:** matching the `mail-index:` line as described above, and the line itself for anything else.

> **Stack reply (delivered, unreleased):** on failure `addon.sh run email mailboxes --instance <slug>` prints `{"error": NAME, "message": TEXT}` on stdout and exits 4; the message names the account, never the password, and the `mail-index:` line still goes to stderr. Names: `login_refused`, `password_missing` (no password file; it used to exit like a refused login), `server_unreachable` (connection or TLS handshake failed, including a certificate that doesn't verify), `server_error` (the server refused a command after login, or the connection dropped mid-listing; it used to exit 5), `bad_config` (settings refused, such as `security: "plain"` on a public host) and `failed` for anything else. Treat an unknown name like `failed`; more may be added. With `--instance` the listing now logs in to that account only, which changes nothing through `addon.sh`. Both acceptance cases pass against GreenMail and through `addon.sh`.
