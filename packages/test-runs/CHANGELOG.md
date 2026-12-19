# Changelog

## 0.1.0 (unreleased)

First version.

- Hosts provide a vocabulary, a `Transport`, a `HostDriver` built from `DriverPart`s, a `CardHost` and a `HostPolicy`. A golden fixture pins the wire format.
- `toCtrf` converts a run report to CTRF 0.3.0 JSON.
- A WebSocket relay for hosts without peer networking: a hub with the forwarding rules, a Bun server, and a client `Transport`. The relay assigns peer ids, binds names to room tokens when asked, refuses duplicate names, and refuses payload limits under 1,024 bytes.
- `createPlaywrightPart` gives a host `ui.*` actions and queries on a Playwright page. `ui.text` reads a field's value as it is, spaces included, and an element's text trimmed.
- When the conductor's own transport drops, the run stops with `HostText.connectionLost` instead of naming a tester's machine.
- A destructive card's `backup` says `everything` or `only`, from the new `RunKeeps.copies`.
- `examples/web-host`: a counter page as a tester host, with a relay and a conductor script.
- `TesterRunInfo.answers` lists the questions the tester answered, for a Change answer control, and `TesterHostDeps.changed` reports when that list changes. `TesterHost.correctAnswer` refuses a question the tester hasn't answered and a correction the transport couldn't take, instead of returning `ok`.
