# Email aliases: a new address for each account the agent creates

**Status:** building (approach accepted; connecting a service is the first phase)

When the agent signs a person up for a site (see the
[provider sign-up spec](../provider-signup-ux-study/spec.md)), it registers with an email
address the person gives it. This study proposes that the agent register with a new alias
instead: an address that forwards to the person's mailbox, made for that one site, which the
person can turn off later. It is the same idea as Apple's Hide My Email. The alias, the site and
the login are recorded together, in the agent's vault and in Bitwarden when the person has it.

## Goals

- During a sign-up, the agent creates an alias for the site and registers with it. The person
  doesn't have to pick or type an address.
- Every alias records which site it was made for and when, in a place the person can look it up.
- The agent can read the verification email a site sends to the alias without searching the
  person's own inbox.
- When the Bitwarden add-on is connected, the new login (site, alias, generated password) is
  saved there as well as in Hermes' local vault.
- The person can turn an alias off, which stops mail from that site.

## Non-goals

- Replying or sending from an alias. Sign-up needs mail to arrive, not to leave from the alias,
  and sending needs a mail server with sending reputation.
- Running a mail server on the person's computer (see **Where mail can be received**).
- A shared alias domain that Boundary runs for everyone. That would make Boundary a mail
  provider, with the abuse handling, uptime and data that come with it.
- Aliases for anything other than agent sign-ups. The person can use the alias service's own
  apps or Bitwarden's generator for their own sign-ups.

## Anti-goals

These would make it a failure even if it works:

- The agent searches the person's whole inbox to find a verification email when an alias run
  could have avoided it.
- An alias exists that no record ties to a site.
- The alias service's API key reaches the model, a chat, or a log line.
- An alias is created on a service the person didn't connect.

## Constraints

Checked against the stack at v0.3.19 (`main` at e423a00) and against public documentation:

- `browser_vault` `create_login` (CR 0024 R1, `compose/hermes/vault_create_login.py`) generates
  the password, fills the form and stores a `login` item for the page's origin in Hermes' local
  vault. The item carries the identifier the agent registered with. The approval card
  (`CreateLoginInterrupt`) already shows it.
- The `browser-signup` skill asks the person which email address or username to register
  before opening anything, and for a verification link it asks the person to open it.
- The Bitwarden broker's routes are read and fill only: `/accounts`, `/items`, `/fill`, `/sync`,
  `/requests`, `/release`, `/health` and the `/signin/*` routes (`server.py`). From stack v0.3.25
  `vault.sh save-login`, run on the host, writes a login over the broker's Unix socket.
- The email add-on's mail MCP is read-only and indexes every `interval` seconds (default 900,
  minimum 300). A verification email can take that long to become searchable.
- Bitwarden's own username generator can create a forwarded alias with SimpleLogin, addy.io,
  Firefox Relay, Fastmail, Forward Email and DuckDuckGo, from an API key the person pastes in.
  Its apps accept a server URL for a self-hosted SimpleLogin.
  Whether the same holds for a self-hosted addy.io wasn't confirmed.

## Where mail can be received

Every option needs the same four things: a domain the person controls, an MX record for it, a
host that accepts connections on port 25, and an address that doesn't change. Forwarding to the
person's mailbox also needs the host to send mail out on port 25, with DKIM and SPF set up for
the alias domain.

A person's own computer rarely has these. Many residential ISPs block port 25, home addresses
change, and mail sent from them is often refused. So the alias service runs somewhere public:

- **A hosted alias service** the person already uses or signs up for, reached by its API.
- **The remote stack host** ([remote stack plan](../remote-stack-plan.md)) on a server the
  person rents. Many hosting providers block port 25 until the customer asks, so setup would
  have to check it.
- **A mail-routing service** in front of the person's domain, such as Cloudflare Email Routing,
  which has an API for routing rules. It forwards only to destination addresses the person has
  verified, and it can't send.

## Services considered

- **SimpleLogin.** Open source, hostable or self-hosted (Python, Postgres, Postfix; SimpleLogin
  publishes Docker images for the app and for Postfix). Its API creates random or custom
  aliases, lists and disables them, and stores a note per alias. An alias can deliver to more
  than one mailbox.
- **addy.io** (formerly AnonAddy). Open source, hosted or self-hosted (Laravel, MySQL, Redis,
  Postfix, Rspamd; an official Docker image under the `anonaddy` organisation). Its API creates
  aliases with a description and can send an alias to more than one recipient. It can also
  create an alias the first time mail arrives for a new name at the person's domain.
- **A catch-all mailbox** on a mail server or routing service for the person's domain. The agent
  makes up an address and no API call is needed, but nothing outside Boundary and the vault
  records which address went where, and there's no per-alias off switch without one.

Both alias services speak the same API whether hosted or self-hosted, so one integration covers
a person who pays for the hosted service and one who runs their own.

## Approaches

