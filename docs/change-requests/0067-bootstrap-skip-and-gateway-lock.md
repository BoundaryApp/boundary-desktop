# 0067 · Relaunch time: the bootstrap skip never applies, and the gateways refuse each other

**Serves:** app launch time, after [0019](0019-faster-stack-start.md). Boundary starts the stack on each launch and stops it on quit.
**Status:** R1 and R3's profile check released in v0.3.26 ([#75](https://github.com/kaxline/sovereign-agent-stack/issues/75)) · R2 confirmed, not built · the rest of R3 not built

## Background

Read at stack `eda7067f`, whose `bootstrap-api-profile.sh` is the same as v0.3.25's, and in the Hermes v1.0.0 container. The times come from the container logs of one relaunch on Docker Desktop (8 CPUs) on 28 Dec 2026, stack v0.3.25, eight profiles counting the default, nothing pulled or built:

| Step | Time |
| --- | --- |
| `hermes-api-bootstrap`, full run | 64 s |
| `hermes-browser-bootstrap`, full run | 22 s |
| `hermes` start to `up` returning | 46 s |

Boundary then restarted Hermes for a setting of its own, another 59 s. That was Boundary's fault and is fixed on its side (see [R1](#r1--leave-the-generated-api_server_key-out-of-the-state-hash)).

## R1 · Leave the generated `API_SERVER_KEY` out of the state hash

**Why:** the skip delivered for 0019 R1 can't apply under the `standalone` topology. On each start:

1. `hermes-api-bootstrap` removes `API_SERVER_KEY` from the default profile's `.env`, and the last bootstrap to run records `bootstrap_state_hash` over that file.
2. Hermes boots. The image's `stage2-hook.sh` finds no `API_SERVER_KEY` there and appends a new random one (`[stage2] Generated API_SERVER_KEY for the loopback gateway api_server`).
3. On the next start the hash differs from the stamp, so the full bootstrap runs and removes the key again.

Checked on two installs by recomputing the hash over the files on disk. Both differed from `.bootstrap-stamps/state`. On the first, taking out the `API_SERVER_KEY` line gave the recorded hash exactly. The second also needed `agent.local_stream_stale_timeout` put back from 300 to 180: Boundary had overwritten the bootstrap's value. Boundary now passes its value as `HERMES_PROXY_STALE_TIMEOUT`, so both write the same one. The inputs hash wasn't recomputed, so something there could still differ between starts.

**Ask:** make the state hash the same before and after a Hermes boot that changed nothing else. Under `standalone`, leaving the default profile's `API_SERVER_KEY` line out of `bootstrap_state_hash` does that.

Please also check what step 1 is for. Its comment says a leftover key replaces the `browser.env` credential in Hermes WebUI and every WebUI turn gets a 401. WebUI starts after Hermes is healthy, so by then stage2 has put a key back. If WebUI works anyway, the removal may no longer be needed.

**Acceptance:**

- Two starts in a row, with a real Hermes boot between them and no other change: on the second, both bootstraps log that they skipped.
- `scripts/test-bootstrap-stamp.sh` covers an `API_SERVER_KEY` appended to the default `.env` after the stamp. A changed value of any other key still runs the full bootstrap.

> **Stack reply (accepted and built at `cb1caf1c`, released in v0.3.26):** the state hash leaves out the default profile's `API_SERVER_KEY` line, and the bootstrap no longer removes it. The same key in a named profile still counts. From reading WebUI 0.52.786, `HERMES_WEBUI_GATEWAY_API_KEY` comes before `API_SERVER_KEY`, so the leftover key isn't used; setup writes both to `browser.env`. On the fourth start of a new install both bootstraps skipped, in 1 s each. On the second and third the api bootstrap still ran in full, and the stack didn't find what changed before the third. The first start after the update runs in full. If an install keeps running in full after a few starts, the stack asks which file differs.
>
> **Boundary reply (2026-12-29):** adopted with the move to v0.3.26. A pin move runs `setup.sh`, which adds `HERMES_WEBUI_GATEWAY_API_KEY` to a `browser.env` without it, as the stack asked. Relaunches will be timed on the first build that has it.

**Boundary fallback:** none. Each relaunch keeps running the full bootstrap.

