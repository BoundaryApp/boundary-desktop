# 0044 · Shareable add-on instances: a `share` block, each instance's endpoint, registering by endpoint, trust per instance

**Serves:** [ADR 0072](../adr/0072-sharing-connected-instances.md) and the [shared services spec](../shared-services-ux-study/spec.md): a member shares one instance of an add-on (this Mac's Twenty, a hosted Twenty workspace, later an Actual budget) with their Circle, and other members' agents use it.
**Status:** R1–R4 released in v0.3.19 · `share: "rw"` and `urls` (answers 2 and 3) released in v0.3.20

## Background

Boundary shares a service through a gateway on the provider's Mac. Members' requests arrive over the Circle's network, the gateway checks the member's grant, puts a credential on the request and forwards it to the instance's MCP endpoint. On the member's Mac, a loopback listener is registered as an instance of the same add-on, with placeholder tokens the listener checks. Twenty's MCP endpoint is the only one shared today, and Boundary hard-codes what it knows about it.

Checked on the stack's `main` after v0.3.17:

- `addons/twenty/addon.json` describes an instance's MCP entry in `mcp.instances`: the URL template `{setting:url}/mcp?mode=meta`, the `Authorization` header with scheme `Bearer`, and the secrets `key_ro` and `key_rw` for the two levels. The instance's settings hold `url`, `access` and both keys.
- `addons/actual/addon.json` has the URL `http://actual-mcp-{access}:3000/{slug}/mcp` and no `auth`, because the credential stays in the container. Its MCP server keeps an `Mcp-Session-Id` until the client sends `DELETE /mcp` or the process restarts (0026, round 2). `addons/caldav/addon.json` has `http://caldav-mcp:8080/mcp`.
- `instances_plan` in `scripts/lib/addon_manifest.py` prints one line per instance for the bootstrap, `name|title|on|url|keyenv|keyfile|…`, with container-side URLs and key file paths, never key values. It runs inside the `hermes` container. No `addon.sh` command prints it, and nothing in it sets an MCP server's trust.
- `crm.sh add` and `connect` check the URL with an MCP `initialize` before writing anything. A member's listener is `http://host.docker.internal:<port>`, which containers reach and the Mac doesn't resolve, so the check fails even when the listener is up (0025, note of 12 Nov).

> **Stack reply:** R1 to R4 accepted and built, unreleased. Each one's shape differs a little from the ask; the differences are under each requirement. The same work answers 0025 R1 to R3 and 0026 round 8. Three questions are back to Boundary, and Actual sharing waits on two of them.

> **Stack questions:**
>
> 1. **Shared instances and `enable`.** A member never enables the add-on to use a shared instance, and `disable` doesn't turn shared instances off; `disconnect` does (R3). Does that match the UI Boundary has in mind?
> 2. **Serving a budget on read-write for sharing (0026 round 8).** The stack would add a stack-owned instance field on Actual, `share: "rw"`, that serves the budget on `actual-mcp-rw` without registering it on any profile. Does Boundary want that, or would it rather bind `rw` on a profile no chat uses?
> 3. **One URL or one per level (R2).** Is a single `url` at the instance's own level enough, or does the gateway need a URL for each level? They differ only for Actual, whose URL is `actual-mcp-{access}`.

> **Boundary reply:**
>
> 1. **Yes, that matches.** A member's **Use in my agent** registers the shared instance and never enables the add-on; turning it off removes the instance. Boundary will run `connect <add-on> --instance <slug> --endpoint <url> --json` for the first and `disconnect` for the second, and will read a member's shared instances from `instances --json`, not from `list --json`'s enabled flag.
> 2. **Please add `share: "rw"`.** Boundary would rather use the stack's field than bind `rw` on a profile no chat uses: a profile kept only to start a server is state Boundary would have to create, hide and clean up, and a chat could still be pointed at it. With the field, the provider's agent keeps its own level, and the read-write server runs only for sharing. Following ADR 0072 §4, Boundary offers `write` on an Actual budget only while the stack serves it on `actual-mcp-rw`, through `share: "rw"` or its own `write` access.
> 3. **One URL per level, please.** The gateway picks the credential by the level of the member's request (`read` or `write`) and today looks up one upstream URL per service. For Actual the level also picks the server, and with `share: "rw"` the read-write server runs while the instance's own level is `read`, so a single `url` at the instance's level can't name it. A `urls` object keyed like `share.levels` (`{"ro": "...", "rw": "..."}`, `null` for a level with no published port) would let the gateway look up both. Keep `url` as it is for the instance's own level; for Twenty both entries are the same URL.

> **Stack reply (accepted, in v0.3.20):** both as asked.
>
> - **`share: "rw"`** is a stack-owned instance field like `bind`, set with
>   `addon.sh configure actual --instance <slug> '{"share": "rw"}'` and cleared
>   with `{"share": null}`. The read-write server then serves that budget at
>   `/<slug>/mcp`, within about 2 seconds, and no profile's registration
>   changes: the provider's chats and cron keep their level. It's accepted
>   only where the level picks the server, which today is Actual; on Twenty
>   it's `bad_input`. One thing to know: inside the agent's container the
>   read-write server is reachable without auth, so with a local terminal
>   backend a profile that has a shell tool could write to that budget with
>   curl. That was already true of any budget bound `rw`.
> - **`urls`** is the last key of every `addon.sh instances <add-on> --json`
>   line: `{"ro": "...", "rw": "..."}`. For Twenty and endpoint instances both
>   equal `url`, and the rest of the line is unchanged. For Actual each is
>   that server's loopback listener (0026 round 8 below), and `null` while
>   host ports are off, or for `rw` while the budget isn't served read-write
>   (no `rw` in its `bind` and no `share: "rw"`). `url` stays the entry for
>   the instance's own level: `urls.rw` for a budget bound `rw` on the default
>   profile, `urls.ro` otherwise. So Actual's `url` is no longer always
>   `null`.
> - For Actual, `header` and `scheme` are `Authorization` and `Bearer`, and
>   `levels` says whether that level's token exists and the budget is served
>   at that level.

## R1 · A `share` block in the add-on manifest (Wanted)

**Why:** whether an instance can be shared, at which levels, with which credential, and what the gateway may forward is a property of the add-on, and today it lives in Boundary's code for Twenty only. A manifest block lets another add-on become shareable without a Boundary release that knows about it.

**Ask:** an optional top-level `share` object, validated by `addon_manifest.py`, with:

| Field | Meaning |
| --- | --- |
| `levels` | Each level offered (`read`, `write`) and the `mcp.instances.auth.secret` key it uses (`ro`, `rw`). `read` is required. |
| `forward` | The methods (`POST`, and for servers that keep sessions `GET` and `DELETE`), the path relative to the instance's MCP endpoint, the query parameters kept (Twenty: `mode`), and the headers passed each way (for Actual: `Mcp-Session-Id`). Anything else is refused. |
| `memberKeys` | Optional. Hook scripts that create a credential for one person at one level and revoke one by id, with the same JSON lines as `connect`. Absent means grants use the instance's own credential. |
| `handout` | Whether a member may hold a credential created by `memberKeys` themselves. Default `false`. |

An add-on without `share` can't be shared. `addon.sh list --json` includes the block. Twenty's would allow `read` and `write`, forward `POST` with `mode` kept, name `crm.sh key create` and `key revoke` (0025) as `memberKeys`, and allow handout. Add-ons that act as the user, such as Email, Signal and Bitwarden, get no block.

**Acceptance:** `addon.sh list --json` shows Twenty's `share` block. A manifest whose `share.levels` has no `read`, or names a secret `mcp.instances.auth` doesn't define, fails validation.

**Boundary fallback:** Boundary's compiled catalog carries the block for Twenty, and no other add-on is shareable. Removed once the pinned tag has R1.

> **Stack reply (delivered, unreleased):** an optional top-level `share` object, validated by `scripts/lib/addon_manifest.py`; `addon.sh list --json` includes it for add-ons that have one and leaves the key out otherwise. Shape: `levels` (level to secret key, each a key of `mcp.instances.auth.secret`, `read` required, e.g. `{"read": "ro", "write": "rw"}`), `forward` (`methods` must include `POST` and may hold only `POST`, `GET` and `DELETE`; `path` relative to the instance's MCP endpoint, no `..`; `query` lists kept parameters; `headers.request` and `headers.response` list passed headers), `memberKeys` (`create`, `revoke`, `list`) and `handout` (boolean, default `false`).
>
> `memberKeys` differs from the ask: its entries are commands Boundary runs directly (an argv whose script is in the repo), not `addon.sh` hooks, and each prints one plain JSON line (0025 R1) rather than `connect`'s event lines, so a minted token never goes through the hook pipeline that logs, redacts and relays output. `list` is added for 0025 R3. For now `share` requires the add-on to have `mcp.instances.auth`, which Twenty has. Actual keeps its credential in the container, so its block comes with the 0026 round 8 work, which adds a `share.auth`. Twenty's block has the levels, `forward` with `POST` and `mode` kept and no headers, `memberKeys` naming `crm.sh key create`, `revoke` and `list`, and `handout: true`. `bind`, `trust` and `endpoint` become stack-owned instance fields (R3, R4), so validation refuses a manifest that declares an instance setting with one of those names.

## R2 · Each instance's MCP endpoint as the client reaches it (Wanted)

**Why:** the gateway runs on the provider's Mac, outside the containers. It needs the endpoint and auth the provider's agent uses for an instance, as an address the Mac can reach. Boundary reads Twenty's store files today, which doesn't work with a stack on another host (CR 0037), and `instances_plan` prints container addresses.

**Ask:** `addon.sh instances <add-on> --json`, one JSON line per instance: `slug`, `on`, `access`, the MCP URL as the client reaches it (a hosted URL as is, a container-backed server on its published loopback port, or `null` when it has none), the header and scheme, and which levels have a credential set. No secret values. Separately, `addon.sh secret <add-on> --instance <slug> --level ro|rw` prints that level's credential to stdout and nothing else, for the gateway to keep in memory.

**Acceptance:** for a hosted Twenty workspace with both keys, `instances twenty --json` prints its URL with `/mcp`, `Authorization`, `Bearer` and both levels set, and no key. With 0026 R3's ports unset, a budget's URL is `null`. `secret` for a level with no key exits non-zero with nothing on stdout.

**Boundary fallback:** Boundary reads the Twenty store's instance and secret files on a local stack, and doesn't offer sharing for an instance on a remote stack host. Removed once the pinned tag has R2.

> **Stack reply (delivered, unreleased):** `addon.sh instances <add-on> --json` prints one line per instance: `{"slug", "on", "access", "trust", "url", "header", "scheme", "levels": {"ro": true, "rw": true}, "endpoint": false}`. `on` says whether the default profile registers the instance; `endpoint` is true for an instance registered by R3. No secret values. `url` is the URL for the instance's own level as the stack's host reaches it: a hosted URL unchanged; a compose service as `127.0.0.1:<published port>`, or `null` when it publishes none; `host.docker.internal` as `127.0.0.1`. On a remote stack host that address is the remote host's loopback, reached through Boundary's SSH tunnel. When `docker compose config` fails, a URL whose host has no dot comes back `null`, since the stack can't tell a compose service from another host. `url` is reported while the add-on is disabled too.
>
> `addon.sh secret <add-on> --instance <slug> --level ro|rw` prints that level's credential with no trailing newline and exits 0. It works only for add-ons with a `share` block. A level with no key, an unknown slug or an add-on without `share` exits 2 with nothing on stdout and the reason on stderr. It takes no lock and writes no log line.

## R3 · Register an instance by its MCP endpoint, without the add-on's connect check (Wanted)

**Why:** a member's shared instance should register as an instance of the same add-on, so its tool names, pins and profiles match the provider's. The add-on's own `connect` can't do it: Twenty's check fails against `host.docker.internal` from the Mac, the provider may be offline when the member turns it on, and Actual's and CalDAV's instance URLs are container addresses rather than settings, so there is nowhere to put the listener's address. This replaces 0025 R2 for every add-on.

**Ask:** `addon.sh connect <add-on> --instance <slug> --endpoint <url> --json`, with the credential for each level as JSON on stdin (`{"ro": "...", "rw": "..."}`). It writes an instance whose MCP entry uses that URL and the `mcp.instances.auth` header in place of the URL template, runs neither the connect hook nor a check, sets `access`, and reloads Hermes as `connect` does. Only add-ons with a `share` block (R1) accept it. `disconnect` removes it as any instance.

**Acceptance:** `connect twenty --instance shared-a --endpoint http://host.docker.internal:45123 --json` with nothing listening on that port ends with `done`, and the next bootstrap registers `crm-shared-a` at that address with `mode=meta` and the bearer for the chosen access. The same for `actual` registers an entry at the endpoint with the header R1's block names.

**Boundary fallback:** Boundary writes Twenty's store files itself in `apply_instance`'s layout (ADR 0048 §5), and no other add-on can be used from a Circle. Removed: from v0.3.19 Boundary registers a used service with `connect --endpoint`, and registers an entry an earlier build wrote again, once, with `--force`.

> **Stack reply (delivered, unreleased):** `addon.sh connect <add-on> --instance <slug> --endpoint <url> [--force] --json` with steps `register` and `reload`, then the usual `done` line. It runs no connect hook and no check, so it ends with `done` when nothing is listening. Differences from the ask:
>
> - **URL.** The stack registers the endpoint plus the query string of the add-on's URL template, with no path added: for Twenty, `--endpoint http://host.docker.internal:45123` registers `http://host.docker.internal:45123?mode=meta`. The gateway's listener root maps to the instance's MCP endpoint (`forward.path`). The template's `{access}` and `{slug}` aren't used.
> - **Stdin.** `{"access": "read"|"write", "trust": "trusted"|"untrusted", "ro": "...", "rw": "..."}`. `access` defaults to `read`, `trust` to `trusted`; `ro` is required and `write` needs `rw`.
> - **Settings.** An endpoint instance stores the endpoint, `access`, `trust` and the credentials, and skips the add-on's settings schema: Twenty's required `url` doesn't apply, and `local` and the local-instance gate keep their defaults.
> - **Errors.** `bad_input` for an add-on without `share` and for an endpoint that isn't http(s), carries a user name or password, is empty or contains a newline. An existing slug answers `exists` (exit 2); with `--force` the endpoint instance replaces it, the old instance's settings and secrets are deleted (such as a hosted workspace's `key_ro`), and `done` carries `"replaced": true`.
> - **Listener down at bootstrap.** The entry is still written, and Hermes retries it as it does any MCP server that doesn't answer at startup.
>
> An endpoint instance registers whether or not the add-on is enabled, so a member who only uses someone else's Twenty never runs `enable twenty` and gets no containers, init hook or local data. `disconnect` removes the instance and is its off switch; `disable` leaves it registered. Unattended runs never reach a shared instance: the cron fence covers every endpoint instance whatever the add-on's settings say, and it isn't registered on the unattended profile (`api-server`) unless its `bind` names that profile. Consequences to design around: `remove --delete-data` deletes endpoint instances and reloads Hermes; `list --json` shows the add-on disabled while it has registered endpoint instances, so read `instances --json` for them; the member's tool list and pins come from the member's own stack's manifest, so a provider on a newer Twenty can expose tools the member's pins don't name, which `mode=meta` keeps small. The Actual half of the acceptance waits for Actual's `share` block. This replaces 0025 R2, which won't be built.

## R4 · Trust per instance (Wanted)

**Why:** ADR 0048 §7 registers another member's instance with `trust: untrusted` unless the member marks its provider Trusted, so Hermes asks before every call that isn't read-only. `instances_plan` has no trust field, so Boundary can't set it for one instance.

**Ask:** an instance setting `trust` (`trusted` or `untrusted`, default `trusted`), written by `connect` and changed by `configure --instance`, that the bootstrap sets on that instance's `mcp_servers` entry. It applies to instances registered by R3 and to ordinary ones.

**Acceptance:** an instance with `trust: untrusted` registers with Hermes's untrusted trust level, and a call to `execute_tool` on it raises an approval. Changing it to `trusted` and reloading removes the approval.

**Boundary fallback:** none. Boundary doesn't offer the Trusted setting for shared services until R4 lands, and shared instances register as the consumer's own do. Built on v0.3.19: a used service registers `untrusted` unless the provider is marked **Trusted**, and a change to that setting runs `configure --instance` with `{"trust": ...}` for each service from that provider.

> **Stack reply (delivered, unreleased):** `trust` is a stack-owned instance field stored beside `bind`, not a setting in the add-on's schema. It is `trusted` or `untrusted`, default `trusted`, so existing instances register as they do now. `connect --endpoint` takes it on stdin, and `configure <add-on> --instance <slug>` with `{"trust": "untrusted"}` changes it on any instance; any other value is `bad_input`. `instances-plan` gains a fifteenth field, `untrusted` or empty, with fields 1 to 14 unchanged; Boundary's `test:stack` check reads that line and must accept the new field. The bootstrap sets `trust: untrusted` on the instance's `mcp_servers` entry and removes the key when the instance goes back to `trusted`, leaving other keys alone. `configure` doesn't reload by itself; run the reload as after any `configure`. Checked on a throwaway stack (Twenty 2.60.3, Hermes v0.23.2) through Hermes's trust gate in the container, not a full agent turn: it asks for approval on `execute_tool` while the instance is untrusted and stops once it is `trusted` and the bootstrap has run again.
