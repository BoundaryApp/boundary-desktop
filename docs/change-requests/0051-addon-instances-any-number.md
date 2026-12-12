# 0051 · Add-on instances: Vikunja instances, and any number of instances of any kind for every add-on

**Serves:** [add-ons spec](../addons-ux-study/spec.md) (Todo lists and Twenty pages), [shared services spec](../shared-services-ux-study/spec.md) and [ADR 0072](../adr/0072-sharing-connected-instances.md): a person keeps a Todo lists server on this Mac, connects one they run elsewhere, and uses one a Circle member shares, all at once, and the same for every add-on that connects to a service.
**Status:** R1 and R3 released in v0.3.21; Boundary pins v0.3.21 with its side of R1 ([#55](https://github.com/kaxline/sovereign-agent-stack/issues/55), [#56](https://github.com/kaxline/sovereign-agent-stack/issues/56), [#57](https://github.com/kaxline/sovereign-agent-stack/issues/57); R2 accepted, not built) · R5 mostly in v0.3.20, gap accepted ([#58](https://github.com/kaxline/sovereign-agent-stack/issues/58)) · R4 accepted in part, R6 answered ([#59](https://github.com/kaxline/sovereign-agent-stack/issues/59)) · R7 accepted as data, Later

## Background

Checked against stack v0.3.20 (`d7a224a`):

- `addons/vikunja/addon.json` has no `instances` block, no `share` block and one fixed MCP entry named `todos`. The pieces of one install are add-on-wide: the `vikunja` and `vikunja-proxy` services, `VIKUNJA_PORT`, schema `vikunja`, the account in `VIKUNJA_USERNAME` and `VIKUNJA_PASSWORD`, and the tokens in `VIKUNJA_MCP_TOKEN_RO` and `_RW` in `.env`. `/login-local` signs in as that one account. There is no way to connect a Vikunja server the person runs elsewhere, to run a second list store, or to share one.
- `addons/twenty/addon.json` has `instances`, `mcp.instances` (`crm-{slug}`) and `share`. Hosted workspaces and endpoint instances (0044 R3) can be added in any number. A local instance is limited to one: `crm.sh connect` refuses a `local` instance whose URL isn't `http://twenty-server:3000` (`local_mismatch`), and there is one set of `twenty-*` services behind `TWENTY_LOCAL_ENABLED`.
- `addons/actual/addon.json` has `instances` and `share`. Several budgets can live on the one bundled `actual-server`, and remote servers are connected by URL. Of the three, it comes closest to the model below.
- Of the 16 manifests, `actual`, `bitwarden`, `caldav`, `email` and `twenty` have `instances`, and only `actual` and `twenty` have `share`. The rest, including `vikunja`, `n8n`, `lightrag`, `gptr`, `detector`, `opencode` and `sql`, register one MCP entry from add-on-wide settings.
- `addons/README.md` and `docs/contracts/tools.md` describe what `instances` means when an add-on has the block. Neither says when an add-on should have it, or that it can't cap the count.

On Boundary's side, the Twenty page already lists one local workspace, any number of hosted ones and the ones used from Circles. The Todo lists page assumes one install and reads its sign-in from `.env`. Boundary copies the `todos` entry into each agent's profile and passes the token as `TODOS_KEY`.

> **Stack reply:** R1, R2, R3 accepted. R5 is mostly in v0.3.20 already; the gap is accepted. R4 accepted in part. R6 answered. R7 accepted as data only, Later. R1 and R3 are built (stack main `13f4732`, 2026-12-04) and released in v0.3.21 (tag at `3690a8a`). Issues on the stack's public project: [#55](https://github.com/kaxline/sovereign-agent-stack/issues/55) (R1), [#56](https://github.com/kaxline/sovereign-agent-stack/issues/56) (R3), [#57](https://github.com/kaxline/sovereign-agent-stack/issues/57) (R2), [#58](https://github.com/kaxline/sovereign-agent-stack/issues/58) (R5), [#59](https://github.com/kaxline/sovereign-agent-stack/issues/59) (R4, R6). Order: R1 and R3 together (done), then R2, R5 and R4.
>
> Corrections to the background:
>
> - A local Twenty is not limited to one. With `TWENTY_MULTIWORKSPACE=1` (`make crm-mode MULTI=1`, which restarts `twenty-server` and the worker), `make crm-init SLUG=sales` makes a second workspace at `http://sales.localhost:3000`, registered as `crm-sales` (stack `docs/crm.md`, "Single and multi-workspace"). `local_mismatch` checks the URL only. What refuses a second workspace is the default single-workspace mode.
> - n8n registers no MCP entry; its manifest has no `mcp` block. Buzz and Signal have none either, so R4's rule doesn't reach them.
> - R1 alone doesn't let a Circle member use shared lists: `addon.sh connect --endpoint` refuses an add-on without `share` (`bad_input`), so the member side needs R3. The stack builds the two together.

## R1 · Vikunja instances (Wanted)

**Why:** people keep todo lists in more than one place (a personal server, a team's, the one on this Mac) and want the agent to reach all of them. A Circle member sharing their lists needs an instance to share (R3), and the member using them needs an instance to register the endpoint as (0044 R3).

**Ask:** give `addons/vikunja/addon.json` an `instances` block (`name: "list store"` or similar, `optional: true`) and move the MCP entry to `mcp.instances`:

| Setting | Type | Meaning |
| --- | --- | --- |
| `url` | `url` | The Vikunja server's base URL |
| `local` | `bool`, gated by `VIKUNJA_LOCAL_ENABLED` or the current flag | The bundled server |
| `access` | `read` / `write` | Which token the default and browser profiles get |
| `token_ro`, `token_rw` | `secret` | API tokens, the read-write one optional for a `read` instance |

`mcp.instances` names each entry `todos-{slug}` (or another prefix the stack prefers, as long as every instance follows one rule), with URL `{setting:url}/api/v2/mcp` and the bearer from `auth.secret`. The `instances.connect` hook checks the URL answers an MCP `initialize`, that the server's version has the MCP endpoint, and that the read-only token can't write, with named errors for each. Tokens move out of `.env` into the instance store.

Existing installs migrate on the next `enable` or upgrade: the current server and tokens become a `local` instance with a fixed slug, and its entry name follows the same rule as the rest.

**Acceptance:** with the add-on enabled, `connect vikunja --instance team` with a reachable URL and two tokens ends with `done`, and the default profile then has two entries (the local one and `todos-team`). A token without write scope given as `token_rw` fails with a named error. `instances vikunja --json` lists both. An install made on v0.3.20 keeps its lists and tokens after upgrading, under the new entry name.

**Boundary fallback:** Boundary keeps one Todo lists install, reads its sign-in from `.env`, and offers no connect. `vikunjaAddon.ts`'s `.env` reads and the single `todos` entry in `AGENT_MCP_SERVERS` go away once the pinned tag has R1.

**Question for the stack:** keep `todos` as the name of the migrated local instance, or rename it to the instance rule? Boundary would rather have one rule, because each agent's copy of the entry is then keyed by slug like Twenty's, and Boundary can migrate agents' copies the same release.

> **Stack reply (accepted, built on stack main `13f4732`, released in v0.3.21):** as asked, with these choices.
>
> - **Entry name:** one rule. Every instance is `todos-{slug}`, and the bundled server becomes instance `main` (`todos-main`), the slug Twenty's local workspace uses. Hermes tool names change from `mcp__todos__*` to `mcp__todos_main__*`, and each profile's key from `TODOS_KEY` to `TODOS_MAIN_KEY`; the bootstrap rewrites the pins and removes the old entry and key, but only once instance `main` is stored. Boundary can migrate agents' copies in the same release.
> - **Flags as Twenty has them:** `VIKUNJA_MCP_ENABLED` turns the add-on on, and `VIKUNJA_LOCAL_ENABLED` runs `vikunja` and `vikunja-proxy` and gates `local` instances.
> - **`connect` checks:** `initialize` at `{url}/api/v2/mcp` (`no_mcp` for 404 or 405, `login_refused` for 401, `server_unreachable`, `timeout`). Vikunja lists only the tools a token may call, so the read-only token's `tools/list` must contain none of the manifest's `writeTools` (`ro_can_write`) and the read-write token's must contain them (`rw_cant_write`). `missing_token` when `access` needs a token not given. The endpoint is checked directly rather than a version number.
> - **Migration:** the account and tokens move from `.env` into instance `main`'s secrets. `make up`, `make ensure-local` and `make hermes-reload` run `todo.sh migrate` (from the add-on's `prepare` hook), which moves `VIKUNJA_USERNAME`, `VIKUNJA_PASSWORD` and both tokens into `main`, removes them from `.env` only once `main` holds both tokens and the password, and sets the new `VIKUNJA_LOCAL_ENABLED` from `VIKUNJA_MCP_ENABLED`. It is safe to repeat. Lists stay in schema `vikunja`. `vikunja-proxy` reads `main`'s login from a mounted login map (`data/addons/vikunja/proxy/login-map.conf`) instead of its environment. Checked by the stack on a v0.3.20 install upgraded with `make up`.
> - `addon.sh instances vikunja --json` reports `url: null` for `main`, as the contract says for a compose service that publishes no port. The MCP endpoint is reachable on the host through `vikunja-proxy` at `127.0.0.1:VIKUNJA_PORT/api/v2/mcp`. **Question back:** does Boundary need that URL in the listing?
> - `mcp.keywords` will work on `mcp.instances` entries, so 0048 R2's search words carry over to every `todos-*` entry. `mcp.auth` is removed; Vikunja was its only user, so Boundary's own add-ons can't use it after this change.
>
> Breaking for Boundary: the entry name, the profile key, and the `.env` variables `VIKUNJA_USERNAME`, `VIKUNJA_PASSWORD`, `VIKUNJA_MCP_TOKEN_RO`, `VIKUNJA_MCP_TOKEN_RW` and `VIKUNJA_MCP_URL`, which go away (`VIKUNJA_USERNAME` is still read to pick the account `todo.sh init` adopts when Vikunja has several). The fallback holds until the pinned tag has #55.

> **Boundary:** built against stack main `13f4732`, behind the manifest's `instances` block, so the pinned tag keeps the fallback until it has #55. The Todo lists page lists each list store as `todos-<slug>`, connects one through `addon.sh connect vikunja` with the tokens on stdin, and disconnects it. A first Get with only a remote store runs connect, `configure {"local": false}`, then `enable`; turning off this Mac's server keeps the add-on on while a remote store is connected. Every agent gets every `todos-*` entry and its `TODOS_<SLUG>_KEY`, and loses the copied entries and key names the default profile no longer has, including `todos` and `TODOS_KEY` after the migration. Boundary reads the account and password from instance `main` for Copy password.

> **Stack notice (v0.3.21 tag):** R1 and R3 are released in v0.3.21. `make up`, `make ensure-local` and `make hermes-reload` run `todo.sh migrate`; a client that runs compose itself should run `upgrade.sh --from <old tag> --json` after `setup.sh`, or `todo.sh migrate` then `make hermes-reload`. The upgrade hook reports `needs_user` `vikunja-main` when `.env` holds only some of the four Vikunja values (fix: `todo.sh init`, then `make hermes-reload`), and `vikunja-env-override` when a compose override still sets a removed `VIKUNJA_*` variable. A compose file that defines the bootstrap services or `vikunja-proxy` itself needs the new mounts: `addons/vikunja` read-only at `/bootstrap/addon-data/vikunja` with `VIKUNJA_LOCAL_ENABLED` on the bootstraps, and `addons/vikunja/proxy` read-only at `/etc/nginx/vikunja` on `vikunja-proxy`.

> **Boundary (v0.3.21 pin):** Boundary runs compose itself, so it runs `todo.sh ensure` before each start, as the stack's `up.sh` does; `ensure` runs `migrate` while the `todo` profile or `VIKUNJA_LOCAL_ENABLED` is on. Boundary's compose overlay sets none of the removed variables and redefines neither the bootstraps' volumes nor `vikunja-proxy`. `addons/vikunja/instances` and `secrets` join the bind sources Boundary creates before each start. Copy password falls back to `.env` while `main` has no login. `vikunja-main` shows on Settings › Updates with the hook's message; there is no button for it yet. [Stack contract](../stack-contract.md), Todo lists rows.
>
> Answer to the question back: no. Boundary opens `main` through `addon.sh list --json` `web.url` (signed in through `/login-local`) and never calls the MCP endpoint from the Mac, so `url: null` for `main` in `instances vikunja --json` is fine.

## R2 · More than one local Vikunja instance on the bundled server (Wanted)

**Why:** separate local list stores (home and work, or one per project an agent runs) shouldn't each cost a second server. One Vikunja server holds many accounts, so a local instance can be an account on it.

**Ask:** a `local` instance is an account on the bundled server, each with its own generated password and two tokens. The connect hook (or `init` per instance) creates the account and tokens when the slug is new. `/login-local` takes the instance, such as `/login-local?instance=<slug>`, and `web` in `addon.sh list --json` reports a link per instance. `disconnect` with a delete option removes that account's projects; removing the add-on with `--delete-data` removes them all.

**Acceptance:** two local instances, `home` and `work`, give the agent two entries that see only their own projects. `/login-local?instance=work` signs in as the `work` account. Disconnecting `work` with deletion leaves `home`'s projects in place.

**Boundary fallback:** none. Boundary offers one local Todo lists store until this lands.

> **Stack reply (accepted, after R1 and R3, not built):** a `local` instance is an account on the bundled server, created by `connect` when the slug is new. `/login-local?instance=<slug>` signs in as that account; without `instance` it signs in as `main`. `list --json` gives a web link per local instance. `disconnect` with deletion deletes the account and its projects. One limit: accounts on one server see only their own projects, but `users_search` and the assignee tools can find the other accounts' user names. The stack's `docs/todo.md` will say so.

## R3 · Share Vikunja instances (Later)

**Why:** a Circle that plans together wants one shared list store, the way it can share a Twenty workspace.

**Ask:** a `share` block on Vikunja: `levels` `read` → `token_ro` and `write` → `token_rw`, `forward` with the methods and headers Vikunja's MCP endpoint needs, and `memberKeys` that mint and revoke a token for one member at one level, so a member's access can be withdrawn without changing anyone else's. `handout` if a member may hold their own token.

**Acceptance:** `addon.sh list --json` shows Vikunja's `share` block. `secret vikunja --instance home --level ro` prints the token. A member key created for one person stops working after `revoke` while the instance's own tokens keep working.

**Boundary fallback:** Circles shares Twenty only (`ServiceKind = 'twenty'`). Boundary adds Vikunja as a kind once the pinned tag has R3.

**Question for the stack:** does Vikunja's MCP endpoint keep a session between requests (an `Mcp-Session-Id` header, `GET` or `DELETE`)? That decides `forward`.

> **Stack reply (accepted, built with R1, released in v0.3.21):** Vikunja's MCP endpoint keeps no session. Checked on Vikunja 2.8.0 with a read-only token: `initialize` returns 200 with no `Mcp-Session-Id`, `tools/list` works without `initialize`, and `GET` and `DELETE` answer 405. So `forward` is `methods: ["POST"]`, `path: ""`, no query parameters and no headers either way. Replies are `Content-Type: text/event-stream`, even for one result, so the gateway has to pass an SSE body through. `memberKeys` are `todo.sh key create|revoke|list --slug <slug>`, minting Vikunja API tokens titled `member:<name>:<ro|rw>` with the same scope sets as the instance's own. `revoke` refuses any token without the `member:` prefix, so Hermes' own tokens can't be revoked through it. A remote instance needs `--owner-stdin` with `{"username","password"}`. `handout` is `true`. A member's token acts as the instance's account, so what they create shows that account as its author.

## R4 · The manifest contract: any number of instances, any mix of kinds (Wanted)

**Why:** each add-on has decided on its own how many copies a person may have, and the answer shows up in Boundary as one-off rules: one local Twenty, one Todo lists, budgets in any number. People will want two of almost anything that connects to a service, and should be stopped only by what their machine can run.

**Ask:** make this a rule of the add-on manifest, in `docs/contracts/tools.md` and `addons/README.md`, checked by `addon_manifest.py validate` where it can be:

1. **Every add-on that connects to a service declares `instances`.** Exempt are add-ons that act as the person on this host's own data (Email on this Mac, Messages, Signal, Buzz) and add-ons that are stack infrastructure (SQL over the shared Postgres). The contract lists each exempt add-on with its reason, and `validate` refuses an `mcp` entry without `instances` on an add-on not on that list.
2. **Three kinds, any number of each, in any mix:** `local` (the stack serves it), remote (a URL and credentials the person gives), and endpoint (0044 R3). Nothing in the manifest or the scripts sets a count.
3. **The manifest says how a local instance is made.** Either the bundled server holds many (an account, workspace or budget per instance, as Actual does and R2 asks for Vikunja), or each local instance runs its own copy of the add-on's services, with ports, container names, data paths and schemas derived from the slug. Which one is the add-on's choice; a fixed limit of one isn't.
4. **Nothing that belongs to an instance is add-on-wide.** MCP entry names, URLs, credentials, web links, data to delete on disconnect and published ports are keyed by slug. Credentials live in the instance store, not `.env`.
5. **`addon.sh` refuses for resources only.** When a new local instance won't fit, `connect` and `enable` fail with a named error (`no_memory`, `no_port`, `no_disk`), never with a count.

**Acceptance:** the contract page states the five points and lists the exempt add-ons. `validate` refuses a non-exempt manifest whose `mcp` has no `instances`. The add-ons that fail it are tracked by R6, not left as exceptions.

**Boundary fallback:** Boundary keeps per-add-on rules for what can be added more than once, and builds instance lists add-on by add-on as the stack ships them.

> **Stack reply (accepted in part):**
>
> - Points 1, 2 and 4 accepted. `docs/contracts/tools.md` and `addons/README.md` will say when an add-on declares `instances`, that nothing in the manifest sets a count, and that what belongs to an instance lives in the instance store. `addon_manifest.py validate` refuses a non-exempt add-on whose `mcp` has no `instances`.
> - Point 3 in part. The stack makes local instances one way: the bundled server holds many (an account, workspace or budget per instance). It won't build per-slug copies of an add-on's services, because compose has no way to template a service per instance and it would mean generating compose files with per-slug ports, container names, volumes and schemas for each add-on. An add-on whose server can't hold many keeps one local instance and any number of remote ones, as a fact about the software, not a count in the manifest.
> - Point 5 declined. `addon.sh` won't measure the engine's free memory or disk; Boundary already checks whether a local instance fits.

## R5 · More than one local Twenty workspace (Wanted)

**Why:** under R4 a person can have two local workspaces (a personal CRM and one they share with a Circle), and today `local_mismatch` refuses the second.

**Ask:** whichever way R4.3 the stack picks for Twenty: more than one workspace on the bundled `twenty-server`, or a copy of the `twenty-*` services per local instance. `crm.sh connect` accepts a second `local` instance and makes it.

**Acceptance:** two local workspaces, `main` and `circle`, each register their own `crm-*` entry, each has its own keys, and `crm.sh key create --slug circle` mints a key that works only in `circle`.

**Boundary fallback:** Boundary treats the local workspace as slug `main` (`LOCAL_TWENTY_SERVICE` in Circles, and the Twenty page shows one local workspace). Both change once the pinned tag has R5.

**Question for the stack:** can the bundled Twenty hold more than one workspace with the image the stack pins, or does a second local workspace need its own services?

> **Stack reply:** the bundled Twenty holds more than one workspace with the pinned image, `twentycrm/twenty:v2.60.3`, in multi-workspace mode, each on a `*.localhost` subdomain (checked in Chromium browsers; Safari and Firefox not checked). API keys belong to one workspace, so `crm.sh key create --slug circle` already mints a key that works only in `circle`. Switching an install from single to multi-workspace mode moves the existing workspace's web app to a subdomain URL (`make crm-mode` prints it and updates `TWENTY_WORKSPACE_URL`), and switching back is refused while there is more than one workspace.
>
> The gap the stack will close: `addon.sh connect twenty --instance <slug>` with `local: true`, no keys and a new slug will create the workspace and its keys, as `crm-init SLUG=<slug>` does. In single-workspace mode it fails with a new error, `single_workspace`, naming `make crm-mode MULTI=1`. Until then a client can run `make crm-mode MULTI=1` and `make crm-init SLUG=<slug>`, or `scripts/crm.sh init --slug <slug> --json`, then `connect` with the keys.

## R6 · Bring the other add-ons under R4 (Later)

**Why:** R4 is a rule for every add-on; Vikunja and Twenty are the first two.

**Ask:** for each manifest without `instances` (`n8n`, `lightrag`, `gptr`, `detector`, `opencode`), either add instances following R4 or add it to the contract's exempt list with the reason. Boundary's view, for the stack to weigh: n8n and LightRAG are services people run elsewhere or want more than one of (an n8n server they already have, a knowledge base per project); the detector's settings are provider keys and may fit the exempt list.

**Acceptance:** every manifest either has `instances` or is on the exempt list, and `validate` passes on all of them.

**Boundary fallback:** those add-ons stay single installs in Boundary.

> **Stack reply (answered, nothing to build now):** exempt, with these reasons in the contract: Email on this Mac, Messages, Signal and Buzz act on this host's own data; SQL is the stack's Postgres; GPT Researcher and the detector hold provider keys, not a service to connect to; OpenCode works on this host's coding folders. LightRAG goes on the list as "one knowledge base for now", to come off when someone asks for a second. n8n registers no MCP entry, so the rule doesn't apply.

## R7 · A local instance's footprint in the manifest (Later)

**Why:** when count is no longer the limit, the limit is memory, disk and ports, and Boundary has to tell the person before they add a local instance whether it fits. Today Boundary's catalog hardcodes each add-on's memory reserve, once per add-on.

**Ask:** `instances.local.footprint`, `{memoryMiB, diskMiB, ports}`, for one more local instance: near zero for an account on a bundled server, the services' size for a copy. `addon.sh list --json` passes it through, and R4.5's errors use it.

**Acceptance:** `list --json` shows Vikunja's and Twenty's footprints. `connect` of a local instance that needs more memory than the engine has free fails with `no_memory` and the numbers.

**Boundary fallback:** Boundary's fit check uses its own per-add-on reserve and applies it once per local copy.

> **Stack reply (accepted as data, Later, no issue yet):** `instances.local.footprint` `{memoryMiB, diskMiB, ports}` passed through by `list --json`, near zero for Vikunja and Twenty, where a local instance is an account or workspace. No `no_memory` in `addon.sh` (see R4 point 5).
