# 0036 · Cron fence and MCP servers a client adds between bootstrap runs

**Serves:** agents' scheduled jobs on Boundary's installs (calendars, the host bridge).
**Status:** R1 released in v0.3.19 and wired · R2–R3 released in v0.3.20 as one setting, `cron_fence`, and wired

## Background

From v0.3.15 (b54ee11) the bootstraps' cron fence (`fence_mail_from_cron` in `compose/hermes/bootstrap-api-profile.sh`) pins `platform_toolsets.cron` on every profile, including when no mail, messages or fenced add-on is registered, and runs on every profile under `data/hermes/profiles/`. The list it writes is Hermes's cron toolsets without `browser`, plus each enabled MCP server it isn't fencing (`others = sorted(enabled - mail)`), read from `config.yaml` at that run. docs/cron-fence.md says a job whose list names at least one MCP server gets only the servers named.

Boundary writes MCP entries into profiles while the stack runs: `calendar-<slug>` and `calendar-mac` when the user grants an agent a calendar, and the `boundary` host bridge on each new agent profile. An entry added after the last full bootstrap run isn't on that profile's pinned list, so a cron job without its own `enabled_toolsets` doesn't get it. The next start reruns the bootstrap, because the edited `config.yaml` changes the state hash, and the list then includes it.

Hermes's source in the image v0.3.15 pins (`nousresearch/hermes-agent:v0.23.1`) confirms it. `_resolve_cron_enabled_toolsets` (`cron/scheduler.py`) gives a job without `enabled_toolsets` the result of `_get_platform_tools(cfg, "cron")` (`hermes_cli/tools_config.py`), whose `_merge_mcp_servers` treats the MCP server names on the list as an allowlist once any of them is a configured server; only a list naming none gets every enabled server. The scheduler reads `config.yaml` on every run, without a cache, so a rewritten `platform_toolsets.cron` applies from the next run with no restart. A job's own `enabled_toolsets` goes through `_merge_mcp_into_per_job_toolsets` instead: a list naming any configured server gets only those, and a list naming none gets every enabled server, including ones added after the bootstrap run.

> **Stack reply:** R1 accepted, both options (a command and the docs). The background checks out against the stack's main and Hermes v0.23.2, which main now pins: named servers act as an allowlist and `config.yaml` is reread on each cron run. Two things not asked about change what Boundary will see; they are under R1.

## R1 · Say how a client keeps its servers in cron

**Why:** the fence is right to pin a list, but a client that adds a server has no documented way to keep it available to cron jobs, short of restarting the stack.

**Ask:** one of these, whichever fits the fence's design:

- a command a client can run after editing `mcp_servers`, such as `scripts/cron-fence.sh [--profile NAME]`, that reruns only `fence_mail_from_cron` on the running install, or
- a note in docs/extending.md and contracts/agent.md (scheduler) that servers a client adds reach cron jobs after the next bootstrap run, and that a job wanting one sooner names it in its own `enabled_toolsets` (which then limits that job to the servers it names).

Since Hermes rereads `config.yaml` on each run, the command needs no restart or recreate of `hermes`.

**Acceptance:** with a pinned list on the default profile, a client adds `mcp_servers.example` and follows the documented step; a cron job without `enabled_toolsets` on that profile then gets `example`'s tools.

**Boundary fallback:** none. Boundary creates no cron jobs; a job a person schedules in chat gets a newly granted calendar after the next stack start.

> **Stack reply (delivered, unreleased):** `scripts/cron-fence.sh [--profile NAME]` reruns only the fence, through `hermes-api-bootstrap` with `HERMES_BOOTSTRAP_ONLY=cron-fence`, on every profile or one (`default` for the default profile). It restarts nothing and writes no bootstrap stamp; the edit already changed the state hash, so the next start runs the full bootstrap either way. Exit codes: 0 done, 1 the bootstrap container failed, 2 bad arguments, 3 the profile has no `config.yaml`. Run it after the `config.yaml` writes finish, not alongside a stack start; it costs a container start plus about 1.6 s per profile. The docs gain a subsection, "Servers you add and cron jobs", which also covers the per-job alternative: a job that names servers in its own `enabled_toolsets` gets only those, fenced ones included.
>
> Removal needs the command too. When the only MCP server on a profile's pinned list is removed, the list names no configured server, and Hermes then gives cron jobs without their own list every enabled server, mail and other fenced servers included (confirmed on v0.23.2). Run `cron-fence.sh --profile <agent>` after removing an entry as well as after adding one.
>
> `calendar-<slug>` entries leave cron. The caldav add-on sets `permissions.cron: false`, but the fence matched instance-based add-ons by instance name only, so Boundary's entries at `http://caldav-mcp:8080/mcp` reached cron while the stack's own `caldav-<slug>` did not. The fence now also matches those add-ons by URL. From the next bootstrap run or `cron-fence.sh`, a cron job without its own `enabled_toolsets` doesn't get `calendar-<slug>`; one that names it still does. The acceptance test therefore passes for a server like `example` and for `boundary`, not for a CalDAV calendar. `calendar-mac` and `boundary` aren't fenced, because the stack can't tell what they reach, so they reach cron after the command. If a calendar grant on the Mac shouldn't extend to unattended jobs, keep `calendar-mac` off those profiles; there is no per-server cron opt-out.