- **A. Connect an alias service by API (proposed first).** The person connects a SimpleLogin or
  addy.io account (hosted, or their own server's URL) with an API key. The agent gets a tool to
  create an alias for a site, and the sign-up skill uses it when an account is connected. No
  mail server is run on the person's behalf.
- **B. Deploy a self-hosted alias service for the person.** The stack runs SimpleLogin (which has
  official images) on the remote stack host as an add-on. This needs a domain, DNS records, an
  open port 25 in both directions and someone to keep the mail server healthy, so it is for
  people who already run a remote stack host. It uses A's integration unchanged.
- **C. Catch-all on the person's domain.** The cheapest to run, but the registry of aliases
  would live only in Boundary and the vault, and turning one alias off means a routing rule per
  address.

A comes first because it ships the feature without operating mail. B is a later add-on built on
A. C is left out unless people ask for it.

## Design

### Connecting a service

The alias service is an add-on instance like a Twenty workspace or a Bitwarden account: the
person picks SimpleLogin or addy.io, gives the server URL (prefilled for the hosted service) and
an API key, and chooses which domain new aliases use when the account has several. The key goes
to the stack on stdin and is kept there; Boundary keeps none of it. The connect step checks the
key against the service before it reports success.

### The verification mailbox

When the alias service can deliver an alias to more than one mailbox, each alias the agent makes
goes to two: the person's own address, and a verification mailbox that only receives mail sent to
the agent's aliases. The email add-on indexes the verification mailbox and not the person's
inbox, so the agent finds a code or link there and never searches the person's own mail during a
sign-up.

Where the verification mailbox lives is open (see **Open questions**). Without one, the alias
forwards to the person's address only, and the agent falls back to what the skill does today:
ask the person for the code, or search the person's inbox if they connected it to the email
add-on.

Text in these emails stays untrusted input, and opening a link still goes through the approval
the provider sign-up spec describes.

### Creating an alias during sign-up

When an alias service is connected, the sign-up skill's first step changes. Instead of asking
which address to register, the agent tells the person it will use a new alias for the site, and
the person can choose their own address instead. The agent calls the alias tool with the site's
origin. The tool creates a random alias on the service with a note naming the origin and date,
and returns the address. The agent registers with it, and `create_login` records it as the
login's identifier.

If the sign-up stops before `create_login` (a CAPTCHA, a refused address), the alias stays, with
its note, and the run's stop report names it so the person can delete it.

### The record

Three places hold the same pairing, each for a different reader:

- the alias service's note, which the person sees in its own app;
- the `login` item in Hermes' local vault, which the agent uses to sign in later;
- a Bitwarden login item, when an account is connected: URI = the site's origin, username = the
  alias, password = the generated one, in the folder the agent's account is scoped to.

The Bitwarden save is offered on the same approval card as `create_login`, as a second choice,
**Also save to Bitwarden**, when an account is connected. It starts off, then follows the choice
made on the last card. Boundary saves the login once Hermes reports it stored, before the site has
accepted the sign-up, so neither the card nor the note in the chat says the account exists. A
locked account doesn't hold up the card: the login is created, and the note offers **Unlock**. A
login the person already had in Bitwarden is never overwritten.

### Turning an alias off

Boundary lists the agent's aliases (from the service, filtered to those with the agent's note)
with the site, the address, the date and whether it is on. **Turn off** disables the alias on the
service and **Turn on** enables it again. **Delete** shows on an alias that is off, asks first, and
removes it there. None of them touches the logins; the delete confirm says so.

## Decided

2026-12-22:

- **Approach A.** The person connects a SimpleLogin or addy.io account by API key. B can follow on
  top of it, and C stays out.
- **Connecting ships before the sign-up skill uses aliases (CR 0049 R2).** Until then the agent
  makes an alias when the person asks for one in the chat, and the add-on's text says so.
- **The alias list is part of the first phase**, with **Turn off**, **Turn on** and **Delete**.
  Delete shows only on an alias that is off. The list doesn't name the matching login, because
  Boundary has no record of which login used which alias.
- **No second mailbox yet.** Both services document delivering one alias to several mailboxes, on
  paid plans only. The connect sheet leaves the setting out until the agent can read a
  verification mailbox (R2 and R4).
- **No approval card for making an alias.** The add-on's page says that agents can make them
  without asking.

## Open questions

- **Where the verification mailbox lives.** A mailbox on the alias service's own domain isn't
  something either service offers. Options are a second address at the person's mail provider,
  a free mailbox they create for it, or a mailbox on the remote stack host under approach B.
- **The indexer's delay.** A 300 to 900 second wait for a verification email makes runs slow.
  The verification mailbox could poll faster, or the agent could ask for one index pass on
  demand. Either needs a stack change (the change request's R4).
- **Approval for alias creation.** Creating an alias is cheap and reversible, so this proposes no
  separate card, only the line on the sign-up sheet and the `create_login` card. If people want
  a card per alias, it is a small addition.
- **Bitwarden's own generator.** A person who has already connected the same alias service to
  Bitwarden would have two places holding its API key. That is acceptable, but the connect sheet
  could say so.

## Change requests

[CR 0049](../change-requests/0049-email-aliases.md) asks the stack for the alias tool,
the skill change, a Bitwarden write route and a faster path for verification mail. The stack
accepted R1 as the add-on `email-alias`. It can't build R3 as asked, because agent code can read
the broker's token; it proposes that Boundary call the write route itself after the card is
answered, with a broker credential the agent doesn't hold. Boundary agreed and asked for a
`vault.sh` command it runs on the host, with the stored item's handle sent to Boundary. Stack
v0.3.25 has both, as `vault.sh save-login` and the `vault.login_created` event.

## Progress

| Phase | Status | Depends on |
|-------|--------|------------|
| Study and change request | proposed | none |
| Connect an alias service (Boundary sheet, add-on instance) | built; live check pending | CR 0049 R1 |
| Alias in sign-up runs, verification mailbox | not started | CR 0049 R1–R2, provider sign-up email phase |
| Save to Bitwarden | built; in-app check pending | CR 0049 R3 |
| Alias list with Turn off and Delete | built; live check pending | CR 0049 R1 |
| Self-hosted alias service on a remote stack host | not started | all of the above, CR 0049 R5 |
