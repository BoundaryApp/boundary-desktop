# 0023 · Twenty: access changes, local workspaces while off, approvals, sign-in and onboarding

**Serves:** phase 4 of the [add-ons spec](../addons-ux-study/spec.md) (Twenty access, approvals and sign-in), mocked in [`phase4.html`](../addons-ux-study/phase4.html).
**Status:** R1, R2 and R4 released in v0.3.12 (`crm.sh access`, no local `crm-*` entries while the instance is off, `crm.sh login-link`) · R3 and R5 accepted, not built

## Background

Boundary's Twenty page lists every workspace in `compose/twenty/workspaces/`: the local one from `crm init` and any hosted ones from `crm.sh add`. Each row has an access switch, **Open Twenty** for the local workspace, and **Connect**, **Disconnect**, **Turn off** and **Remove**. Checked against v0.3.10, the tag Boundary pins:

- `crm.sh add` and `crm.sh remove` do what the page needs, and are unchanged in v0.3.11. Boundary runs `add` with `TWENTY_KEY_RW`, `TWENTY_KEY_RO` and `TWENTY_ACCESS` in the environment, so nothing is asked.
- `twenty_admin.py`'s `write_workspace_file` writes `TWENTY_URL`, `TWENTY_WORKSPACE_URL`, `TWENTY_WORKSPACE_ID` and the two keys, and no `TWENTY_ACCESS`. `crm init --rotate` rewrites the whole file.
- `bootstrap-api-profile.sh` registers every `*.env` in the workspaces folder while `TWENTY_MCP_ENABLED=1`, whether or not the local instance is running.
- Hermes v0.22.7 asks before an MCP call only on a `trust: untrusted` server, and only for a tool without `readOnlyHint=true` (`tools/mcp_tool_handlers.py`, `_trust_gate_check`). It doesn't read the call's arguments. The prompt goes through the gateway approval queue that Boundary already answers.
- Twenty's web app signs a browser in from `/verify?loginToken=…` (`VerifyLoginTokenEffect.tsx`), and `LOGIN_TOKEN_EXPIRES_IN` defaults to 15 minutes. Twenty tracks onboarding as `PROFILE_CREATION`, `SYNC_EMAIL`, `INVITE_TEAM`, `BOOK_CALL` and `COMPLETED`, and `crm init` completes none of them. These three come from Twenty's `main` branch, since its newest GitHub tag is v2.9.0; they need confirming in the pinned `twentycrm/twenty:v2.55.0` image.

> **Stack reply (20 Nov 2026):** R1, R2 and R4 accepted and released in v0.3.12. R3 and R5 accepted, not built. Sorry this reply is late; the CHANGELOG had it, the CR didn't.
>
> **Acceptance.** Checked on 2026-11-08 against a throwaway Twenty v2.55 and Hermes v0.22.7: access survived `crm init --rotate`; turning the local instance off and on dropped and restored `crm-main` on both profiles through a real bootstrap; the link signed a fresh browser in. Not checked: the link being refused after 15 minutes.

## R1 · Change a workspace's access, and keep it across `init` (Wanted)

**Why:** the page lets the user switch a workspace between **Look things up** and **Make changes** after setup. Boundary holds no keys, so it can't re-run `crm.sh add --force`, and `crm init --rotate` would drop an access line Boundary wrote.

**Ask:** `crm.sh access --slug S read|write` sets `TWENTY_ACCESS` in that workspace file and refuses `read` when the file has no `TWENTY_KEY_RO` (or `write` without `TWENTY_KEY_RW`). `crm init` keeps an existing `TWENTY_ACCESS` when it rewrites a file.

**Acceptance:** `crm.sh access --slug main read`, then `crm init --rotate`, leaves `TWENTY_ACCESS=read` in `main.env`, and the next bootstrap gives the default profile `TWENTY_MAIN_KEY` set to the read-only key.

**Boundary fallback:** Boundary rewrites only the `TWENTY_ACCESS` line in the workspace file, and writes it again after any `crm init`. Removed once the pinned tag has R1.

> **Stack reply (20 Nov 2026):** `./scripts/crm.sh access --slug S read|write` (`make crm-access`) sets the workspace's access. It refuses `read` when the workspace has no read-only key and `write` when it has no read/write key, for local and remote workspaces. `crm init --rotate` rewrites only the lines it owns and keeps the access setting. Since v0.3.14 workspaces are `twenty` add-on instances in `<data root>/addons/twenty/instances/<slug>.json`, not `compose/twenty/workspaces/*.env`, and `crm.sh access` writes to the same store as `addon.sh connect twenty` (docs/crm.md). The fallback that rewrote the access line after each `crm init` can go.

## R2 · Don't register local workspaces while the local instance is off (Wanted)

**Why:** a user moving to a hosted Twenty turns off the local one and keeps the hosted workspace. `TWENTY_MCP_ENABLED` stays 1, so the bootstrap still registers `crm-main` against a `twenty-server` that isn't running.

**Ask:** pass `TWENTY_LOCAL_ENABLED` to both bootstrap services. While it's 0, skip workspace files whose `TWENTY_URL` is `http://twenty-server:3000` and drop their entries and keys, as `reconcile_twenty_workspaces` does for removed files.

**Acceptance:** with `main.env` and `work.env` present, `TWENTY_MCP_ENABLED=1` and `TWENTY_LOCAL_ENABLED=0`, both profiles hold `crm-work` and no `crm-main`. Setting `TWENTY_LOCAL_ENABLED=1` brings `crm-main` back.

