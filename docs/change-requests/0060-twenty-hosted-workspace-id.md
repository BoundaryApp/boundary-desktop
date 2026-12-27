# 0060 · Twenty: store a hosted workspace's id and address, and sign in to it by them

**Serves:** making a hosted workspace's read-only key from the owner's sign-in, and members' keys on a hosted workspace ([shared services spec](../shared-services-ux-study/spec.md), ADR 0072 §4; CR 0025 R3–R4).
**Status:** Sent; R1–R3 released in v0.3.24 ([#67](https://github.com/kaxline/sovereign-agent-stack/issues/67)), R1 with a change (the stack reads the id before each owner sign-in, not at connect)

## Background

Checked against stack v0.3.23 (`scripts/crm.sh` `cmd_add`, `cmd_connect`, `cmd_key`; `scripts/twenty_admin.py` `sign_in`, `owner_session`, `workspace_access_token`, `_access_from_login`; `addons/twenty/addon.json`), and Twenty's server source on GitHub `main` (`auth/dto/available-workspaces.dto.ts`, `auth/auth.resolver.ts` `getAuthTokensFromLoginToken` and `validateWorkspaceAccess`, `workspace-domains.service.ts` `resolveWorkspaceAndPublicDomain`).

`crm.sh add` (and the connect hook it hands to) stores a hosted workspace's `url`, `access`, `local`, `workspace_url` and keys. `workspace_url` is `TWENTY_WORKSPACE_URL` or `<url>/`. Nothing stores `workspace_id` for a hosted workspace; only `crm.sh init` sets it, for the local one.

`owner_session` signs in at the stored `url` and lists `availableWorkspacesForSignIn` (`id loginToken`). Without a stored `workspace_id` it takes the only workspace, and refuses with `ambiguous_workspace` when the owner can enter more than one. On a self-hosted Twenty with multi-workspace on, an owner of three workspaces gets `ambiguous_workspace` from every `crm.sh key ... --slug S --owner-stdin`, so neither the read-only key nor members' keys can be made.

Storing `workspace_id` alone may not be enough. `owner_session` exchanges the login token with `getAuthTokensFromLoginToken(loginToken, origin)`, with `origin` the stored `workspace_url`, else `url`. Twenty resolves `origin` to a workspace (`resolveWorkspaceAndPublicDomain`): with multi-workspace on, by its subdomain or custom domain, and refuses a token for another workspace ("Token is not valid for this workspace"). A `url` of the server's base address resolves to no workspace. So the origin has to be the workspace's own address.

Twenty has both values to hand:

- With the workspace's API key, `query { currentWorkspace { id workspaceUrls { subdomainUrl customUrl } } }` on `<url>/metadata` answers the workspace's id and addresses. A read-only check against the failing server confirmed `currentWorkspace { id }` there with the instance's read-write key; on `/graphql` the field doesn't exist.
- `AvailableWorkspace` in the `signIn` answer carries `workspaceUrls { subdomainUrl customUrl }` beside `id` and `loginToken`.

## R1 · Store `workspace_id` and `workspace_url` when a hosted workspace is connected

**Why:** every owner sign-in on a multi-workspace server needs them, and the connect hook already has a key that can read them.

**Ask:** in `crm.sh connect` (the connect hook), after a key passes its check, read `currentWorkspace { id workspaceUrls { subdomainUrl customUrl } }` on `<url>/metadata` with that key, and store `workspace_id` and `workspace_url` (the custom URL when set, else the subdomain URL) with the instance. A sent `workspace_id` or `workspace_url` that disagrees with Twenty's answer is replaced, since the key decides which workspace the agent reaches. A failed read leaves the values as sent and doesn't fail the connect.

**Acceptance:** `addon.sh connect twenty --instance S` of a hosted workspace on a multi-workspace server leaves `workspace_id` and the workspace's own address in `instances/S.json`, and `crm.sh key list --slug S --owner-stdin --json` then answers `done` for an owner of several workspaces. A test covers the read with a stand-in Twenty, including a refused key and a server that doesn't answer.

**Boundary fallback:** until 2026-12-21, before each owner sign-in on a hosted workspace (making its read-only key, checking a kept owner sign-in) and after connecting one, Boundary read the instance's own key with `addon.sh secret twenty --instance S --level rw` (else `ro`), asks Twenty the query above, and stores what differs with `addon.sh configure twenty --instance S` (`twentyWorkspaceIdentity.ts`). It goes away once the pinned stack has R1 and every connected workspace has been connected again or had R2 run on it.

**Priority:** Blocking for multi-workspace servers.

> **Stack reply (accepted with one change, released in v0.3.24):** the read happens before each owner sign-in, not in the connect hook. The hook can't store values (`addon.sh connect` writes what it was sent once the hook passes), so storing from it would need a new hook contract, and reading before each sign-in also covers workspaces connected before the change. Before an owner sign-in on a hosted instance, `owner_session` asks `currentWorkspace { id workspaceUrls { subdomainUrl customUrl } }` on `<url>/metadata` with the read-write key, then the read-only key, and stores `workspace_id` and `workspace_url` (custom URL, else subdomain URL) when they differ. A refused key, an HTML error page or an answer without an id moves to the next key and leaves the stored values alone. A server that doesn't answer fails the command with `server_unreachable` on that first request. So after `addon.sh connect twenty --instance S`, `instances/S.json` gets the id and address on the first `crm.sh key ... --owner-stdin`, not at connect. Checked by `scripts/test-crm-script.py` against a stand-in Twenty; not against a real multi-workspace Twenty, Boundary or Podman. The stack says Boundary's read before each owner sign-in can go, and asks to be told if Boundary needs the values right after a connect.
>
> **Boundary:** it does. The Twenty workspaces list opens a hosted workspace at its `workspace_url`, so Boundary keeps its read after a hosted connect. Its read before each owner sign-in is gone (2026-12-21): making a read-only key and checking a kept owner sign-in leave it to the stack.

## R2 · Pick the workspace by the instance's address in `owner_session`

**Why:** workspaces connected before R1 have no id, and a client may not connect again.

**Ask:** when no `workspace_id` is stored and the owner can enter more than one workspace, ask for `workspaceUrls { subdomainUrl customUrl }` in `sign_in` and take the one workspace whose address matches the stored `workspace_url` or `url` (scheme and host, no trailing `/`). Exchange its login token with that workspace's own address as `origin`. Store the chosen `workspace_id` and `workspace_url` on the instance, so the next sign-in doesn't search again. Keep `ambiguous_workspace` when no address matches or more than one does, and say in its message how many workspaces matched.

**Acceptance:** an owner of three workspaces whose instance `url` is one of them by subdomain gets `done` from `key list`; with a base-address `url` they still get `ambiguous_workspace`. Tests cover a match, no match and two matches.

**Boundary fallback:** as for R1; the refusal reads "That owner can enter more than one workspace on this server" with what Boundary couldn't read and what to do.

**Priority:** Wanted.

> **Stack reply (accepted and built as asked, released in v0.3.24):** with no key read and no stored `workspace_id`, the sign-in asks for `workspaceUrls` and takes the only workspace the owner can enter, else the one whose custom or subdomain address has the scheme and host of the stored `workspace_url` or `url`, and stores its id and address. None or several matching is still `ambiguous_workspace`, with a message saying "none has the address …" or "N of them have the address …". Tests cover a match, no match (a base-address `url`) and two matches.

## R3 · Use the chosen workspace's own address as the sign-in origin

**Why:** a stored `workspace_id` with `workspace_url` left at `<url>/` (what `crm.sh add` stores today, and what a person who set only `workspace_id` has) makes `getAuthTokensFromLoginToken` refuse the token on a multi-workspace server, which reaches clients as `login_refused`, a wrong-password message.

**Ask:** in `owner_session`, use the matched `AvailableWorkspace`'s `workspaceUrls` (custom URL, else subdomain URL) as `origin` when it has one, and fall back to the stored `workspace_url` or `url` only when it has none.

**Acceptance:** an instance with the right `workspace_id` and `workspace_url` of `<base url>/` on a multi-workspace server signs in.

**Boundary fallback:** Boundary stores Twenty's own address as `workspace_url` with the id (R1's fallback).

**Priority:** Wanted.

> **Stack reply (accepted and built, released in v0.3.24):** the login token is exchanged with the chosen `AvailableWorkspace`'s own address (custom URL, else subdomain URL), and with the stored `workspace_url` or `url` only when the sign-in names none. This applies to every owner sign-in, the local instance's included. A Twenty without `workspaceUrls` gets the sign-in again without the field, and the stored address is used.
