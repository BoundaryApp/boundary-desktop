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
- A run can end the host app and carry on in its next launch. A vocabulary's `relaunchAction` names the action that ends the app; it runs only in packages whose roles are all developer, and can't be `always`, take `skipPart` or ask for approval. `runPackage` takes `onCheckpoint`, called after each step and, with `ending` set to the step's id, before a relaunch step; a checkpoint that can't be saved before a relaunch step fails that step and halts the run. `resume` continues from a `RunCheckpoint` and records the ending step from what the next process reports. `readCheckpoint` checks a stored checkpoint's shape, `nextMainStep` gives the step the main loop runs next after a checkpoint, and `RunReport.relaunches` lists each end with how long the app was down.
- `DriverPart`, `HostDriver` and `RunKeeps` take optional synchronous `saveRun` and `loadRun`, so their state for a run reaches the next process. `createHostDriver` keys each part's state by its index.
- `ConductorDeps.checkpoints` is a `RunCheckpointStore` that holds the stored run (`StoredRun`) and the host's `EndRecord`; without it the conductor refuses a package that ends the app, with `HostText.noCheckpoints`. `ConductorDeps.appVersion` is compared at the next launch. `ConductorDeps.onAbort` hears of each Stop, quit or tester halt, so the host can drop anything it armed to end the app for that run.
- `Conductor.relaunchAllowed` says whether a run may end the app now, and `saveForEnd` saves the run just before the host ends it. Only a quit after a successful `saveForEnd`, with no Stop since, keeps the stored run for the next launch; any other quit ends the run and clears it. A kept quit that hasn't ended the process within `QUIT_KEEP_MS` (10 minutes) ends the run as any quit does.
- At launch, `resumeAtLaunch` takes up a stored run and `continueResumed` runs it. `decideResume` continues it only when the end record names the run and its ending step, the package hash and app version are unchanged, and the launch came within `RESUME_LIMIT_MS` (30 minutes). Otherwise the run fails the step it ended during with `HostText.endedDuring`, runs its cleanup pass and always steps, and ends stopped. `ConductorState.continued` marks a run that went on after a restart.
