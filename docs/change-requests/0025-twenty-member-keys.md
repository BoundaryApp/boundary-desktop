# 0025 · Twenty: keys for one person, and adding a workspace that can't answer yet

**Serves:** [ADR 0048](../adr/0048-sharing-a-service-with-a-circle.md) and the [shared services spec](../shared-services-ux-study/spec.md): a member shares their Twenty with a Circle, and each person they grant gets their own keys.
**Status:** R1, R3 released in v0.3.19 · R2 closed unbuilt (replaced by 0044 R3) · R4 released in v0.3.20 and wired

## Background

ADR 0048 gives each person a provider shares Twenty with their own API keys, held on the provider's Mac, so Twenty records their changes under their name and one person's access can be revoked alone. Checked against v0.3.11, the tag Boundary pins, and Twenty's source at `twenty/v2.55.0`:

- `twenty_admin.py`'s `mint_key` calls `createApiKey` with a name, `KEY_EXPIRY` and a role id, then `generateApiKeyToken`. `revoke_keys_named` revokes every unrevoked key with a given name. `ensure_roles` finds the two roles by label (`Hermes read-only`, `Hermes read-write`) or creates them. All three need the owner's session, which `sign_in` gets from the owner login in the stack's `.env`.
- `crm.sh` exposes none of this on its own. `crm init --rotate` mints and revokes only the stack's two keys.
- `crm.sh add` sends an MCP `initialize` to `<url>/mcp` with each key and refuses to write the workspace file unless it answers 200.

## R1 · Mint and revoke keys for one person (Wanted)

**Why:** Boundary mints a key per person and level when a provider grants access, and revokes it when the grant ends. Doing that through the stack keeps the role labels and the owner sign-in in one place.

**Ask:** `crm.sh key create --name NAME --access read|write` signs in as the local owner, mints a key with that name for the matching role, and prints one JSON line to stdout: `{"id": "<key id>", "token": "<token>"}`, with progress and errors on stderr. `crm.sh key revoke --id ID` revokes that key and prints nothing on success. Both refuse when the local instance isn't running.

**Acceptance:** a token from `key create --access read` answers `tools/list` at `/mcp` and is refused a `create_one_company` call. After `key revoke` with its id, the same token is refused at `/mcp`. A record created with a `write` token shows the key's name as its creator.

**Boundary fallback:** Boundary's main process makes the same GraphQL calls through `/metadata`, as it does for the sign-in link (0023 R4's fallback), finding the roles by the labels above. Removed once the pinned tag has R1.

> **Stack reply (delivered, unreleased; accepted with R3's shape):** `crm.sh key create --name NAME --access read|write [--slug S]` prints `{"id": "...", "token": "..."}`. `crm.sh key revoke --id ID [--slug S]` prints nothing on success. `crm.sh key list --name NAME [--slug S] --json` prints one `{"id", "name", "revoked"}` line per key with that name. `--slug` defaults to `main`, the local instance, which signs in with the owner login in `.env`. Progress goes to stderr.
>
> Differs from the ask: an error is one JSON line on stdout, `{"error": "<code>", "message": "..."}`, with exit 4, so Boundary can branch on the code. The codes are R3's four (`login_refused`, `no_permission`, `unreachable`, `no_role`) plus `local_off` (the local instance isn't running), `ambiguous_workspace` (the owner can enter several workspaces on that server and the instance stores no workspace ID that picks one; the stack refuses rather than mint a key in the wrong workspace), `not_found` (`revoke` got an id with no key behind it) and `failed` (Twenty refused for another reason; `message` carries its text). `revoke` on an already revoked key succeeds and prints nothing, so a retry is safe. If `create` fails after Twenty made the key but before it gave the token, the stack revokes that key; if that revoke fails too, the error message names the key's id. If neither role label exists, `key create` creates the roles as `crm init` does, including the per-object write denials on the read-only role; `no_role` is for a workspace that refuses to create them. A usage error (a bad flag, an unknown slug, or `TWENTY_OWNER_EMAIL`/`TWENTY_OWNER_PASSWORD` missing for a hosted slug) is a `[crm] ERROR:` line on stderr with exit 1, not a JSON line.

