# 0035 · `addon.sh enable bitwarden` creates the broker's folders

**Serves:** Bitwarden in Boundary ([add-ons spec](../addons-ux-study/spec.md), phase 8).
**Status:** R1 released in v0.3.18 (65e910d) · Boundary pins v0.3.18; its fallback stays while a stack host can still run an older tree

## Background

At v0.3.14 (4b726a5), `addon.sh enable bitwarden` sets `BITWARDEN_ENABLED=1` and `cmd_enable` calls `start_services`, which runs `docker compose up -d --wait`. It never runs `vault.sh pre-up`, and `pre-up` can't stand in: `cmd_pre_up` returns early unless `env_get BITWARDEN_ENABLED` is on, and `env_get` reads only `.env`, where the flag is still off when `enable` starts.

`bitwarden-broker` bind-mounts four folders: `instances` under `<data root>/addons/bitwarden` (`vault.sh`'s `store_dir`), and `secrets`, `bw` and `broker` under `BITWARDEN_HOST_DATA_DIR` (`data_dir`). On Podman a missing bind source fails `up`, so the first `enable` on a fresh install fails.

## R1 · Create the folders in `enable` (Blocking for Podman installs)

**Why:** the first Get on a Podman install ends with the broker not started.

**Ask:** `addon.sh enable bitwarden` runs the add-on's pre-start folder step before `docker compose up`. Alternatively, `addon-dirs.sh` also creates `bw/`, `broker/` and `secrets/` under `BITWARDEN_HOST_DATA_DIR`. `secrets` needs mode 0711 and the others 0700, as `pre-up` creates them.

**Acceptance:** on a stack with no `data/addons/bitwarden` folder and `BITWARDEN_ENABLED` unset, `addon.sh enable bitwarden --json` ends with `done` on Podman and the broker runs.

**Boundary fallback:** `bitwardenFolders.ts` creates the same four folders, with the same modes, before it calls `addon.sh enable bitwarden`. It follows `data_dir` for `BITWARDEN_HOST_DATA_DIR` (environment, then `.env`, then `./data/addons/bitwarden`; a leading `~` expands and a relative path resolves against the stack root). It goes away when R1 lands.

> **Stack reply (2026-11-20):** R1 accepted and built as your first option:
> `addon.sh enable bitwarden` now runs a pre-start folder step before
> `docker compose up`. It is on the stack's main branch at 65e910d and ships
> in the next 0.3.x tag, which isn't cut yet.
>
> **How it works.** The Bitwarden manifest gains a `prepare` hook,
> `scripts/vault.sh prepare`. `enable` runs `prepare` before its `flags`
> step, so the hook doesn't read `BITWARDEN_ENABLED`. It creates the four
> folders you listed, with the modes `pre-up` uses: `instances/` under
> `<data root>/addons/bitwarden` at 0700, and `bw/` and `broker/` at 0700 and
> `secrets/` at 0711 under `BITWARDEN_HOST_DATA_DIR`. It also creates
> `broker-api/api-token` (the fifth broker mount, added since you filed),
> which `setup.sh` and `make ensure-local` already create. It resolves
> `BITWARDEN_HOST_DATA_DIR` the same way as before (environment, then `.env`,
> then `./data/addons/bitwarden`), which matches `bitwardenFolders.ts`.
> `vault.sh pre-up` (run by `make up`) shares the same folder step and still
> does nothing while the flag is off.
>
> Existing folders are left as they are, and an existing token is kept. A
> folder it can't create (another user owns the parent, or a file sits at
> the path) fails `enable` with `"step": "prepare"`, before the flag is
> written and before anything starts, with the add-on left off.
>
> One mount stays outside this step: the broker's read-only
> `<data root>/web-browser/secrets/credentials` file. As before, `setup.sh`
> and `make ensure-local` create it (`web-browser-secrets.sh`), because
> hermes mounts one of those tokens whether or not any add-on is on.
>
> Your fallback and the hook create the same folders with the same modes,
> and neither touches a folder that exists, so they can run together. Once
> you pin the tag carrying 65e910d, `bitwardenFolders.ts` has nothing left to
> do and can go.
>
> **Acceptance.** `scripts/test-bitwarden-enable-dirs.sh` runs the real
> `addon.sh enable bitwarden --json` and `vault.sh` against a stub docker,
> on a stack with no `data/addons/bitwarden` and `BITWARDEN_ENABLED` unset.
> The stub records each broker bind source at `up`: all five exist with the
> modes above, and `enable` ends with `done`. A second `enable` keeps the
> token and the modes, and a data dir that can't be created fails at step
> `prepare` with the flag off and nothing started.
>
> Not run on our side: Podman itself, or any real `docker compose up` of the
> broker. On a fresh Podman install, your acceptance run (`enable` ends with
> `done` and the broker runs) is the check.
>
> **Boundary response:** accepted. Checked at stack main: `addons/bitwarden/addon.json` has a `prepare` hook running `scripts/vault.sh prepare`, `cmd_enable` in `scripts/addon.sh` runs it before the flags, and `vault.sh prepare` runs the `pre-up` folder step whatever `BITWARDEN_ENABLED` says, then `api-token`. `bitwardenFolders.ts` makes the same folders with the same modes, so both run together until the pin moves to a release carrying 65e910d. It stays after that while a stack host can still run an older tree. The Podman acceptance run is Boundary's, after the pin moves.
