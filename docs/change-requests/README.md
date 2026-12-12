# Change requests to the agent stack

Boundary is a thin desktop wrapper around the [sovereign agent stack](https://github.com/kaxline/sovereign-agent-stack) (checked out as `../assistant` for development): Hermes Agent, Hermes WebUI, and the compose files, patches and profiles that run them. **We do not edit files in that repository from here.** When Boundary needs behaviour that belongs in the stack, whether a gateway capability, a Hermes patch, a version pin, or a profile or compose change, we write a change request in this folder and hand it to the stack's developer.

A request belongs here, not in Boundary, when any of these is true:

- Another client (Hermes WebUI, the dashboard, n8n) would need the same behaviour.
- Boundary would otherwise have to store agent state (transcripts, lineage, versions) that the stack already owns.
- The fix is a Hermes patch, a gateway method, or a compose, profile or version change.

Boundary may ship an **interim fallback** while a request is open. Each request names that fallback and the Boundary code that goes away once it lands.

## Format

One file per request: `NNNN-short-name.md`. Each file contains:

- The Boundary spec it serves.
- Numbered items (R1, R2 …). Each item has Why, Ask, Acceptance, a Boundary fallback, and a priority (`Blocking`, `Wanted`, `Later`).

The stack developer updates **Status** in the table below and replies inline under each item.

## Requests

| # | Title | Serves | Status |
| --- | --- | --- | --- |
| [0001](0001-message-actions.md) | Message actions: timestamps, edit, retry, branch, versions | [message-actions spec](../message-actions-ux-study/spec.md) | Answered (R1 done · R2–R5 declined/deferred · R6 verified) |
| [0003](0003-coding-folders.md) | Coding folders: app-managed coding roots, live allowlists and per-task sandboxing | [coding-folders plan](../coding-folders-plan.md) | R1–R2 delivered · R3–R5, R8 open · R6–R7 on hold |
| [0002](0002-dm-context-budget.md) | DM context budget, the visible cut, and base-agent identity | [chat-types spec](../chat-types-ux-study/spec.md) | Open |
| [0004](0004-turn-liveness.md) | Turn liveness: a heartbeat while a turn runs, and a one-session status query | Chat turn state | R1–R2 delivered (unreleased) · Boundary wired, fallback kept |
| [0005](0005-kanban-task-activity.md) | Kanban task activity: the current tool in heartbeats, an atomic stop, filed task ids in history | [task activity spec](../kanban-activity-ux-study/spec.md) | R2–R3 released in v0.3.19 and wired · R1 withdrawn |
| [0006](0006-calendar-connect.md) | Calendar connect: an arm64 bridge, event details in approvals, credential mirroring, a calendar allowlist | [calendar connect spec](../calendar-ux-study/spec.md) | R1–R3, R6 delivered in v0.3.3 · R4 declined · R5 waiting on upstream · R7 open |
| [0007](0007-profile-stub-bootstrap.md) | Profile bootstrap: create a gateway profile whose folder exists without config.yaml | First-run start-up | Open |
| [0008](0008-kanban-workspace-self-repair.md) | Kanban workspaces: refuse what can't start, and let agents repair a stuck task | [task activity spec](../kanban-activity-ux-study/spec.md) | R1–R3 delivered (v0.3.3) · R4 delivered (v0.3.3–v0.3.4; Boundary step not started) · R5 declined |
| [0009](0009-shared-database-access.md) | Shared database: read-write SQL for Boundary chats, a host port, a host-side integration role | Shared database (stack `db` profile) | Open |
| [0010](0010-room-context.md) | Room context: turn context on prompt.submit, platform hints, profile checks | Channels (ADR 0008–0010) | R1–R3 delivered in v0.3.3 · Boundary wired |
| [0011](0011-attributed-session-turns.md) | Attributed turns: speaker names on assistant rows, appending turns to a session | Channels (ADR 0008, 0010) | R1 wanted · R2 answered by hosted rooms, not adopted yet |
| [0012](0012-dashboard-sign-in.md) | Dashboard sign-in from Boundary, a task deep link, the board without the dashboard shell | [task activity spec](../kanban-activity-ux-study/spec.md) | R1–R3 delivered (v0.3.5) · Boundary wired (pinned v0.3.6) |
| [0013](0013-coding-task-sessions.md) | Coding task sessions: the OpenCode session id from `coding_start_task`, progress during `coding_wait_for_task` | [coding task progress plan](../coding-task-progress-plan.md) | R1 accepted, not built · R2 Later |
| [0014](0014-proxy-fallback-upstream.md) | llm-proxy: a fallback upstream per route, the upstream that served, a session id for routing | [circles plan](../circles-plan.md) | R1–R2 done (v0.3.7) · R3 existing config, live checks pending |
| [0015](0015-untrusted-reply-approvals.md) | Approval for every side-effecting tool call in a reply that asks for it | [circles plan](../circles-plan.md) | Open |
| [0016](0016-bash-3-2-setup.md) | `setup.sh` fails on macOS's bash 3.2 when `HERMES_BUZZ_PROFILES` is empty | First-run setup and upgrades | R1–R2 done (v0.3.7) |
| [0017](0017-stack-releases.md) | Stack releases Boundary can install unattended | [updates plan](../updates-plan.md) | R1 released in v0.3.16; R3, R7, R8 partly · R2, R4–R6 not built |
| [0018](0018-workload-scheduling.md) | Workload scheduling: pausing coding tasks | [workload scheduling plan](../workload-scheduling-plan.md) | Open |
| [0019](0019-faster-stack-start.md) | Faster stack start on every launch | App launch time | R1 done, R2–R3 partly (v0.3.8) |
| [0020](0020-ui-installable-addons.md) | Add-ons Boundary can install from its UI: a manifest, resource limits, a scripted enable step, MCP registration without a restart, n8n as an add-on | [add-ons UX study](../addons-ux-study/README.md) | R1 manifests shipped for gptr, actual and bitwarden (v0.3.12); Twenty's on stack main for 0.3.13, n8n's in progress · `addon.sh` reply items 1–8 accepted, on stack main for 0.3.13 (unreleased) · R2, R5 (healthchecks), R8 shipped in 0.3.10 · R4 verified live on Hermes v0.22.7 · R11 shipped in 0.3.11 · R5 capabilities, R7 later · R9 declined · R10 manifest for n8n in progress |
| [0021](0021-worker-key-owner.md) | The SSH worker key is owned by uid 1000 whatever `HERMES_UID` is | Agent terminal and file tools | R1–R2 done (v0.3.11), Boundary pins it |
| [0022](0022-lightrag-off.md) | Turning LightRAG off leaves its MCP entry in Hermes; LightRAG as an add-on | LightRAG on Services | R1 done (v0.3.11), Boundary pins it · R2 built on a stack branch, not released (target 0.3.13) |
| [0023](0023-twenty-workspaces-access-sign-in.md) | Twenty: access changes, local workspaces while off, asking before writes, a sign-in link, finished onboarding | [add-ons spec](../addons-ux-study/spec.md) | R1, R2, R4 released in v0.3.12 · R3, R5 accepted, not built |
| [0024](0024-browser-sign-up.md) | Browser sign-up: a login with a generated password, capturing a key from a page, a sign-up skill | Agent-driven account sign-up | R1–R3 built (unreleased, planned for 0.3.12) · R2 delivers to the viewer through `vault.take`, not `secret.deliver` |
| [0025](0025-twenty-member-keys.md) | Twenty: keys for one person, adding a workspace that can't answer yet, keys on a hosted workspace | [shared services spec](../shared-services-ux-study/spec.md) | R1, R3 released in v0.3.19 · R2 replaced by 0044 R3, won't be built · R4 released in v0.3.20 and wired |
| [0026](0026-actual-budgets-per-person.md) | Actual Budget: budgets per person, the credential that signs in, read-only runs, the MCP servers on the host, listing budgets, a local setup without the single budget | Actual Budget; [ADR 0048](../adr/0048-sharing-a-service-with-a-circle.md) | R1, R2, R4, R5 accepted, planned after `addon.sh` 0.3.13 · `budget.sh` becomes the Actual hooks for `addon.sh` · ended-session fix merged, unreleased · round 8 (R3) released in v0.3.20 · round 7 accepted, not built |
| [0027](0027-addon-store-metadata.md) | Add-on store fields in the manifest: a category, keywords, example questions, what leaves this Mac, and `list --json` returning them | [add-on store spec](../addon-store-ux-study/spec.md) | R4, R5 released in v0.3.14 · R1–R3 accepted, not built |
| [0028](0028-bitwarden-accounts-from-boundary.md) | Bitwarden accounts from Boundary: accounts as `addon.sh` instances, account state, unlock and sync as JSON | [add-ons spec](../addons-ux-study/spec.md), phase 8 | R1–R5 merged to stack main, unreleased · R6 withdrawn · not run against a real account |
| [0029](0029-hosted-twenty-tool-surface.md) | A hosted Twenty whose MCP lists every record tool, tool names over 64 characters, a guardrail stop only in `message.complete` | [shared services spec](../shared-services-ux-study/spec.md) | R1–R2 in stack 0.3.14 · R3 in 0.3.15 (guardrail stop streams as `message.delta`) · Boundary maps `no_catalog` |
| [0030](0030-text-detector-addon.md) | An AI text detector add-on, and calling it from Boundary without a chat turn | [writing check spec](../writing-check-ux-study/spec.md) | R1–R2 accepted with changes, building (needs CR 0027 R4–R5 in the same release) · R3 Later |
| [0031](0031-email-status.md) | Email add-on: `run email status` per account, named errors from `run email mailboxes` | [add-ons spec](../addons-ux-study/spec.md), phase 9 | R1–R2 released in v0.3.19, wired |
| [0032](0032-vikunja-addon.md) | Vikunja as an add-on: a manifest, setup through `addon.sh`, a signed-in link, its data on remove | [add-ons spec](../addons-ux-study/spec.md) | R1–R4 in stack 0.3.15 (pinned) · R5 deferred |
| [0033](0033-gated-cron-sessions.md) | Cron fires skipped by a monitor or wake gate leave empty sessions; a person can type into a cron session | The chat list | R1–R2 released in v0.3.19 and wired |
| [0034](0034-bitwarden-broker-namespace-status.md) | `vault.sh status --json` reports a broker left in a recreated hermes's network namespace | [add-ons spec](../addons-ux-study/spec.md), phase 8 | R1 no longer applies (v0.3.16); stack suggests closing |
| [0035](0035-bitwarden-enable-folders.md) | `addon.sh enable bitwarden` creates the broker's bind-mount folders | [add-ons spec](../addons-ux-study/spec.md), phase 8 | R1 released in v0.3.18 · Boundary fallback stays for older trees |
| [0036](0036-cron-fence-client-servers.md) | Cron fence: MCP servers a client adds between bootstrap runs | agents' scheduled jobs (calendars, host bridge) | R1 released in v0.3.19 and wired · R2–R3 released in v0.3.20 and wired |
| [0037](0037-remote-stack-host.md) | Running the stack on a host a client reaches over SSH | [remote stack plan](../remote-stack-plan.md) | R1–R5 released in v0.3.16 · R6 on stack main, unreleased · R7 asked · R1's Ubuntu run and R2's live port check pending · profiles, profile `.env` and `mcp_servers` wait on the client gateway |
| [0038](0038-bitwarden-broker-host-route.md) | The Bitwarden broker reaches Boundary's browser relay on the host; who else mounts its `secrets` folder | [ADR 0065](../adr/0065-relay-credential-client.md) | R1 and R2 released in v0.3.16 · not yet run against a live broker |
| [0039](0039-session-import.md) | Moving chat history between installs: a stack command to export and import sessions, profiles the target lacks, importing while the gateway runs | Chat history (Settings) | R1–R3 released in v0.3.16 (`scripts/sessions.sh`) · R4 not done · R5 (title clash fails a batch) and R6 (ids out) asked, Wanted · R7, R8 Later |
| [0040](0040-agent-own-soul.md) | An agent can find its own SOUL.md: say where the persona lives, a read-only copy in the worker | Agent identity in chat | R1 released in v0.3.16 · R2 not done · Boundary masks other checkouts |
| [0041](0041-bitwarden-sync-tmpfs-podman.md) | A `/run/bitwarden-sync` tmpfs that Podman accepts: no `uid=`/`gid=` on the broker's tmpfs | Bitwarden on bundled Podman | R1 released in v0.3.17; R2 answered by CR 0042 R2 |
| [0042](0042-signin-seccomp-podman.md) | `bitwarden-signin` on Podman: a seccomp setup (also `web-browser`) and a socket volume Podman accepts | Bitwarden on bundled Podman | R2 accepted without `context=`, not built · R1 deferred to a stack Podman override |
| [0043](0043-twenty-secrets-on-enable.md) | `addon.sh enable twenty` generates `TWENTY_ENCRYPTION_KEY` and `TWENTY_DB_PASSWORD` when `.env` has none | Twenty on stacks set up before v0.3.10 | R1 on stack main, unreleased |
| [0044](0044-shareable-addon-instances.md) | Shareable add-on instances: a `share` block, each instance's endpoint, registering by endpoint, trust per instance | [ADR 0072](../adr/0072-sharing-connected-instances.md), [shared services spec](../shared-services-ux-study/spec.md) | R1–R4 released in v0.3.19 · `share: "rw"` and `urls` released in v0.3.20 |
| [0045](0045-hyper-listener.md) | A listener that lets a client reach the host's SSH server over HyperDHT, set up before the stack | [remote stack plan](../remote-stack-plan.md) | R1–R5 released in v0.3.18 · form on |
| [0046](0046-synced-coding-folders.md) | Coding folders a client syncs to a remote host: roots at another container path, and the changes since a cursor | [ADR 0073](../adr/0073-folders-on-a-remote-stack.md) | R1–R5 released in v0.3.19 · R4 answer drafted, not sent |
| [0047](0047-callbacks-on-linux-engines.md) | Containers reach a client's SSH forwards on the host's loopback on Docker Engine and rootless Podman; `status.sh` names the engine | [remote stack plan](../remote-stack-plan.md), phase 6 | R2 released in v0.3.20 and wired · R1 open |
| [0048](0048-vikunja-project-tools.md) | Vikunja: pin `projects_create`, find Vikunja tools by the product name, stay under the role's connection limit | Todo lists add-on; follows [0032](0032-vikunja-addon.md) | R1–R3 released in v0.3.20 |
| [0049](0049-email-aliases.md) | Email aliases for agent sign-ups: an alias tool, the sign-up skill using it, saving logins to Bitwarden, faster verification mail | [email aliases study](../email-aliases-ux-study/spec.md) | Draft |
| [0050](0050-vault-prompts-in-local-chats.md) | `create_login` and `capture_secret` reach the viewer in a local gateway chat; log which check refused | [provider sign-up spec](../provider-signup-ux-study/spec.md); follows [0024](0024-browser-sign-up.md) | R1–R2 released in v0.3.20 · **Paste a key** kept until the in-app check passes |
| [0051](0051-addon-instances-any-number.md) | Add-on instances: Vikunja instances (connect, several local, share), any number of instances of any kind as a manifest rule, more than one local Twenty, a local instance's footprint | [add-ons spec](../addons-ux-study/spec.md), [shared services spec](../shared-services-ux-study/spec.md) | R1, R3 released in v0.3.21 · R2 accepted · R5 mostly in v0.3.20, gap accepted · R4 in part, R6 answered · R7 Later |
| [0052](0052-shared-actual-budget-endpoint.md) | A member registers a shared Actual budget with `connect --endpoint`, sending the bearer `share.auth` names | [shared services spec](../shared-services-ux-study/spec.md), ADR 0072 §8 | R1 released in v0.3.21 (write needs `bind`), not yet run live |
| [0053](0053-standard-share-listener-setting.md) | An add-on's `share` block names the setting that turns its listeners on | [shared services spec](../shared-services-ux-study/spec.md), ADR 0076 §2 | Draft, not sent |
| [0054](0054-per-chat-mcp-tools.md) | One chat's MCP tools: turning a tool off for one session, the session id on each MCP tool call | [host access spec](../host-access-ux-study/spec.md), ADR 0077 | Draft, not sent |
| [0055](0055-skill-write-review.md) | Skill-write review: pending skill writes as data, an event when one is staged, no `skill_manage` where nobody can review | ADR 0075 | Draft, not sent |
| [0056](0056-project-folder-in-the-prompt.md) | The chat's project folder in the prompt: the working directory for remote backends, and what `HERMES_ENVIRONMENT_HINT` says about it | ADR 0080 | Draft, not sent |
| [0057](0057-scrub-skill-keys.md) | Scrub keys saved through the secret prompt from tool output by exact value | [stack contract](../stack-contract.md) (`secret` request) | Draft, not sent |

## Stack notices without a change request

Breaking changes the stack announced on its own, with what Boundary did about them.

- **Host script protocol (v0.3.21).** `budget.sh`, `crm.sh`, `todo.sh` and `vault.sh` share one `--json` protocol: one `done` or `error` line, error lines `{"phase":"error","error","step","message","logTail"}`, exit codes by error name, renamed errors (`bad_value` and `bad_access` to `bad_input`, `unreachable` to `server_unreachable`, `no_permission` to `no_access`, `failed` to `command_failed`), single done lines for `budget.sh budgets|status` and `vault.sh status|sync|requests`, `--json` on `crm.sh key` and `todo.sh key`, `--json` refused on commands with no done line, and human-mode progress on stderr. The stack's notice named the readers it affects: `addonScript.ts`, `actualAddon.ts`, `crmKeys.ts`, `bitwardenAddon.ts` and `vikunjaAddon.ts`. Boundary reads both the old and the new shapes, passes `--json` to `crm.sh key` only on a tree that takes it, and passes none to the commands that refuse it. [Stack contract](../stack-contract.md), "Host script protocol".
- **Vikunja server name (v0.3.21).** Hermes's Vikunja server is `todos-main` (tools `mcp__todos_main__*`, key `TODOS_MAIN_KEY`); the bootstrap removes `todos`, its pins and `TODOS_KEY` once instance `main` is stored. `mcp.auth` is gone from manifests, and `addon_manifest.py mcp-plan` prints 11 fields. Boundary reads neither. See [0051](0051-addon-instances-any-number.md) R1.
