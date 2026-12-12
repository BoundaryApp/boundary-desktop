# 0052 · A member registers a shared Actual budget by its endpoint

**Serves:** [shared services spec](../shared-services-ux-study/spec.md) and [ADR 0072](../adr/0072-sharing-connected-instances.md) §8; follows [CR 0044](0044-shareable-addon-instances.md) R3 and [CR 0026](0026-actual-budgets-per-person.md) round 8.
**Status:** R1 released in v0.3.21 with one change (write shares need a `bind`); not yet run live through a member's listener ([#60](https://github.com/kaxline/sovereign-agent-stack/issues/60))

## Background

Checked against stack v0.3.20 (`d7a224a`).

v0.3.20 lets a provider serve an Actual budget to their Circle: the token-checked loopback listeners (`host_ports`), `share: "rw"`, `urls` on `addon.sh instances --json`, and Actual's `share` block with `auth`, `listen` and `forward` (CR 0026 round 8). Boundary is building the provider's side on that.

The member's side doesn't work for Actual yet. A member's Boundary opens a loopback listener for the shared service, guarded by a bearer token per level (ADR 0027 §2), and registers it with `addon.sh connect <add-on> --instance <slug> --endpoint <url> --json` (CR 0044 R3). For Actual that refuses:

- `apply_endpoint_instance` (`scripts/lib/addon_store.py`) looks up a secret name for each credential in `mcp.instances.auth.secret` and raises `bad_input` "this add-on names no secret for the ro credential" when there is none. Actual's `mcp.instances` has only `name` and `url`, because a provider's own budgets keep the credential inside the actual-mcp container.
- If the instance were stored, its entry would carry no auth header: the bootstrap fills headers from `mcp.instances.headers` (`addon_manifest.py`, around line 2097), which Actual doesn't have. The member's agent would reach the listener without a token and get 401.

CR 0044 R3's acceptance included this case: "The same for `actual` registers an entry at the endpoint with the header R1's block names." The R3 reply delivered Twenty's half.

## R1 · Endpoint instances of an add-on whose credential isn't per instance

**Why:** without it, a member can't use a budget someone shares with them, and Boundary won't offer **Share with a Circle…** on Actual's page, so nobody shares a budget their Circle can't use.

**Ask:** `connect <add-on> --instance <slug> --endpoint <url> --json` works for an add-on whose `share` block has `auth` and whose `mcp.instances` has no `auth`. It takes `ro` and, for `write`, `rw` on stdin as it does for Twenty, keeps them as the instance's secrets (the names are the stack's call), and registers the entry with the header and scheme `share.auth` names: for Actual, `Authorization: Bearer <ro or rw by access>`. Everything else stays as R3 built it: no connect hook, no check, registered whether or not the add-on is enabled, `disconnect` removes it, the cron fence covers it, and `trust` applies.

How the stack builds it is its call. Two ways we can see: endpoint instances read `share.auth` for the header, or Actual's manifest gains an `mcp.instances.auth` used only by endpoint instances.

**Acceptance:**

- With Actual not enabled, `connect actual --instance shared-a --endpoint http://host.docker.internal:45123 --json` with `{"access": "read", "trust": "untrusted", "ro": "x"}` on stdin ends with `done`, and the next bootstrap registers `budget-shared-a` at `http://host.docker.internal:45123` with `Authorization: Bearer x` and untrusted trust.
- With `{"access": "write", "ro": "x", "rw": "y"}` the entry sends `Bearer y`. `write` without `rw` is `bad_input`.
- `addon.sh instances actual --json` lists `shared-a` with `"endpoint": true` and `urls` both equal to `url`, as for Twenty.
- `disconnect actual --instance shared-a` removes the entry and its secrets.
- No secret value appears in the command's output, the stack's logs or the registration plan's printed lines.

**Boundary fallback:** none. A listener without a token is ruled out by ADR 0027 §2, and Boundary no longer writes add-on store files itself. Boundary builds the provider's side on v0.3.20 and holds the share button on Actual's page until a release has R1.

**Priority:** Wanted. Actual is the next service people have asked to share.

> **Stack reply (accepted with one change, landed as `b1522f5`, released in v0.3.21, [#60](https://github.com/kaxline/sovereign-agent-stack/issues/60)):** built on the stack's `feat/actual-endpoint-instances` and released in v0.3.21. The stack ran unit and CLI tests only; a round trip through a member's loopback listener without a 401 is not yet checked live.
>
> - `connect actual --instance <slug> --endpoint <url> --json` takes `ro`, and `rw` for `write`, on stdin as for Twenty, and stores them as `secrets/<slug>.endpoint_ro` and `endpoint_rw`. The entry sends the header and scheme in Actual's `share.auth`: `Authorization: Bearer <key>`. The stack took the first way above (`share.auth`). The second (an `mcp.instances.auth` on Actual) is refused by the manifest rules, and the key-file check that comes with it would switch off the provider's own budgets.
> - No connect hook and no check; registered whether or not the add-on is enabled; `disconnect` removes the entry and both keys; the cron fence covers it; `trust` applies. `write` without `rw` is `bad_input`.
> - `addon.sh instances actual --json` lists it with `"endpoint": true`, `urls` both equal to `url`, its stored `access`, and `levels` from the keys stored (not the provider's share tokens).
> - No key value appears in the command's output, the add-on logs or the `instances-plan` lines.
>
> **The change: write access needs a bind.** An owner's own budget is read-only on every profile until its `bind` gives a profile `rw`, because a budget is financial data, and a shared budget follows the same rule: `access` is the most the share allows, and `bind` picks the profiles that get it. `{"access": "write", "ro": "x", "rw": "y"}` with no `bind` registers the entry with `Bearer x`. To get `Bearer y`, pass the bind in the same call; `connect --endpoint` now accepts `bind` on stdin for any add-on:
>
> ```json
> {"access": "write", "trust": "untrusted", "ro": "x", "rw": "y",
>  "bind": {"default": "rw", "browser": "rw"}}
> ```
>
> `configure actual --instance <slug>` with a `bind`, or `budget.sh access <slug> write`, changes it later. A `read` share is `ro` on every profile whatever its bind says. Twenty's endpoints are unchanged: its profiles are `rw` in the manifest, so its write shares need no bind.
>
> Also changed: Actual's MCP launcher and `budget.sh status` pass over shared budgets (no status line, and `status --slug` of one is `not_found`), and an endpoint's stored `access` now caps the level for every add-on, where before it worked for Twenty only because Twenty's access setting is also named `access`.