**Priority:** Wanted. It is the largest saving here: up to about 85 s of the relaunch above.

## R2 · Don't let standalone gateways refuse each other at boot

**Why:** under `standalone`, every profile's gateway starts at the same moment, and Hermes v1.0.0 allows one gateway per host until the owner has said it is standalone. A gateway that finds an owner which hasn't answered yet exits ("Nothing was started; this is a transient state and a service supervisor will retry"), or loses the host lock ("Another gateway already owns this host"). s6 starts it again, and reaching the same point takes about 9 s. Three boots in one container's log had 7, 6 and 5 refusals with four gateways.

In the relaunch above, `browser` got through first and listened on 8644 at 14:44:32. `api-server`, which the healthcheck waits for, listened on 8643 at 14:44:50, 18 s later.

**Ask:** get `api-server` listening without a refused start. Two ways that look possible from the source, neither tried:

- Start `api-server` first, and the other slots once its control socket answers. `standalone_attach_decision` in `gateway/host_attach.py` then lets them start beside it.
- Run the slots with `hermes gateway run --force`, which the refusal text says skips the host-lock check. Please check what else it skips first, since the lock is there to stop two gateways serving one profile's platforms.

`multiplex` would also avoid it, but Boundary hasn't tested a chat under that topology, so please don't change the default for this.

> **Stack reply (2026-12-28):** confirmed, not built. The stack will try both ways in a throwaway container first, including what `--force` skips. The default topology won't change for it.

> **Boundary addendum (2026-12-30):** on one install the default profile's gateway never gets through, so this isn't only a boot delay. Stack v0.3.25, `standalone`, Docker Desktop on a Mac:
>
> - `gateway-default` exits 75 with "Refusing to start a second gateway on this host: owner unknown (its record is gone)", and s6 starts it again about every 20 s for as long as the stack is up. `errors.log` had 2,141 refusals on 29 Dec, against 1 to 5 a day before 23 Dec. One attempt used about 58% of a core when sampled. The other three gateways run.
> - The log also warns that the record is "owned by uid 501 (expected 501)". `/opt/data/.local/state/hermes/gateway-locks` is owned by `0:0`, and `host-gateway.json` inside it by 501. `_record_is_own` in `gateway/host_rendezvous.py` ignores a record when either the file or its folder has another owner, and the warning prints only the file's. With the record ignored, the gateway can't tell that the owner is standalone, so it refuses.
> - Not checked: what made the folder root's, why the other gateways get through, and whether the default profile's scheduled jobs or messaging are affected.
>
> **Added ask:** find what creates `gateway-locks` as root and give it the runtime user's ownership at boot, including on installs that already have it. Added acceptance: with the folder owned by root before a boot, `gateway-default` stays up afterwards.

**Acceptance:** a boot with four running profiles logs no "Nothing was started" or "Another gateway already owns this host" line, each profile has one gateway, and 8643 answers no later than 8644.

**Boundary fallback:** none.

**Priority:** Wanted.

## R3 · Shorten a full bootstrap

**Why:** a full run still happens on a first start, after an upgrade and after a settings change. In the 64 s run above:

| Work | Time |
| --- | --- |
| `hermes profile list`, to see whether one profile exists | 8.9 s; 7.6 s in the browser bootstrap, and 36.9 s in a slower start with new containers on 27 Dec |
| Cron fence, one run per profile | about 1.7 s each, 14 s in all |
| Terminal backend and model proxy, each profile | about 3 s each, 24 s in all |

The last two grow with each agent someone adds. The config queue is flushed several times for each profile, so each flush pays for Python and Hermes's imports again.

**Ask:**

- Check for the profile with `hermes_profile_is_live`, which the script already sources, in place of `hermes profile list`.
- Run the cron fence for every profile in one process.
- Apply the terminal and model proxy settings for every profile in one flush.

> **Stack reply (2026-12-28):** the profile check is built and released in v0.3.26. The old check matched substrings too, so `api-server-2` hid a missing `api-server`. The single fence process and the single flush aren't built; the stack will look at them once R1 is in use.

**Acceptance:** a full `hermes-api-bootstrap` with eight profiles takes under 25 s on the same kind of Mac, and writes the same config as before.

**Boundary fallback:** none.

**Priority:** Later. R1 matters more, since it removes the run altogether.
