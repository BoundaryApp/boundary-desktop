# 0049 · Email aliases for agent sign-ups: an alias tool, the sign-up skill using it, saving logins to Bitwarden, faster verification mail

**Serves:** [email aliases study](../email-aliases-ux-study/spec.md); follows [CR 0024](0024-browser-sign-up.md) and [CR 0028](0028-bitwarden-accounts-from-boundary.md).
**Status:** Draft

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

## R5 · A self-hosted alias service as an add-on (Later)

**Why:** some people with a remote stack host would rather run the alias service themselves.

**Ask:** an add-on that runs SimpleLogin (which publishes images for the app and its Postfix) on
a remote stack host, with a setup step that checks port 25 in and out, prints the DNS records
the person must add (MX, SPF, DKIM, DMARC), and connects an R1 instance to it when done. Not for
a stack on a person's own computer.

**Acceptance:** to be written once R1–R4 are in use.

**Boundary fallback:** people connect a hosted service or their own server by URL under R1.