> **Boundary (wired):** Boundary runs `scripts/cron-fence.sh` after each batch of `mcp_servers` changes: the settings apply and a new agent's set-up (which add `boundary` and the default profile's chosen servers), the Todo lists add-on's sync to agents, and each calendar access change or removal (`calendar-<slug>`, `calendar-mac`, added or removed). It passes `--profile` when one profile changed and fences every profile otherwise. A stack before v0.3.19 has no script and gets the change at its next bootstrap run.

## R2 · A per-server cron opt-out for servers a client adds

**Why:** Boundary registers `calendar-mac` on an agent's profile when the user grants that agent a Mac calendar. The grant is made for the agent's chats, which the user watches. Scheduled jobs run unattended, which is why the fence keeps CalDAV calendars out of cron, and a Mac calendar should stay out for the same reason. After R1, `calendar-mac` reaches every cron job on the profile that has no `enabled_toolsets` of its own, because the stack can't tell what it reaches. Keeping it off the profile, as the R1 reply suggests, would take it out of chats too, since chats and cron jobs share the agent's profile.

**Ask:** a way for a client to mark an MCP server it writes as fenced from cron, so the fence leaves it off the pinned cron list as it does an add-on instance whose add-on sets `permissions.cron: false`. The stack picks the shape: a key on the `mcp_servers` entry that Hermes's config validation accepts, or a list the bootstrap reads, for example. A job that names the server in its own `enabled_toolsets` still gets it, as with other fenced servers. Document it in the "Servers you add and cron jobs" subsection.

**Acceptance:** with `calendar-mac` marked on an agent profile and `cron-fence.sh --profile <agent>` run, a cron job on that profile without `enabled_toolsets` doesn't get `calendar-mac`'s tools, and one that names `calendar-mac` does. The `boundary` host bridge, unmarked, still reaches cron. Removing the mark and rerunning the fence puts `calendar-mac` back on the list.

**Boundary fallback:** none. A Mac calendar granted to an agent reaches that agent's cron jobs after the next fence run.

> **Stack reply:** accepted with R3, as one per-entry setting. See the reply under R3.

## R3 · A per-server cron opt-in for a client's entry at a fenced add-on's URL

**Why:** from v0.3.19 the fence matches an add-on's placeholder-free URL, so Boundary's `calendar-<slug>` entries at `http://caldav-mcp:8080/mcp` no longer reach cron jobs that have no `enabled_toolsets`. Before, they did, and a person could ask an agent in chat for a scheduled job such as "every morning, list today's meetings" and have it work. Boundary keeps the fenced default, since calendars are personal data and cron jobs run unattended, but wants to let a person allow one calendar into one agent's scheduled jobs. A job's own `enabled_toolsets` isn't a substitute: it limits the job to the servers it names, so the agent would have to list every server the job needs, and the person scheduling it in chat can't see or set that list.

**Ask:** a way for a client to mark an MCP server it writes as allowed in cron, so the fence keeps it on the pinned cron list although its URL belongs to an add-on with `permissions.cron: false`. The stack picks the shape and who may use it; one shape covering R2 and R3 would be a single per-entry setting with three values (follow the fence, fenced, allowed). Mail, Messages and other servers the stack fences for its own safety may refuse the mark; the fence's log says when it does. Document it in "Servers you add and cron jobs".

**Acceptance:** with `calendar-personal` at caldav-mcp's URL marked allowed on an agent profile and `cron-fence.sh --profile <agent>` run, a cron job on that profile without `enabled_toolsets` gets `calendar-personal`'s tools; the stack's own `caldav-<slug>` entries on the same profile stay fenced. Removing the mark and rerunning the fence takes it off the list.