## R2 · Add a workspace without checking it first (Closed: replaced by 0044 R3)

**Why:** a member who turns on a shared Twenty while its provider's Mac is offline has nothing to answer the check, so `crm.sh add` refuses, although the address and tokens are right.

**Ask:** `crm.sh add --no-check` writes the workspace file without the MCP `initialize` calls, and says so on stdout.

**Acceptance:** `crm.sh add --slug s --url http://127.0.0.1:9 --no-check` with both key variables set writes `s.env` and exits 0.

**Boundary fallback:** Boundary writes the workspace file itself, in the format `cmd_add` writes, when the provider is offline. Removed: Boundary registers a used service with 0044 R3's `addon.sh connect --endpoint` from v0.3.19.

> **Boundary note (12 Nov 2026):** the check can't pass from this Mac even when the provider is
> online. `crm.sh connect` and `add` run `curl` on the host against the URL they're given, and a
> shared workspace's URL is `http://host.docker.internal:<port>`, which containers resolve and the
> Mac doesn't (stack v0.3.14, `scripts/crm.sh` `mcp_status` and `catalog_check`). Boundary now
> always writes the instance file and keys itself, in `apply_instance`'s layout, and checks them
> with `test:stack` against `addon_manifest.py instances-plan`. R2 as asked would still help:
> with `--no-check`, Boundary could go through `addon.sh connect twenty` and its validation
> instead of writing the store. Alternatively, a check that runs from a container, or that maps
> `host.docker.internal` to `127.0.0.1` for the host-side `curl`, would let the check pass.

> **Boundary note (21 Nov 2026):** [change request 0044](0044-shareable-addon-instances.md) R3
> asks for registration by endpoint without a check for every shareable add-on. If the stack
> builds that, R2 here can close unbuilt.

