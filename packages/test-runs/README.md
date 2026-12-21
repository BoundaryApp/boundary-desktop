# @boundaryapp/test-runs

Runs a scripted test across several people's machines. A test package splits its steps into roles. The developer's machine (the conductor) plays the developer roles and calls each tester's machine for the rest. Steps are actions and state queries the host app carries out itself, expectations on its state or events, and cards that ask the person at a machine to allow the run, get ready, or answer a question. The run ends in a report, which converts to [CTRF](https://github.com/ctrf-io/ctrf) JSON.

Version 0.1.0, MIT licence. The package isn't on npm yet: it is a workspace package of [boundary-desktop](https://github.com/BoundaryApp/boundary-desktop), and its entries point at TypeScript source.

## Entries

| Entry | What it holds |
| --- | --- |
| `./core` | The package format and its parser (`parseTestPackage`), the runner, and the report types. |
| `./protocol` | The wire messages and the `Transport` interface. |
| `./conductor` | `Conductor`, which starts runs and plays the developer roles. |
| `./tester` | `TesterHost`, which takes calls on a tester's machine, and the `CardQueue`. |
| `./driver` | `createHostDriver` and `DriverPart`, which carry out steps on one machine. |
| `./host` | `HostPolicy`, `TesterPolicy`, `HostText` and the default wording. |
| `./ctrf` | `toCtrf`, which turns a report into CTRF 0.3.0 JSON. |
| `./relay` | A WebSocket relay (a hub, a Bun server and a client `Transport`) for hosts without peer networking. |
| `./playwright` | `createPlaywrightPart`, a driver part for web pages. Needs `playwright-core` 1.40 or later, an optional peer dependency. |

The package imports nothing but `zod`, apart from the Playwright entry. Every timer comes from a clock the host passes in, so tests run on fake timers.

## What a host provides

A host is the app being tested. It provides five things.

**A vocabulary**, in `HostPolicy.vocabulary`: the package format string it reads, its actions, state queries, events and log files, and the arguments each action needs. `parseTestPackage(input, vocabulary)` refuses a package that names anything else, so a package written for one host fails at parse time on another, never halfway through a run. The vocabulary also names the host's status action (the runner's closing check), its leftovers query and clear action, and the actions only the developer's machine may run.

Each host picks its own format string, named `<host>-test-package/<version>` by convention, such as `counter-test-package/1`. A package is only valid against the vocabulary it was written for, so there is no shared format string.

**A `Transport`** (`./protocol`) that carries messages between the conductor and testers: `send(to, payload)` returns false rather than throwing, `subscribe(handler)` delivers every message with the sender's `PeerRef`, `isOnline(to)` reports presence, and `maxPayloadBytes` caps one payload as JSON text. The transport has to authenticate `from.peer`; the tester host drops calls from any peer other than the conductor that started its run. Calls, cards and replies are split or sized to `maxPayloadBytes`, and a call that can't fit fails its step. The relay below is one transport; a host with its own peer networking can provide another.

**A `HostDriver`** (`./driver`) that carries out steps on its machine. `createHostDriver({ parts, now, leftoversQuery, clearLeftoversAction })` builds one from `DriverPart`s, each with action handlers, state queries, a cleanup that runs when the run ends, and optionally `leftovers` and `clearLeftovers` for what earlier runs left behind. An action goes to the first part that has it. The returned driver's `emit(run, kind, data)` records an event for `expect` steps that wait on events. `createPlaywrightPart(page)` is a ready-made part with `ui.goto`, `ui.click`, `ui.fill`, `ui.press` and `ui.wait-for`, and the queries `ui.text`, `ui.visible`, `ui.count` and `ui.url`.

**A `CardHost`** (`./tester`) that shows cards to the person at the machine and returns their answer. `CardQueue` implements it: give it a clock and a `publish(cards)` callback, render the first open card, and call `queue.answer(id, value)` when the person picks. The answers are `allowed` or `declined` for start, destructive and approval cards, `ready` or `not-now` for ready cards, and one of `card.answers` for a question. A question's answers include `Not sure`, and `I didn’t see it` when it follows a ready step; both record the step as not observed rather than failed.

**A `HostPolicy`** (`./host`) for everything else the conductor and tester host decide: which packages and flags this build can run (`packageRefusal`, `flagRefusal`), the report's `format`, how to describe an action on a card (`describeAction`) and what a run will do on the start card (`describeStart`), how to count and word leftovers, what cleanup left, and the wording overrides in `text`. Unset wording falls back to `MACHINE_TEXT`, which says "machine". A tester also needs a `TesterPolicy`: whether a channel may start runs (`allows`), a change listener, and where to record a finished run.

`examples/web-host/host.ts` has a complete set for a web page with a counter.

## Runs that end the app