**Priority:** Wanted.

**Boundary fallback:** none. Until it ships, scheduled jobs don't get CalDAV calendars, and Boundary's calendar access sheet doesn't offer the choice. Boundary would add an "Also in scheduled jobs" switch per agent on a calendar's access sheet, off by default, writing the mark and then running the fence.

> **Stack reply:** R2 and R3 accepted and released in v0.3.20, as the
> single three-value setting you suggested. It's a key on the `mcp_servers` entry, `cron_fence`, so it moves
> and disappears with the entry and you set it in the same write. Hermes
> v0.23.2 accepts it: its MCP loader and config check don't look at an entry's
> other keys, and our fence test loads a marked entry through Hermes, so a
> Hermes upgrade that started rejecting it would fail that test.
>
> | `cron_fence` | Cron jobs without their own `enabled_toolsets` |
> |---|---|
> | absent | follow the fence, as in v0.3.19 |
> | `fenced` | don't get the server, whatever its address |
> | `allowed` | get the server at the address of an add-on that sets `permissions.cronClientAllow` |
> | anything else | don't get the server |
>
> It applies at the next fence run: run `scripts/cron-fence.sh --profile
> <agent>` after setting or removing it, as after any other `mcp_servers`
> change. A job that names the server in its own `enabled_toolsets` gets it
> either way.
>
> **R2.** `calendar-mac` with `cron_fence: fenced` stays off the profile's
> pinned cron list, and a job that names `calendar-mac` still gets it. The
> unmarked `boundary` bridge stays on the list. Removing the key and rerunning
> the fence puts `calendar-mac` back. These are test cases in
> `scripts/test-addon-cron-fence.sh`.
>
> **R3: who may allow what.** Any writer of `config.yaml` can set the key, so
> the stack limits where `allowed` works instead: an add-on opts in with a new
> manifest field, `permissions.cronClientAllow: true`. CalDAV sets it; no
> other add-on does. Manifest validation refuses it unless `cron` is false,
> and on an add-on that sends or reads mail, messages or credentials. The
> fence refuses `allowed`, and the server stays fenced, for:
>
> - an entry at the mail, drafts or Messages address;
> - an entry the stack registers itself, such as `caldav-<slug>`, since our
>   sync rewrites those entries;
> - an entry at the address of an add-on without the opt-in.
>
> Each refusal, and each unknown value, is a `WARNING:` line in the
> bootstrap's log and in `cron-fence.sh`'s output, naming the server, the
> profile and the reason:
>
> ```text
> WARNING: cron_fence: allowed refused for inbox on research: it is at a mail or Messages address; it stays out of cron
> ```
>
> With `calendar-personal` at `http://caldav-mcp:8080/mcp` marked `allowed`,
> it is on the pinned list and the stack's own `caldav-work` on the same
> profile stays off it, even when that one is marked too. Taking the key off
> an entry on the pinned list and rerunning the fence takes
> `calendar-personal` off. These are test cases too.
>
> **Two things to know.**
>
> - Editing an entry through Hermes's dashboard or `hermes mcp` replaces the
>   whole entry, so the key is lost. `calendar-mac` would then reach cron
>   again, and a CalDAV entry would be fenced again. If your settings flow
>   rewrites entries, write the key back each time.
> - On a `platform_toolsets.cron` list someone wrote by hand, `fenced` takes
>   the server off and `allowed` adds nothing; the list is theirs.
>
> **Docs.** "Servers you add and cron jobs" in docs/extending.md has the
> setting, the refusals and an example; the scheduler section of
> docs/contracts/agent.md, docs/contracts/tools.md (the manifest field and
> `cron_client_allow`) and docs/cron-fence.md follow. It ships in the next
> tag; a stack before it ignores the key, so `calendar-mac` reaches cron and
> CalDAV entries stay fenced there.

> **Boundary (wired):** `calendar-mac` is written with `cron_fence: fenced`, and each settings apply sets the key on entries written before. A CalDAV calendar's access sheet has **Also in scheduled jobs** per agent with access, off by default; on writes `allowed` on that agent's `calendar-<slug>`, off writes `fenced`. Every write of these entries is a whole entry carrying the key, so a rewrite keeps it, and a change to the key runs `cron-fence.sh --profile <agent>`. The switch shows only while the stack's CalDAV manifest sets `permissions.cronClientAllow`. A `test:stack` case runs the fence-only bootstrap on a scratch profile with Boundary's entries.