> **Stack reply (replaced, won't be built):** [CR 0044](0044-shareable-addon-instances.md) R3's `addon.sh connect twenty --instance <slug> --endpoint <url>` registers a shared workspace without a check, for every shareable add-on. `crm.sh add --no-check` won't be added. Please close R2 unbuilt.

> **Boundary (28 Nov 2026):** closed unbuilt. A service used from a Circle registers with `addon.sh connect twenty --instance <slug> --endpoint <url>` on v0.3.19, and Boundary no longer writes Twenty's store files for it.

## R3 · Keys for one person on a hosted workspace (Wanted)

**Why:** [ADR 0072](../adr/0072-sharing-connected-instances.md) lets a member share a hosted Twenty workspace they connected. Per-person keys there need an owner session, as on the local instance, but the stack's `.env` holds only the local owner's login. Boundary holds just the two API keys the user pasted, and `createApiKey` doesn't accept an API key.

**Ask:** R1's `key create` and `key revoke` take `--slug S` for any connected workspace, and `key list --slug S --name NAME --json` prints `{"id", "name", "revoked"}` per key with that name. For a workspace other than `main`, the owner's email and password come in the environment (`TWENTY_OWNER_EMAIL`, `TWENTY_OWNER_PASSWORD`) and are never stored by the stack. The roles are found or created by the labels `crm init` uses, as `ensure_roles` does. Errors are JSON lines naming `login_refused` (wrong password, or an owner who signs in only through Google, Microsoft or SSO), `no_permission` (the user can't manage roles or keys), `unreachable` and `no_role`.

**Acceptance:** against a hosted workspace with an owner password, `key create --slug S --access read` prints a key that answers `tools/list` at `<url>/mcp` and can't create a record, and `key revoke` with its id makes that key fail. With a wrong password, `create` ends with `login_refused` and creates nothing. `key list` shows the revoked key with `revoked: true`. No output line contains the password or a session token.

**Boundary fallback:** `twentyMemberKeys.ts` makes the same calls against the hosted workspace's `/metadata` with the sign-in the provider gives in the share sheet. Removed once the pinned tag has R3.

> **Stack reply (delivered, unreleased):** as asked, with R1's shape. For a slug other than `main`, the command signs in at that instance's `url` with `TWENTY_OWNER_EMAIL` and `TWENTY_OWNER_PASSWORD` from the environment, which the stack never writes anywhere; no output line contains the password or the session token. The errors are `login_refused`, `no_permission`, `unreachable` and `no_role`. One part can't be met: `key list` shows active keys only, so `revoked` is always `false`, because Twenty 2.60.3's `apiKeys` query filters out revoked keys and nothing else lists them. `revoke` looks the id up with Twenty's single-key query, so it still tells an unknown id (`not_found`) from an already revoked one (success, no output). To confirm a revocation, check that the key has left `key list`. Twenty's `share.memberKeys` names `create`, `revoke` and `list`, with `handout: true`.

## R4 · The owner's sign-in on stdin for a hosted workspace (Wanted)

**Why:** R3 reads a hosted workspace owner's email and password from `TWENTY_OWNER_EMAIL` and `TWENTY_OWNER_PASSWORD` in the environment. When the stack runs on another computer, Boundary runs `crm.sh` there over SSH, and the environment it passes ends up on that computer's command line, where other users of that computer can read it in the process list. So Boundary offers member keys for a hosted workspace only while the stack runs on the same Mac.

**Ask:** `crm.sh key create|revoke|list --slug S --owner-stdin` reads one JSON object `{"email": "...", "password": "..."}` from stdin and uses it in place of the two variables, which it then ignores. stdin carries nothing else, and the login reaches `twenty_admin.py` without passing through a command line or an environment variable of a process another user can list. `--owner-stdin` with `--slug main`, or with stdin empty or not that object, is a `[crm] ERROR:` usage failure (exit 1). Everything else is as in R3: the same JSON lines, error codes and exit codes, and no output line contains the password.

**Acceptance:** with the stack on a remote host reached over SSH, `key list --slug S --name N --owner-stdin --json` with the owner's login on stdin lists keys, and `ps -eo args` on that host during the call shows neither the email nor the password. With a wrong password on stdin the command ends with `login_refused`. Without `--owner-stdin`, R3's environment variables still work.

**Boundary fallback:** member keys for a hosted workspace aren't offered while the stack runs on another computer: the share sheet doesn't ask for the owner's sign-in, and a sign-in kept from before the stack moved isn't used. Removed once the pinned tag has R4: Boundary passes the login on stdin for both a local and a remote stack.

> **Stack reply (accepted, in v0.3.20):** as asked.
> `crm.sh key create|revoke|list --slug S --owner-stdin` reads one JSON object,
> `{"email": "...", "password": "..."}`, from stdin and ignores
> `TWENTY_OWNER_EMAIL` and `TWENTY_OWNER_PASSWORD`.
>
> `crm.sh` reads stdin with the shell's `read` builtin before anything else
> can read it, and hands the login to `twenty_admin.py` through a pipe. It
> isn't in the argv or environment of any process, and it isn't in the
> helper container's environment, where `docker inspect` would show it. The
> environment form, as R3 shipped it, still passes the two variables to the
> container that way, so use `--owner-stdin` wherever others can run
> `docker inspect`.
>
> Usage errors, each a `[crm] ERROR:` line on stderr with exit 1 and nothing
> on stdout: `--owner-stdin` with `--slug main` (the default); an empty
> stdin; and anything other than one object with a non-empty string `email`
> and `password` and no other fields. The message never repeats what was
> read.
>
> Everything else is as in R3: the same JSON lines, error codes and exit
> codes. A wrong password ends with `login_refused`. No output line contains
> the password. The progress line on stderr names the email, as it does with
> the variables (`[crm] <slug>: signing in as <email>`).

> **Boundary (wired):** on a stack whose `crm.sh` has `--owner-stdin`, Boundary sends the hosted owner's login on stdin for every key command, on this Mac and on a stack on another computer, and sets neither variable. The fallback is gone for those stacks: member keys for a hosted workspace are offered wherever the stack runs. A stack on another computer without the flag refuses them with a message to update the stack; one on this Mac uses R3's variables.
