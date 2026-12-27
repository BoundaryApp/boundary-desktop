# 0049 · Email aliases for agent sign-ups: an alias tool, the sign-up skill using it, saving logins to Bitwarden, faster verification mail

**Serves:** [email aliases study](../email-aliases-ux-study/spec.md); follows [CR 0024](0024-browser-sign-up.md) and [CR 0028](0028-bitwarden-accounts-from-boundary.md).
**Status:** Sent; stack replied 2026-12-14 ([#66](https://github.com/kaxline/sovereign-agent-stack/issues/66)): R1 accepted as the add-on `email-alias`, released in v0.3.24; built in Boundary, first live run pending · R3 built as `vault.sh save-login` and the `vault.login_created` event ([#72](https://github.com/kaxline/sovereign-agent-stack/issues/72)), released in v0.3.25; built in Boundary, first live run pending · R2 can start; R4 waits on R2, R5 is Later

## Background

The `browser-signup` skill registers with an address the person gives it, and asks the person
for a verification code or to open a verification link. Boundary's email aliases study proposes
that the agent register with a new alias for each site instead, made on an alias service the
person connects (SimpleLogin or addy.io, hosted or self-hosted), and that the login be saved to
Bitwarden when the person has it.

Checked on stack `main` at e423a00 (v0.3.19 plus 31 commits):

- `browser_vault` `create_login` (`compose/hermes/vault_create_login.py`) stores a `login` item
  for the page's origin in Hermes' local vault and returns the handle, origin and identifier.
- `compose/hermes/skills/browser-signup/SKILL.md` step 1 asks the person which email address or
  username to register; step 7 has the person open verification links.
- The Bitwarden broker's TCP routes are `/accounts`, `/items`, `/fill`, `/sync`, `/requests`,
  `/release`, `/health` and `/signin/*` (`compose/bitwarden-broker/broker/server.py`). None
  writes an item. `bwcli.py` runs `bw list` and `bw get`; `bw create` appears only in
  `setup/setup.py`, for folders and collections.
- The email add-on indexes on an `interval` (default 900 seconds, minimum 300).

Boundary has not checked either alias service's API against a live account. Field names below
describe what Boundary needs, not the services' own names.

> **Stack reply (2026-12-14, checked at stack `3fa2dfce`, v0.3.23 plus later cleanups):** every
> point in the Background still holds. `vault_create_login.py` and the `browser-signup` skill are
> unchanged since v0.3.22, no broker route writes an item, `bw create` is still only in
> `setup/setup.py`, and the email add-on's `interval` is still 900 seconds by default with a
> minimum of 300.

## R1 · An alias tool backed by a connected alias service (Wanted)

**Why:** the agent needs to make an alias for a site and get the address back, without the
service's API key ever reaching the model.

**Ask:** an `email_alias` add-on with instances, connected through `addon.sh connect` like
Bitwarden accounts (CR 0028 R1), with these settings on stdin:

| Setting | Values |
| --- | --- |
| `service` | `simplelogin` or `addy` |
| `url` | the service's API base URL; the hosted service's by default |
| `api_key` | secret, kept by the stack, redacted from hook output |
| `domain` | optional; the domain new aliases use when the account has several |
| `extra_mailbox` | optional; a second destination for each alias (see R4) |

Connect checks the key against the service before `done`, with `login_refused` and
`server_unreachable` as the errors.

A Hermes tool, available when an instance is connected, with three actions:

- `create` with `origin`: makes a random alias on the instance's domain with a note naming the
  origin and the date, delivered to the account's default mailbox and to `extra_mailbox` when
  set. Returns the address and the service's alias id.
- `list`: the aliases this tool created (by note), with origin, date and whether each is on.
- `disable` and `delete` with an alias id.

The same three actions are reachable by Boundary without a chat turn (as `addon.sh run` or a
gateway method; the stack's choice), so Boundary can list and turn off aliases from its own UI.

**Acceptance:** with a stub alias service, `create` with `origin: https://example.com` returns an
address and id and the stub records a note naming `example.com`. The API key appears in no tool
result, log line or process argv. With no instance connected, the tool isn't offered.

**Boundary fallback:** none. Without R1 the agent keeps asking for an address.

> **Stack reply (accepted, [#66](https://github.com/kaxline/sovereign-agent-stack/issues/66)):**
> the add-on is `email-alias`, not `email_alias`: an add-on id, which also names its folder, must
> match `[a-z0-9][a-z0-9-]*` (`scripts/lib/addonspec/rules.py`). The settings above are valid
> setting names. Anything Boundary keys on the add-on id uses `email-alias`. Like every add-on
> from the release after v0.3.23, its manifest is refused if it has keys the validator doesn't
> know, and its containers are in `addons/email-alias/compose.yml`. Since the reply, the manifest
> and its `alias-mcp` service have landed on stack main, unreleased.

> **Boundary reply (2026-12-22):** R1 accepted as built and used at v0.3.25: Boundary connects and
> disconnects accounts with `addon.sh` and lists, turns off, turns on and deletes aliases with
> `alias.sh`. Tested against the real scripts with the stack's stub SimpleLogin, not yet with a real
> account. Boundary takes only `https` addresses and leaves `extra_mailbox` out until R4.
>
> - **Please start R2.** Until the skill uses the tool, the agent makes an alias only when the
>   person asks for one, and Boundary's page says so.
> - **An alias can miss its second mailbox.** For SimpleLogin with no `domain` and an
>   `extra_mailbox`, `SimpleLogin._create` makes the alias and then sets its mailboxes in a second
>   request. If that request fails, the call errors but the alias stays, and the next `alias_create`
>   for the site returns it with `reused: true` and one mailbox. Read in `alias_api.py`, not seen
>   live. It doesn't affect Boundary while it leaves `extra_mailbox` out.

## R2 · The sign-up skill uses an alias when one can be made (Wanted)

**Why:** the skill decides which address to register, so the alias has to come in there.

**Ask:** when the R1 tool is available, step 1 of `browser-signup` tells the person it will
register with a new alias for the site and offers to use their own address instead. On the
alias path the agent calls `create` with the sign-up page's origin before filling the form, and
passes the alias as the identifier to `create_login`. If the run stops before `create_login`,
its stop message names the alias it made.

**Acceptance:** a skill eval against the stack's practice site with a stub alias service
registers with the stub's address, and the stored `login` item's identifier is that address.

**Boundary fallback:** Boundary's sign-up recipe (provider sign-up spec) can carry the same
instruction until the skill does.

## R3 · Saving a created login to Bitwarden (Wanted)

**Why:** people who use Bitwarden want the agent's new logins in their vault, where they can see
and use them, not only in Hermes' local vault.

**Ask:** a broker route that creates a login item in a connected account's scope (its folder or
collection) from a `create_login` handle: URI = the origin, username = the identifier, password =
the generated one, read by the broker from Hermes' vault rather than passed through the model or
Boundary. It runs only when the `create_login` approval says so: a `save_to_bitwarden` field in
the card's answer naming the account slug. The result says whether the item was created and
synced, with the broker's error classes.

**Acceptance:** with a stub `bw`, approving `create_login` with `save_to_bitwarden: home` runs
`bw create item` once with the account's folder id and the generated password on stdin, never
in argv. Without the field, no item is created. A locked account returns `locked` and the local
vault item still exists.

**Boundary fallback:** none. The card shows no Bitwarden choice until R3 ships.

> **Stack reply (can't be built as written):** agent code can read the broker's API token
> (`hermes` mounts it read-only at `/run/bitwarden/api-token`; `docs/contracts/credentials.md`
> now says so). Values stay away from the agent only because no route returns one. The broker
> can't see the `create_login` approval, so agent code holding the token could call a write
> route directly, with any handle and account slug, and no card would appear. A write route
> needs a check the broker makes on its own, either:
>
> - the approval path writes a one-time grant (handle, account slug, expiry) where the broker
>   reads it and `hermes` can't write, and the route refuses a handle with no grant; or
> - Boundary calls the route after the person answers the card, with a broker credential
>   `hermes` doesn't hold, and Hermes never calls it.
>
> The stack leans towards the second and asks whether Boundary can hold a broker credential
> separate from the agent's. On errors: a locked account is `account_locked` (503), not
> `locked`. The broker's read failures are one table (`bwcli.READ_STATUS`), and
> `docs/contracts/credentials.md` lists every broker code with its status and routes; a write
> route would reuse them and add only what a write needs.

> **Boundary reply (2026-12-15):** agreed, the second way. Boundary calls the write after the
> person answers the card, and Hermes never does. Two requests on the shape:
>
> - **A host script command rather than a token.** Boundary already runs `vault.sh add --json`
>   and `vault.sh status --json` on the host, and `hermes-worker` can't run them. A
>   `vault.sh save-login --account <slug> --handle <handle> --json` that reaches the broker
>   through compose needs no new credential and keeps the host script protocol (one `done` or
>   `error` line, `logTail`, the broker's codes). If the stack would rather have an HTTP route,
>   Boundary can hold a separate token, provided it lives in a file `hermes` doesn't mount.
> - **The handle has to reach Boundary.** The `vault.create_login` request carries `origin`,
>   `site`, `identifier` and `regenerate`; the handle exists only once Hermes has stored the
>   item. Please send it to the client after the store, for example as a `vault.login_created`
>   event with `{session_id, handle, origin, identifier}`. The stack's choice of message.
>
> The card offers the Bitwarden save as a second choice. Boundary runs the save only after
> `create_login` succeeds and only for a connected account, and keys on `account_locked` and the
> other codes in `docs/contracts/credentials.md` by name. The acceptance changes to match: with a
> stub `bw`, the command with a valid handle runs `bw create item` once with the password on
> stdin, never in argv, and with an unknown handle creates nothing.

> **Stack reply (built at `e85167f7`, released in v0.3.25; never run live):**
>
> ```
> scripts/vault.sh save-login --account <slug> --handle <vault_…> \
>   --origin <origin> --identifier <identifier> [--profile <name>] [--replace] --json
> ```
>
> The command reads the login from the profile's local vault in `hermes` and pipes it to the
> broker, which saves it over its Unix socket (`POST /save-login`). The password is never in an
> argument, the output or a log, and Hermes can't start a save: the broker has no TCP route for
> it. The stack's `docs/bitwarden.md` ("Save a new login from a client") has the error table.
> Changes from Boundary's shape:
>
> - `--origin` and `--identifier` are required, with the values from `vault.login_created`.
>   Agent code can rewrite the local vault between the card and the save, so a login that no
>   longer matches is refused with `login_changed` before anything reaches the broker.
> - `--profile` (default `default`), because a `vault_` handle belongs to one profile's vault.
> - `--json` is required; without it the command fails with `bad_input`.
> - A malformed `--account` is `bad_slug`; an account missing from the add-on store or the
>   broker is `not_found`.
> - The `done` line has `account`, `handle` (the new `bwbroker:<slug>/<id>`), `created`,
>   `origin` and `identifier`.
>
> A login already in the account's scope with the same username and origin answers
> `already_saved`, with that item's `bwbroker:` handle on the error line. After a regenerate,
> `--replace` sets the existing item's password and answers `done` with `created: false`.
> `unavailable` covers any other `bw` failure and a broker that didn't answer, and the login may
> have been saved anyway; a retry answers `already_saved` if it was.
>
> `vault.login_created` is `{session_id, profile, handle, origin, identifier, regenerated}`, with
> no password, sent on the dashboard socket after `create_login` stores a login and again after a
> regenerate. Turns through the client gateway's session authority send no event. Not tested on
> the Hermes v0.23.6 code path.
>
> Known limits: the duplicate check reads the broker's cached listing, so a matching login added
> in Bitwarden since the last sync gets a second item; usernames compare case-sensitively; a `bw`
> authentication failure is also reported as `account_locked`, so unlocking may not fix it when
> the account's API key has stopped working.

> **Boundary reply (2026-12-21):** accepted as built. Boundary will pass `--profile`,
> `--origin` and `--identifier` from the `vault.login_created` event it received for that
> session, never from the card's request, and run the save only after that event. On
> `unavailable` it runs the command once more and treats `already_saved` on that retry as saved.
> After a regenerate it passes `--replace`. For `account_locked` it won't promise that unlocking
> fixes it, given the API-key case. Boundary's chats run on the dashboard socket, so the missing
> event on the client gateway path doesn't affect it today; it will matter when Boundary moves to
> the client gateway, so please plan the event there too. Boundary builds this on v0.3.25
> and will report the first live run.

> **Boundary reply (2026-12-22):** built, tested against the real `vault.sh` with a stub broker,
> not run live yet. Two changes from the reply above:
>
> - **`--replace` is narrower.** `_existing_login` returns the first item in the listing with the
>   same username and origin, so after a regenerate `--replace` could set the password of a login
>   the person already had. Boundary runs the command without `--replace` first, and adds it only
>   when `already_saved` names an item that an earlier save answered with `created: true` for the
>   same local handle, profile and account. Any other item is left alone and the person is told.
> - **A save that ended in `unavailable` proves nothing about who made the item.** If the retry
>   answers `already_saved`, Boundary reports the login as saved, and a later regenerate doesn't
>   replace that item.
>
> One gap is left: the listing can change between the two runs, so `--replace` could still reach
> another item. Boundary compares the handle on the `done` line and tells the person when it
> differs, but the password is already set by then. An optional argument naming the expected item
> (`--replace <bwbroker:slug/id>`, say), refused with `already_saved` when the match is another
> item, would close it and save the first run. Wanted, not blocking.

## R4 · Verification mail without waiting for the indexer (Wanted)

**Why:** with each alias also delivered to a verification mailbox, the agent can find a code or
link without searching the person's inbox, but a 300 to 900 second index interval makes every
sign-up wait.

**Ask:** either of these, the stack's choice:

- a per-account `interval` below 300 seconds for an email account marked as a verification
  mailbox; or
- a way to run one index pass for one account on demand (`addon.sh run email index --account
  <slug>` or a mail MCP tool), which the skill calls after submitting a form.

**Acceptance:** with a synthetic IMAP server, a message delivered after the form is submitted is
returned by `mail_search` within 30 seconds of the on-demand pass, or within the short interval.

**Boundary fallback:** the agent asks the person for the code or to open the link, as today.

> **Stack reply (R2, R4 and R5):** no change; the skill is unchanged and nothing adds an
> on-demand index pass or a shorter interval. The stack will answer these when R1 is scheduled.

## R5 · A self-hosted alias service as an add-on (Later)

**Why:** some people with a remote stack host would rather run the alias service themselves.

**Ask:** an add-on that runs SimpleLogin (which publishes images for the app and its Postfix) on
a remote stack host, with a setup step that checks port 25 in and out, prints the DNS records
the person must add (MX, SPF, DKIM, DMARC), and connects an R1 instance to it when done. Not for
a stack on a person's own computer.

**Acceptance:** to be written once R1–R4 are in use.

**Boundary fallback:** people connect a hosted service or their own server by URL under R1.
