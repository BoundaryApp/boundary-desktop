# Provider sign-up: the agent creates an inference account and connects it

**Status:** building (catalog, recipe, catalog slots, viewer capture, and Inference screen actions and run state done; email verification left)

A person who has no inference provider should end up with a working model in Boundary without
knowing how to create a provider account or an API key. The first provider is set up by a
guided flow Boundary already has: OpenRouter's OAuth connect, where the person signs up on
OpenRouter's own page. Once a model works, the agent can sign up for further providers on the
person's behalf, create an API key, and hand the key to Boundary, which connects it as an
inference slot.

This is built on Boundary's side first. The stack already has the parts it needs (the
`browser-signup` skill, `browser_vault` `create_login` and `capture_secret`, the IMAP `email`
add-on's mail MCP). What Boundary learns from running it against real providers decides
which pieces later move into the stack, and which gaps in the email or Bitwarden add-ons get
their own change requests. No change request is written up front.

## Goals

- From the Inference screen, a person picks a provider and asks the agent to sign them up.
  The agent creates the account, creates an API key, and the key lands in a new slot that
  Boundary probes and can make the app default.
- One shared process covers every provider. What differs between providers is data in a
  catalog entry, not code or a separate prompt.
- Adding a provider is adding a catalog entry, plus its endpoint details for the slot.
- Each run shows where it stopped and why, so a provider's quirks can be recorded in its
  entry and the shared process can improve.

## Non-goals

- Sign-up for anything other than inference providers. The process should not rule it out,
  but no other UI is built.
- Changes to the agent stack. Gaps found go into notes for later change requests.
- Bitwarden. Logins `create_login` makes stay in Hermes' local vault, which is where the stack
  puts them; Bitwarden stays an optional add-on and is not on this path.
- Getting past a CAPTCHA, phone verification or a payment step. The agent stops there and
  hands the step to the person.
- Changing the first-run guided flow.

## Anti-goals

These would make it a failure even if it works:

- The model sees the generated password or the API key.
- The agent opens a link from an email without the person approving it.
- The key ends up in Hermes' `.env`. Under ADR 0026 every model call goes through `llm-proxy`
  with the placeholder key `local-llm`, so a key in `.env` would never be used for inference
  and would sit outside Boundary's key handling.
- A provider needs its own code path in the sign-up flow.

## Constraints

- The sign-up chat runs on a model that already works (the guided first provider, a local
  model, or a shared one). With no model there is no sign-up.
- `create_login` stores the login in Hermes' local vault, bound to the sign-up page's origin.
  `capture_secret` with `destination: viewer` stores the key encrypted under a `capture_id`;
  Boundary fetches it with `vault.take`. Both raise approval cards Boundary already renders
  (`CreateLoginInterrupt`, `CaptureSecretInterrupt`).
- The `viewer` capture card is Decline-only today (decision of 2026-11-11, because Boundary had
  nowhere to keep such a key). This design changes that for inference keys only: Boundary
  takes the key and stores it as a slot. Other `viewer` captures stay Decline-only.
- The mail MCP (`mail_status`, `mail_search`, `mail_get`, `mail_thread`) is read-only and marks
  message text as untrusted. The indexer runs every `interval` seconds (default 900, minimum
  300), so a verification email may not be searchable for up to that long.
- Inference slots are an extensible map (ADR 0015) with `local`, `openrouter` and
  `infrastructure` today.
- Text from emails and web pages is untrusted input to the agent.

## Approaches considered

- **A. Provider catalog plus a shared sign-up recipe (chosen).** Boundary keeps a catalog with
  one entry per provider. A "Have the agent sign me up" action on the Inference screen opens a
  chat whose prompt is one shared recipe filled in from the entry. The key comes back through
  a `viewer` capture into a new slot. Each provider tried becomes data, and the recipe shows
  which parts are general enough for the stack's skill.
- **B. Chat only.** The person types "sign me up for NEAR AI" and Boundary handles only the
  capture and the slot. Less to build, but the agent guesses URLs and steps, runs don't
  repeat reliably, and nothing records what each provider needs.