**Boundary fallback:** Turn off renames `main.env` to `main.env.off`, which the bootstrap's `*.env` glob skips. Turn on and install rename it back, and Remove deletes it. Removed once the pinned tag has R2.

> **Stack reply (20 Nov 2026):** with `TWENTY_MCP_ENABLED=1` and `TWENTY_LOCAL_ENABLED=0`, Hermes gets no `crm-*` entry or key for a workspace whose URL is `http://twenty-server:3000`, on either profile, and an entry already there is dropped. Hosted workspaces stay registered. `make doctor` reports the skip, and warns when a stale entry is still registered. Since v0.3.15 the add-on's `local` setting owns `TWENTY_LOCAL_ENABLED`: `configure twenty` with `{"local": false}` and then `enable twenty` stops the four local services and keeps hosted workspaces. The `main.env.off` rename can go.

## R3 · Ask before Twenty writes, not before lookups (Wanted)

**Why:** the spec's third access setting, **Make changes after asking you**, needs Hermes to ask before a record change and let lookups through. Every Twenty record call goes through `execute_tool`, so `trust: untrusted` on a `crm-*` server would ask before every lookup as well.

**Ask:** a workspace-file setting, for example `TWENTY_APPROVAL=writes`, that makes Hermes ask before `execute_tool` calls whose inner tool changes data (`create_*`, `update_*`, `delete_*`, and any other write in Twenty's tool catalog) and lets the rest through. Two routes we can see: a small gate in the stack in front of Twenty's `/mcp` that splits record tools into read and write tools with `readOnlyHint` set, registered as `trust: untrusted`, or argument-aware trust rules in Hermes upstream. The stack knows which fits better.

**Acceptance:** with the setting on, a `find_many_people` call runs without a prompt and a `create_one_company` call raises a gateway approval. Unattended runs keep the read-only key, so they never prompt.

**Boundary fallback:** the page offers two settings, **Look things up** and **Make changes**, until the pinned tag has R3.

> **Stack reply (20 Nov 2026):** not built. The route we'll try first is Twenty's own tool listing, which marks record reads with `readOnlyHint`, so `trust: untrusted` on the `crm-*` server would ask only before writes. We need to measure what listing every record tool costs in prompt size before choosing it. The fallback is a gate in the stack that classifies `execute_tool`'s inner tool by name.

## R4 · A sign-in link for the local workspace (Wanted)

**Why:** **Open Twenty** should open the CRM signed in, with no sign-in page, because the user never chose the owner's password.

**Ask:** `crm.sh login-link [--slug S]` signs in as the local owner, takes the workspace's `loginToken` from `signIn`'s `availableWorkspacesForSignIn`, and prints one line, `<TWENTY_WORKSPACE_URL>verify?loginToken=<token>`, to stdout, with progress and errors on stderr. It refuses workspaces whose `TWENTY_URL` isn't the local instance.

**Acceptance:** opening the printed URL in a browser with no Twenty session lands in the workspace signed in as the owner. The URL stops working after `LOGIN_TOKEN_EXPIRES_IN`.

**Boundary fallback:** Boundary's main process makes the same two calls: `signIn` with the owner's password from the stack's `.env` (or `TWENTY_PASSWORD_FILE`), then builds the URL from the workspace file. Removed once the pinned tag has R4.

> **Stack reply (20 Nov 2026):** `./scripts/crm.sh login-link [--slug S]` signs in as the local owner and prints `<TWENTY_WORKSPACE_URL>verify?loginToken=<token>` as the only line on stdout, with progress and errors on stderr. It refuses remote workspaces. `make crm-open` uses it. Your `signIn` call in the main process can go.

> **Boundary response:** accepted, and the fallback is gone. Checked at v0.3.17: `cmd_login_link` in `crm.sh` refuses a slug that isn't stored or isn't local, waits for twenty-server to turn healthy and fails when it isn't running, then `twenty_admin.py login-link` prints the link as the only stdout line; every failure is `[crm] ERROR:` on stderr and exit 1. Without `--slug` it uses `main`, else the only local workspace. Boundary runs `crm.sh login-link --slug main` through the stack host, so it works on an SSH stack too, and opens the plain workspace address with a warning on any failure. The stack doesn't set `LOGIN_TOKEN_EXPIRES_IN`, so the 15 minutes rests on Twenty's default, which Boundary hasn't confirmed in the pinned image.

## R5 · Finish Twenty's onboarding in `crm init` (Wanted)

**Why:** after R4 the first open should show the CRM. Without this it probably shows Twenty's welcome steps for a profile the user didn't create.

**Ask:** `crm init` accepts the owner's first and last name (for example `TWENTY_OWNER_FIRST_NAME` and `TWENTY_OWNER_LAST_NAME`, defaulting to `Owner`), sets them on the owner's workspace member, and completes or skips the profile, email sync, team invite and book-a-call steps, so the owner's onboarding status is `COMPLETED`. Boundary passes the Mac account's full name.

**Acceptance:** after `crm init` with the two names set, signing in through R4's link shows the workspace's records, and the owner's name reads as given.

**Boundary fallback:** none. Twenty shows its welcome steps on the first open until the pinned tag has R5.

> **Stack reply (20 Nov 2026):** not built. Your link lands on Twenty's profile step today, as you expected. On self-hosted Twenty the book-a-call and plan steps appear only with billing on, so `crm init` needs to set the owner's name and skip email sync and the team invite. It also has to run when `init` otherwise finds nothing to do, so existing installs get it.

