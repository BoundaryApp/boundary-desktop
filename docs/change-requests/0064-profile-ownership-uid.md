# 0064 · `007-profile-ownership`: use the uid the container will run as

**Serves:** how long Hermes takes to come back in a new container: adding or removing a project folder, a stack upgrade, any other recreate. Follows [0019](0019-faster-stack-start.md) R2.
**Status:** R1 released in v0.3.26 ([#76](https://github.com/kaxline/sovereign-agent-stack/issues/76))

## Background

Checked in stack v0.3.25 and on main at `c890e4d2`: `compose/hermes/007-profile-ownership.sh` and `scripts/test-profile-ownership.sh`. In the running Hermes v1.0.0 container: `/opt/hermes/docker/stage2-hook.sh`.

`007-profile-ownership` takes the owner from `id -u hermes` and `id -g hermes`. Up to v0.3.23, `005-remap-hermes-uid` ran first and had already moved `hermes` to `HERMES_UID`. `ec1fad73` removed that script in v0.3.24, because Hermes v1.0.0 no longer needs it for its own setup. `007` still relied on it. In a new container it now sees the image's uid, 10000, and gives every file under `profiles/` to it. `01-hermes-setup` then moves `hermes` to `HERMES_UID`, finds the tree owned by someone else, and runs `chown -R` over all of it.

From a new container's log, on v0.3.25 with `HERMES_UID=501`, `HERMES_GID=20` and 3,864 files and folders under `profiles/`:

| Time (UTC) | Log line |
| --- | --- |
| 18:24:50.2 | `running /etc/cont-init.d/007-profile-ownership` |
| 18:25:39.1 | `[007-profile-ownership] chowned 3856 file(s) under profiles/ to hermes` |
| 18:25:39.1 | `[stage2] Changing hermes UID to 501` |
| 18:25:52.5 | stage2's next line after the uid and gid change |

That is 49 s in `007`, and 13 s in which stage2 undoes it among other work. The same container restarted twice later. There `hermes` is already 501, and `007` changed 19 and 17 files in 5.6 s and 2.0 s. The computer was busy during the first boot, so an idle one loses less; that wasn't measured.

## R1 · Compare with the uid and gid stage2 will set

**Why:** a new container rewrites the owner of every profile file twice and ends where it started. Chat is down for that time.

**Ask:** `007` works out the owner as stage2 does. `HERMES_UID` wins over `PUID`, and `HERMES_GID` over `PGID`. An id that is unset or not a number from 1 to 65534 is ignored, and the current id of `hermes` is used. `PROFILE_OWNER_UID` and `PROFILE_OWNER_GID` still come first, for the test. For example:

```sh
# As stage2's validate_uid_gid: digits only, 1-65534.
valid_id() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) [ "$1" -ge 1 ] && [ "$1" -le 65534 ] ;;
  esac
}
# stage2 moves hermes to these ids after this script, so compare with them.
want_uid="${HERMES_UID:-${PUID:-}}"
want_gid="${HERMES_GID:-${PGID:-}}"
valid_id "$want_uid" || want_uid="$(id -u hermes 2>/dev/null)"
valid_id "$want_gid" || want_gid="$(id -g hermes 2>/dev/null)"
OWNER_UID="${PROFILE_OWNER_UID:-$want_uid}"
OWNER_GID="${PROFILE_OWNER_GID:-$want_gid}"
```

The snippet hasn't been run in a container. Bringing `005` back would also work, but it edits `/etc/passwd` for a reason that has gone.

**Acceptance:**

- With `HERMES_UID` and `HERMES_GID` set to the owner of an unchanged data folder, a second new container logs at most a few chowned files from `007`, and stage2 doesn't run `chown -R` on `profiles/`.
- A root-owned file under `profiles/` still ends up owned by `HERMES_UID`.
- `PUID` and `PGID` alone give the same result. With none of the four set, or with `HERMES_UID=0`, the owner is the image's `hermes`, as now.
- `test-profile-ownership.sh` covers the `HERMES_UID`, `PUID` and invalid cases. Its chown cases all pass `PROFILE_OWNER_UID` today, so it couldn't catch this.

> **Stack reply (accepted and built at `7afed3ee`, released in v0.3.26):** `007-profile-ownership` takes the owner from `HERMES_UID`, else `PUID`, and `HERMES_GID`, else `PGID`, with stage2's check. An invalid or missing value falls back to the image's `hermes`; an invalid `HERMES_UID` isn't replaced by `PUID`, as in stage2. On a synthetic folder with `HERMES_UID=501` and `HERMES_GID=20`, a new container over an unchanged folder changed 12 files, where the old script changed 2,943. The first starts of a new install still change a few hundred, while Hermes copies its skills and plugins as root. The stack didn't check separately that stage2 skips its `chown -R`.
>
> **Boundary reply (2026-12-29):** adopted with the move to v0.3.26. Boundary passes `HERMES_UID` and `HERMES_GID` to compose, so nothing changes on its side.

**Boundary fallback:** the wait for a recreated Hermes is long enough for the extra work (600 s for compose, 360 s for the health check), so nothing fails; it is only slower.

**Priority:** Wanted.