A package can end the host app partway and carry on in its next launch. The host names the action that does it in `vocabulary.relaunchAction`, gives the conductor a `RunCheckpointStore` in `ConductorDeps.checkpoints` and its version in `appVersion`, and adds `saveRun` and `loadRun` to each `DriverPart` (and `RunKeeps`) that holds state for a run. The runner saves a checkpoint after each step and another, naming the step, before the relaunch action runs.

The host's handler for that action checks `conductor.relaunchAllowed(run)`, calls `conductor.saveForEnd(run)`, writes an `EndRecord` and only then ends the app; when `saveForEnd` returns false it ends nothing and fails the step. A quit after that save keeps the stored run, and any other quit or a Stop ends the run as usual. `ConductorDeps.onAbort` tells the host when a run is aborted, so anything it armed to end the app later can be dropped.

At the next launch, call `conductor.resumeAtLaunch(now)` before the app is ready for steps and `conductor.continueResumed()` once it is. The run continues when the end record matches (`decideResume`); otherwise it fails the step the app ended during, runs its cleanup pass and ends stopped.

## A run over the relay

The relay forwards messages between peers in a room and stores nothing. On Bun:

```ts
import { createRelay } from '@boundaryapp/test-runs/relay';

const relay = createRelay({
  port: 8787,
  roomTokenValid: (room, token) => room === 'counter-demo' && token === 'demo-token',
});
```

Each side connects with the client transport, which resolves once the relay has given it a peer id:

```ts
import { createRelayTransport } from '@boundaryapp/test-runs/relay';

const transport = await createRelayTransport({
  url: 'ws://127.0.0.1:8787',
  room: 'counter-demo',
  token: 'demo-token',
  name: 'Sam', // shown to the other peers, such as on the conductor's start card
});
```

The tester's machine runs a `TesterHost` on its transport and feeds it every message:

```ts
import { CardQueue, TesterHost } from '@boundaryapp/test-runs/tester';

const cards = new CardQueue({ clock, publish: (open) => render(open[0]) });
const tester = new TesterHost({
  driver, cards, transport, policy, testerPolicy,
  packages: [counterPackage],
  clock, log: console.log,
  nameOf: (from) => transport.nameOf(from.peer) ?? 'Someone',
  channelName: () => 'Counter demo',
});
transport.subscribe((from, payload) => tester.receive(from, payload));
```

The developer's machine runs a `Conductor` and starts the package, assigning each tester role to a peer id:

```ts
import { Conductor, RunConfirmations } from '@boundaryapp/test-runs/conductor';

const conductor = new Conductor({
  driver, cards, transport, policy,
  confirmations: new RunConfirmations(),
  packages: [counterPackage],
  recordReport: () => {},
  clock, log: console.log,
  writeReport: async (report) => saveSomewhere(report),
  me: () => ({ identity: transport.me.peer, name: 'Dana' }),
  nameOf: (to) => transport.nameOf(to.peer) ?? to.peer,
  newRunId: () => sixteenHexCharacters(),
  transportRunning: () => transport.connected,
});
transport.subscribe((from, payload) => conductor.receive(from, payload));

const started = await conductor.start({
  packageId: 'count-to-two',
  channel: 'counter-demo',
  assignments: { tester: testerPeerId },
});
```

`start` resolves once every tester has allowed the run, or with the first refusal. The run goes on from there; `conductor.onState(fn)` reports each change, and the run has ended when `conductor.state().status` is `done`. `writeReport` gets the report, and `toCtrf(report, { name })` from `./ctrf` converts it.

### What the relay does and doesn't do

- **Identity.** The relay gives each connection its own peer id and stamps it on every message it forwards, so a peer can't send as another. The room token decides who may join. `roomTokenValid` may return `{ name }` to bind the shown name to the token; otherwise the joiner's own name is shown. A name already online in the room is refused.
- **No reconnect.** A peer id lasts as long as its connection, and the client doesn't reconnect. When a tester's socket drops, the conductor sees it go offline and stops the run, and the tester host ends its side after two minutes without a call. When the conductor's own socket drops, the run stops with `HostText.connectionLost`, "This machine lost its connection to the testers." by default. Reconnecting gives a new peer id, so start a new run.
- **Payload limit.** 4,096 bytes per payload by default. The hub refuses a limit under 1,024 bytes, and the client refuses to join a relay that announces one, since calls, cards and reply chunks need room for their envelope.
- **No hardening.** The relay has no connection caps or rate limits. Run it for peers that hold the room token, not on an open network.

## Example

`examples/web-host` is the counter page as a tester, a relay, and a conductor script; its README says how to run it. `src/__tests__/webHostExample.test.ts` runs the same host code over a relay in one process.

## Changes

See [CHANGELOG.md](./CHANGELOG.md).