- **C. Boundary drives each step.** Host tools run a fixed sequence and the agent only acts on
  the page. Most control and most code, and most of it duplicates the stack's skill, so it
  would move to the stack later anyway.

The person chose A, with the requirement that the process is one framework reused by every
provider, with each provider's quirks as parameters.

## Design

### The catalog

A typed catalog in Boundary's shared code. Each entry holds:

- `id`, display name, and a short line on what the provider offers (free tier, credits, privacy
  posture) for the Inference screen.
- Sign-up: the sign-up page URL; which identity it takes (email and password, or only a
  third-party sign-in); profile fields the form asks for; the kind of verification (none, an
  emailed code, an emailed link) and the sender or subject words to look for in mail.
- API key: the page where keys are created, any hints for reaching it (menu names, button
  text), and the environment-style name for `capture_secret` (for example `NEARAI_API_KEY`).
- Connection: base URL, auth scheme, how to list models, and a default model.
- Known stops: CAPTCHA on the form, phone verification, payment or credits needed before a key
  works. A known stop tells the person before the run starts.
- `verified`: the date and outcome of the last real run, so an entry that has never worked is
  shown as untried.

First entries: OpenRouter (for people who skipped the guided flow, or a second account), NEAR
AI, Hugging Face, LM Studio's cloud service. Their URLs and endpoints are filled in and checked
while building; none are assumed here.

### The recipe

One prompt template, filled in from the entry. It defers to the stack's `browser-signup` skill
for the order of steps and adds what the skill leaves to the caller:

- the site, the sign-up URL and the identity to use, so the agent asks only for what the entry
  can't know (which email address);
- the verification step for this entry (see below);
- after sign-up, go to the key page, create a key, and call `capture_secret` with the entry's
  name and `destination: viewer`, so the agent doesn't stop to ask;
- report each stop in a fixed form Boundary can read (step reached, reason), so the run's
  outcome can be shown and recorded.

Quirks live in the entry. If a quirk can't be expressed as entry data, the recipe gains a
general parameter for it rather than a provider name.

### Verification by email

When the email add-on is on and `mail_status` shows the account is indexed, the recipe tells
the agent to search for the entry's sender or subject after submitting. Otherwise, or when
nothing turns up, the agent asks the person for the code or to open the link.

- **A code:** the agent passes it with `browser_vault` `enter_code`, as the skill does today.
  When the code comes from mail rather than the person, the builder decides whether that path
  works with `enter_code`'s prompt or needs the person to confirm it.
- **A link:** the agent calls a new host-bridge tool, `open_verification_link`, with the URL and
  the sign-up origin. Boundary shows an approval card with the link's host next to the sign-up
  site, and a warning when they differ (many providers send tracked redirect links, so a
  difference is shown, not refused). The link opens only after approval.

The indexer's interval means mail may be late. The builder checks whether Boundary can start
an index pass on demand through `addon.sh`. If it can't, the agent asks the person after one
search finds nothing, and the wait is recorded as a gap for a change request.

### Key handoff and the slot

When a `vault.capture_secret` request arrives during a sign-up run with `destination: viewer`
and a name the catalog knows, the card offers **Connect** instead of Decline-only. On approval
Boundary calls `vault.take`, stores the key with OS encryption like the OpenRouter key, creates
or replaces the provider's slot, probes it, and offers to make it the app default. Outside a
sign-up run, or with an unknown name, the card stays Decline-only.

Each catalog provider gets its own slot, so several can coexist in the app default and its
fallbacks. Today's slots are a closed set (`local`, `openrouter`, `infrastructure`), and the
host-side router of ADR 0033 holds only OpenRouter's key. [ADR 0074](../adr/0074-a-slot-for-each-catalog-provider.md), amending 0015 and 0033,
opens the set to one slot per catalog provider: the slot type and store (with a migration that
leaves existing slots as they are), the router holding each provider's key in memory under ADR
0026's rules, chain entries naming a catalog slot, and every place that branches on the slot
id. The catalog entry supplies what the router needs for each: base URL, auth scheme and
model. This lands before any sign-up phase that writes a slot.

