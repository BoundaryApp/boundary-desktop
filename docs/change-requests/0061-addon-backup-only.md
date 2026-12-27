# 0061 · Back up and restore one add-on's data

**Serves:** putting an add-on's data back after it was removed with `--delete-data` and installed again: automated add-on checks Boundary runs on a developer's own Mac today, and a backup a client could offer before a removal.
**Status:** Sent; R1 and R2 tracked by the stack in [#70](https://github.com/kaxline/sovereign-agent-stack/issues/70), R3 in [#71](https://github.com/kaxline/sovereign-agent-stack/issues/71), none built · R4 has no stack issue yet

## Background

Checked against stack v0.3.25 (ff3c98a0): `scripts/backup.sh` (header, options, `project_name`, the `done` lines), `docs/data-dir.md` "Backups", `scripts/addon.sh` `remove_data` and its flag removal, `scripts/lib/addon_cli.py` `cmd_plan_remove`, `scripts/db.sh` `service-remove`, and the `data` and `backup` fields of `addons/{twenty,vikunja,n8n,lightrag}/addon.json`.

`backup.sh create` copies the whole stack: `data/`, the data root, bind-mounted folders and every named volume. It refuses while any service runs unless given `--stop`, which stops the whole stack. `restore` puts back every part it holds. There is no way to back up or restore one add-on.

The stack already knows what one add-on's data is. `remove --delete-data` gets it from `plan-remove`: the manifest's `data.paths`, `data.volumes` and `data.schemas`, plus `data/addons/<id>/`, less any path another enabled add-on declares (`kept`). Today that covers:

| Add-on | `data` | `backup` |
| --- | --- | --- |
| twenty | path `TWENTY_DATA_DIR` (`./data/twenty`) | secrets `TWENTY_ENCRYPTION_KEY`, `TWENTY_DB_PASSWORD` |
| vikunja | path `VIKUNJA_FILES_DIR` (`./data/vikunja/files`), schema `vikunja` | recommended `VIKUNJA_SECRET` |
| n8n | volumes `n8n_storage`, `gptr_outputs` | secret `N8N_ENCRYPTION_KEY` |
| lightrag | none declared | none |

A whole-stack restore to get one add-on back also rolls back Hermes' sessions and config, every other add-on, and the data root, to the time of the backup. It also needs the whole stack stopped twice.

## R1 · `backup.sh create --only <id>`

**Why:** to save one add-on's data before something deletes it, without stopping the stack or copying everything else.

**Ask:** `--only <id>`, repeatable, limits `create` to the parts of those add-ons: each path and volume `plan-remove` would delete for the add-on (the `delete` and `volume` lines, including `data/addons/<id>/`), and each schema as a `pg_dump --schema` of the shared Postgres. Paths `plan-remove` reports as `kept` are left out and listed under `kept` in `manifest.json` and the `done` line. The add-on's services are stopped for the copy and started again if they were running; the rest of the stack keeps running, and `postgres-db` is started for a schema dump if it isn't running, then stopped again, as `remove_data` does. `manifest.json` records the add-on ids and, for each name in the manifest's `backup.secrets`, a SHA-256 of the value in `.env`, not the value. `--plan` with `--only` lists those parts. An unknown id is `bad_input`.

**Acceptance:** `backup.sh create --only n8n --json` with the stack running writes the `n8n_storage` and `gptr_outputs` volumes and n8n's `data/addons/` folder, stops and starts only n8n's services, and its `done` line lists the parts. `--only vikunja` includes the `vikunja` schema dump and the files folder. `--only lightrag` writes `data/addons/lightrag/` only. Tests cover a running add-on, a disabled one with data kept, a `kept` path, and an unknown id.

**Boundary fallback:** Boundary stops the stack and runs `backup.sh create` without `--only`, then starts the stack again. The fallback goes once the pinned stack has R1 and R2.

**Priority:** Wanted.

## R2 · `backup.sh restore --from DIR --only <id>`

**Why:** to put one add-on's data back without rolling back anything else.

**Ask:** with `--only`, `restore` restores only those add-ons' parts from a backup made by R1 (or the matching parts of a whole-stack backup, if that's practical). It stops the add-on's services, moves each path aside and saves each volume as `restore` does today, restores the schema from its dump (dropping the schema first, keeping the role `service-remove` and `enable` manage), then starts the services that were running. When a `backup.secrets` value in `.env` no longer matches the hash in the backup, restore refuses with `secrets_differ` and names the keys, since the data couldn't be read with the new value. Without `--only` nothing changes.

**Acceptance:** after `remove vikunja --delete-data` and `enable vikunja`, `restore --from DIR --only vikunja` brings back the lists, and Vikunja reads them with the role `enable` created. After the same for Twenty, the workspace and its records are back and the owner can sign in. A backup taken before `N8N_ENCRYPTION_KEY` changed refuses with `secrets_differ`. Hermes' `state.db` is untouched by any of these.

**Boundary fallback:** as for R1, a whole-stack `restore` with the stack stopped. Boundary leaves out `--with-dirs` there, so a `VIKUNJA_FILES_DIR` outside the stack folder isn't put back.

**Priority:** Wanted.

## R3 · Keep `aside` on `restore`'s part lines, and add where volumes were saved

**Why:** `restore` keeps each replaced folder as `PATH.pre-restore-<timestamp>` and deletes nothing. A client that restores after every check removes those folders afterwards, or each restore leaves a full copy of the data on disk. Each folder part's `{"phase":"setup","status":"done"}` line already carries `aside` (checked at v0.3.25), and Boundary reads it there. Volume parts' lines carry nothing.

**Ask:** keep `aside` on folder parts' `setup` lines as it is, and add `saved` to a volume part's line: the file the volume's previous contents went to. With `--only` (R2), the same.

**Acceptance:** a test checks `aside` and `saved` against the disk after a restore with one folder part and one volume part.

**Boundary fallback:** none needed. Boundary deletes the `aside` folders of `data/` and the data root, then the backup folder, which holds the saved volumes.

**Priority:** Later.

## R4 · Sizes in `--plan`

**Why:** a client should check free space before a backup starts, not find out halfway.

**Ask:** each `{"phase":"part",…}` line from `--plan` carries `bytes`, the size on disk of what that part would copy (before compression).

**Acceptance:** `--plan --json` lines have `bytes`; a test checks one path part and one volume part.

**Boundary fallback:** none; Boundary doesn't check space before a backup.

**Priority:** Later.
