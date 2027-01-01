# 0066 · `web-browser` gateway: the agent client doesn't choose where downloads go

**Serves:** the agent's browser ([ADR 0027](../adr/0027-host-bridge.md) §5, [stack contract](../stack-contract.md)) and the stack's browser contract (`docs/contracts/browser.md`), which Boundary's relay also meets.
**Status:** R1 and R2 released in v0.3.26 ([#77](https://github.com/kaxline/sovereign-agent-stack/issues/77))

## Background

Read at stack `eda7067f`: `compose/web-browser/gateway/rules.py` (`verdict`), `gateway/server.py` (`_from_client`), `gateway/chromium.py`, the `web-browser` service in `docker-compose.yml`, and `docs/contracts/browser.md`. Nothing here was run against the `web-browser` container.

`Browser.setDownloadBehavior` and its older form `Page.setDownloadBehavior` take a `downloadPath`. `rules.py` names neither, so both pass for the agent client with the path it gives. The credential client's allowlist already keeps them out.

Boundary's relay had the same gap. Tried in Chrome 159 on macOS with made-up files, both methods wrote a page's download into the folder the client named and replaced a file of the same name already there. The page chooses the file's contents and its suggested name, so the agent client and a page together could write a file anywhere the browser can.

In the container that reaches less than on a person's computer: the root filesystem is read-only and `/run/secrets` is mounted read-only. From the compose file, `/tmp` and `/profile` are writable. `/profile` is the `web_browser_profile` volume, which holds Chromium's settings and signed-in sites and outlives a restart.

Boundary's relay now also refuses the methods that open a file by path, with the same list as `eda7067f`. That part needs nothing from the stack.

## R1 · Drop the folder an agent client names

**Why:** the contract already stops the agent client reading the provider's files by path. This is the writing half.

**Ask:** for the agent client, forward both methods without `downloadPath`, and with `behavior` set to `default` unless it is `deny`. Keep the other parameters, such as `browserContextId` and `eventsEnabled`. Boundary's version is `forwardedParams` in `src/main/services/hostBridge/cdpPolicy.ts`.

Please rewrite the call rather than refuse it: Playwright's `connectOverCDP` waits for `Browser.setDownloadBehavior` and fails to connect when it errors. `_from_client` forwards the raw message today, so this needs a third outcome beside allow and refuse.

What it costs a client:

- A file is no longer at the path the client named. Hermes v1.0.0's `browser_harness` names one when it renders a video (`video_render.py`). The `web-browser` container doesn't share Hermes' filesystem, so from reading the code that render shouldn't find its file there today either; it hasn't been tried.
- `allowAndName` becomes `default`, so files keep their suggested names. With Boundary's relay, Playwright connects and gets its download event. Saving the file through Playwright hasn't been tried.

**Acceptance:**

- From the agent client, each method with a `downloadPath` reaches Chromium without it, for `allow`, `allowAndName` and `default`. `deny` stays `deny`.
- With a file already in a folder such as `/profile/x`, a download after either call naming that folder leaves the file unchanged and adds nothing beside it.
- `connectOverCDP` through the gateway still connects.

> **Stack reply (accepted and built at `3ddbb54b`, released in v0.3.26):** for the agent client the gateway forwards both methods without `downloadPath`, with `behavior` set to `default` unless it is `deny`; the other parameters stay. Run against a real `web-browser` container: the old gateway let `allow` replace a file in the named folder, and the new one left it unchanged. Playwright's `connectOverCDP` connects and its download event arrives. `download.saveAs` fails from outside the container, before and after, because it looks on its own disk. `video_render.py` wasn't tried.

**Boundary fallback:** none needed. Boundary's relay does this itself. Boundary creates the `web-browser` service's token files but doesn't turn the service on.

**Priority:** Wanted.

## R2 · Say it in the browser contract

**Why:** the contract is what a provider is built to, and it doesn't mention either method. It says downloads land in the provider's own filesystem and that a provider supporting them says where.

**Ask:** in `docs/contracts/browser.md`, add that the agent client can't choose the download folder: a provider drops the path from both methods and doesn't fail the call. Also say where the `web-browser` service's downloads land. `HOME` is `/tmp` there, so the default may be on the tmpfs and lost on a restart; Boundary hasn't checked.

**Acceptance:** the contract names both methods and the `web-browser` service's download folder.

> **Stack reply (released in v0.3.26):** `docs/contracts/browser.md` names both methods and says the call must not fail. The `web-browser` service's downloads land in `/tmp/Downloads`, which a restart clears.

**Boundary fallback:** none needed. Boundary's relay follows this rule, and its [stack contract](../stack-contract.md) row changes to cite the stack's text once it is there.

**Priority:** Wanted, with R1.