Catalog slots are not private under the privacy lock (ADR 0033 §4), like OpenRouter. A
per-entry private flag waits for a provider that offers confidential inference and the
confidential-pool work to judge it.

### Binding a capture to a run

A sign-up run is started by Boundary: the action creates the chat and records its session id,
the catalog entry and the start time. The **Connect** card appears only when all of these hold:

- the capture comes from a session Boundary recorded as a sign-up run;
- its `name` is the run's entry's key name;
- its `origin` is on the entry's key-page host.

Otherwise the card stays Decline-only and says why. When the provider already has a key in
Boundary, the card says the old key will be replaced, as the `env` card does with `replaces`.

### When the key doesn't work

`vault.take` is checked in the pinned image's source before it is relied on (whether it is
one-shot, and its errors), and gets a `docs/stack-contract.md` row and a live case. If `take`
fails, nothing is saved and the run shows the error. If the probe answers 401, 402 or a
credits message, the key is kept and the slot shows the probe's result; it is not made the app
default. The person can retry the probe or remove the slot.

### Stop reports

The agent reports progress through a second host-bridge tool, `report_signup_step`, with the
step reached and, when it stops, the reason and what the person should do. The run's card
shows the last report. A run whose chat ends with no final report shows as stopped with
"no report".

### Email identity

When the email add-on is on, the recipe tells the agent to suggest the indexed addresses. If
the person picks another one, the agent skips mail search and asks for the code or link. The
add-on speeds verification up; it is not required.

### Where it shows

The Inference screen's Model sources gets the catalog's providers with **Have the agent sign me
up** and, for people who have a key already, **Paste a key**, which uses the same slot path.
**Have the agent sign me up** first shows a sheet naming the provider, what the agent will do
(create an account, create a key), the known stops, and whether the email add-on can help. The
run starts from **Start**. One sign-up runs at a time: starting another gives up the open one,
and the sheet says so. The provider's card shows the run's state: running, stopped at a step
(with the reason and what the person should do), connected, or a request that Boundary closed
before sending, with **Send it**. Entries with no passing run show as untried; they still offer
both actions.

## Decided

- Guided first provider (the existing OpenRouter OAuth), agent sign-up for the next ones.
- Approach A, as one framework with provider quirks as catalog parameters.
- Boundary-side only for now; change requests come from what runs show.
- Logins stay in Hermes' local vault; Bitwarden is not part of this.
- Inference keys come to Boundary through a `viewer` capture, reversing the Decline-only card for
  this case only.
- Each catalog provider gets its own slot, through a new ADR amending 0015 and 0033, rather than
  sharing the `infrastructure` slot.

## Left to the builder

- The exact recipe wording and the `report_signup_step` fields. Built: `run` (the run id the recipe gives, since a host-tool call carries no chat id), `step` (sign-up page, sign-up form, email verification, signed in, key page, key created, key handed to Boundary), `status` (`working`, `waiting` for the person, `stopped`), and `reason` and `next` (required for waiting and stopped, 300 characters each).
- Whether `open_verification_link` can be enforced in the browser relay's CDP policy or is a
  prompt-level gate only; say which.
- On-demand index passes, as above.
- The catalog entries themselves, checked by real runs the person makes in the app.
- A `docs/stack-contract.md` row for each stack behaviour this starts depending on, and the
  `test:stack` case or manual flow that covers it.

## Progress

| Phase | Status | Depends on |
|-------|--------|------------|
| Catalog and recipe | done (Hugging Face; Venice and NEAR AI Cloud untried) | none |
| Catalog slots (ADR, store, router) | done, with **Paste a key** | catalog |
| Viewer capture into a slot | done; the start action is behind a feature flag until the Inference screen phase | catalog slots |
| Email verification and link tool | not started | recipe |
| Inference screen actions and run state | done; agent sign-up stays behind a feature flag until the email phase and real runs | catalog slots, capture |
