import type { UpdatableAddonId } from '../../../shared/types/addonUpdates';
import { summarizeDownload, tallyDownload, type ComposeProgressEvent, type DownloadTally } from '../../../shared/startupDownload';
import { errorText } from '../../../shared/utils/errorText';
import { isRecord } from '../../../shared/utils/isRecord';
import type { ProjectEnv } from '../assistant/projectEnv';
import type { AssistantStackAccess } from '../assistant/stackAccess';
import { ADDON_ENTRIES } from './addonCatalog';
import { parseComposePsRows, psRowService } from './addonFitCheck';
import { ADDON_IMAGES } from './addonImages';
import type { AddonOffer } from './addonOffers';
import type { AddonReport } from './addonRunSteps';
import { Cancelled, StepFailed, errorLines } from './addonRunState';
import { ADDON_SCRIPT_TIMEOUT_MS } from './addonScript';
import { holdPendingAddonUpdate, type AddonVersionRecords } from './addonVersionStore';

// One add-on's update to a published image (docs/updates-plan.md decision 12), and Get at that
// image. Both write `pending` before the `.env` key, so a start of the stack after a crash can put
// the earlier value back (`settlePendingAddonUpdate`, stackImagePins.ts).

/** An update run's input, kept in the journal. */
export interface AddonUpdateInput {
  addon: UpdatableAddonId;
  version: string;
  /** The `.env` key that names the image. */
  key: string;
  /** The image, with its tag and digest. */
  ref: string;
  /** The stack release the version was offered on. */
  stack: string;
  /** The version it replaces, for the screen; null when the stack's files don't name one. */
  from: string | null;
}

/** The bodies of an update run's steps. They throw StepFailed to fail and Cancelled to stop. */
export interface AddonUpdateRunner {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** `previous` is what `.env` has for the key; null when it has nothing. */
  check(input: AddonUpdateInput, signal: AbortSignal): Promise<{ previous: string | null }>;
  /** Pulls the image while the old containers run. */
  download(input: AddonUpdateInput, signal: AbortSignal, report: AddonReport): Promise<void>;
  /** Moves the add-on to the image. Throws UpdateFailed when `restore` has to follow. */
  apply(input: AddonUpdateInput, previous: string | null, signal: AbortSignal, report: AddonReport): Promise<void>;
  /** Puts `previous` back. With `unhealthy`, records that the version doesn't start here. */
  restore(input: AddonUpdateInput, previous: string | null, unhealthy: boolean, report: AddonReport): Promise<void>;
}

/** An update that failed after it began to change the add-on. */
export class UpdateFailed extends StepFailed {
  constructor(
    message: string,
    logTail: string[],
    /** The new containers were created and didn't get healthy, so the version is at fault. */
    readonly unhealthy: boolean
  ) {
    super('update', message, logTail);
  }
}

/** The version records and the `.env` key they go with, on the stack Boundary manages here. */
export interface AddonVersionDeps {
  /** The current offer; with `ref`, that image's alone, even after it failed here. */
  offer(id: UpdatableAddonId, ref?: string): Promise<AddonOffer | null>;
  records(): AddonVersionRecords;
  updateRecords(change: (records: AddonVersionRecords) => AddonVersionRecords): void;
  readEnv(): Promise<Record<string, string>>;
  env: ProjectEnv;
  log(message: string, data: Record<string, unknown>): void;
}

export interface AddonUpdateDeps extends AddonVersionDeps {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** The release of the stack that is installed. */
  stackVersion(): string | null;
  stackReady(): boolean;
  /** Resolves once no start of the stack is under way. */
  startSettled(): Promise<void>;
  isInstalled(id: UpdatableAddonId): Promise<boolean>;
  hasDiskRoom(id: UpdatableAddonId): Promise<boolean>;
  /** `--profile` arguments that reach the installed add-ons' services. */
  profileArgs(): Promise<string[]>;
  compose: AssistantStackAccess['compose'];
  composeStreaming: AssistantStackAccess['composeStreaming'];
  /** Asks Hermes to reconnect to the add-on's tools. */
  wake(id: UpdatableAddonId): Promise<void>;
  now(): Date;
}

/** Why the containers didn't come up. `started`: `up` itself failed, so they may have been created. */
interface BringUpFailure {
  lines: string[];
  started: boolean;
}

const PS_TIMEOUT_MS = 30_000;
const RESTART_TIMEOUT_MS = 120_000;
/** What `up` gets on top of its own health wait, to recreate the containers and to report. */
const UP_MARGIN_MS = 120_000;
const LOG_LINES = 20;

function progressEvent(line: string): ComposeProgressEvent | null {
  try {
    const event: unknown = JSON.parse(line);
    return isRecord(event) ? event : null;
  } catch {
    return null;
  }
}

/** A failed compose call's lines for the log: what its JSON progress says went wrong, and any other text. */
function failureLines(stderr: string, code: number | null): string[] {
  const lines = stderr.split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [];
    const event = progressEvent(line);
    if (!event) return [line];
    if (event.error === true && typeof event.message === 'string') return [event.message];
    return event.status === 'Error' ? [[event.id, event.text, event.details].filter(Boolean).join(' ')] : [];
  });
  return lines.length ? lines.slice(-LOG_LINES) : [`compose exited with code ${code}`];
}

const clearPending = (records: AddonVersionRecords, id: UpdatableAddonId): AddonVersionRecords =>
  records.pending?.id === id ? { ...records, pending: null } : records;

/** The version works: `installed` names it, and nothing is pending or held against it. */
function recordInstalled(records: AddonVersionRecords, id: UpdatableAddonId, key: string, ref: string): AddonVersionRecords {
  return {
    installed: { ...records.installed, [id]: { key, ref } },
    failed: records.failed.filter((failure) => failure.id !== id || failure.ref !== ref),
    pending: records.pending?.id === id ? null : records.pending,
  };
}

/** Puts the key back to `previous` when `.env` still names `ref`. */
async function putBack(deps: AddonVersionDeps, key: string, ref: string, previous: string | null): Promise<void> {
  if ((await deps.readEnv())[key] !== ref) return;
  if (previous === null) await deps.env.unset([key]);
  else await deps.env.set({ [key]: previous });
}

export function createAddonUpdateRunner(deps: AddonUpdateDeps): AddonUpdateRunner {
  const nameOf = (id: UpdatableAddonId) => ADDON_ENTRIES[id].name;

  /** The add-on's containers, stopped ones included. */
  async function containers(id: UpdatableAddonId) {
    const { services } = ADDON_IMAGES[id];
    const { stdout } = await deps.compose([...(await deps.profileArgs()), 'ps', '-a', '--format', 'json', ...services], {
      timeout: PS_TIMEOUT_MS,
    });
    return parseComposePsRows(stdout).flatMap((row) => {
      const service = String(psRowService(row));
      return services.includes(service)
        ? [{ service, state: String(row.State ?? '').toLowerCase(), health: String(row.Health ?? '').toLowerCase() }]
        : [];
    });
  }

  /**
   * Whether a failed `up` is the version's fault: its containers started and aren't healthy. A
   * stopped stack or engine isn't, nor is a container that was never started, as with a port in use.
   */
  async function startedUnhealthy(id: UpdatableAddonId): Promise<boolean> {
    if (!deps.stackReady()) return false;
    try {
      return (await containers(id)).some(
        ({ state, health }) => state !== '' && state !== 'created' && (state !== 'running' || (health !== '' && health !== 'healthy'))
      );
    } catch {
      return false;
    }
  }

  /** Recreates the add-on's containers on the image `.env` names and waits until they are healthy. Null when they are. */
  async function bringUp(id: UpdatableAddonId): Promise<BringUpFailure | null> {
    const { services, restartAfter, healthTimeoutMs } = ADDON_IMAGES[id];
    const profiles = await deps.profileArgs();
    const wait = ['--wait', '--wait-timeout', String(healthTimeoutMs / 1000)];
    const up = await deps.composeStreaming([...profiles, 'up', '-d', '--no-deps', ...wait, ...services], {
      onLine: () => undefined,
      timeout: healthTimeoutMs + UP_MARGIN_MS,
    });
    if (up.code !== 0) return { lines: failureLines(up.stderr, up.code), started: true };
    if (restartAfter.length > 0) {
      try {
        await deps.compose([...profiles, 'restart', ...restartAfter], { timeout: RESTART_TIMEOUT_MS });
      } catch (error) {
        return { lines: errorLines(error), started: false };
      }
    }
    try {
      await deps.wake(id);
    } catch (error) {
      deps.log('update: tools not woken', { id, error: errorText(error).slice(0, 300) });
    }
    return null;
  }

  const stackMoved = ({ addon, version, stack }: AddonUpdateInput): StepFailed | null =>
    deps.stackVersion() === stack
      ? null
      : new StepFailed('update', `The agent stack was updated before ${nameOf(addon)} ${version} was, so the update stopped.`, []);

  return {
    exclusive: deps.exclusive,

    async check(input, signal) {
      const { addon, key, ref, version, stack } = input;
      const name = nameOf(addon);
      const fail = (message: string, lines: string[] = []) => new StepFailed('check', message, lines);
      if (deps.stackVersion() !== stack || (await deps.offer(addon, ref)) === null) {
        throw fail(`${name} ${version} isn’t offered for this agent stack any more.`);
      }
      if (!(await deps.isInstalled(addon))) throw fail(`${name} is off. Turn it on, then update it.`);
      let running: string[];
      try {
        running = (await containers(addon)).filter(({ state }) => state === 'running').map(({ service }) => service);
      } catch (error) {
        throw fail('The container engine didn’t answer.', errorLines(error));
      }
      if (!ADDON_IMAGES[addon].services.every((service) => running.includes(service))) {
        throw fail(`${name} isn’t running. Start it, then update it.`);
      }
      if (!(await deps.hasDiskRoom(addon))) throw fail(`There isn’t enough disk space to download ${name} ${version}.`);
      if (signal.aborted) throw new Cancelled();
      return { previous: (await deps.readEnv())[key] || null };
    },

    async download(input, signal, report) {
      const { addon, key, ref, version } = input;
      let tally: DownloadTally = {};
      report({ step: 'download' });
      const pull = await deps.composeStreaming(
        ['--progress', 'json', ...(await deps.profileArgs()), 'pull', '--policy', 'missing', ...ADDON_IMAGES[addon].services],
        {
          // The key in the environment wins over `.env`, which keeps naming the running version.
          env: { [key]: ref },
          signal,
          timeout: ADDON_SCRIPT_TIMEOUT_MS.enable,
          onLine: (line) => {
            const event = progressEvent(line);
            const next = event ? tallyDownload(tally, event) : tally;
            if (next === tally) return;
            tally = next;
            const { receivedBytes, seenBytes } = summarizeDownload(tally);
            report({ step: 'download', bytes: { done: receivedBytes, total: seenBytes } });
          },
        }
      );
      if (signal.aborted || pull.cancelled) throw new Cancelled();
      if (pull.code !== 0) {
        throw new StepFailed('download', `${nameOf(addon)} ${version} didn’t download.`, failureLines(pull.stderr, pull.code));
      }
    },

    // A resumed run starts here again. `.env` can't say which image runs: a start of the stack may
    // have put the earlier one back with the new container still up, so `up` runs either way.
    apply: (input, previous, signal, report) =>
      holdPendingAddonUpdate(async () => {
        const { addon, key, ref, version } = input;
        await deps.startSettled();
        if (signal.aborted) throw new Cancelled();
        if (deps.records().installed[addon]?.ref === ref && (await deps.readEnv())[key] === ref) return;
        const movedBefore = stackMoved(input);
        if (movedBefore) {
          deps.updateRecords((records) => clearPending(records, addon));
          throw movedBefore;
        }
        if (!deps.stackReady()) throw new StepFailed('update', 'The agent stack stopped before the update began.', []);

        report({ step: 'update' });
        deps.updateRecords((records) => ({ ...records, pending: { id: addon, key, ref, previous } }));
        let failure: BringUpFailure | null;
        try {
          await deps.env.set({ [key]: ref });
          failure = await bringUp(addon);
        } catch (error) {
          failure = { lines: errorLines(error), started: false };
        }
        // A stack update that ran meanwhile chose its own image and started it.
        const movedDuring = stackMoved(input);
        if (movedDuring) {
          deps.updateRecords((records) => clearPending(records, addon));
          throw movedDuring;
        }
        if (failure) {
          const unhealthy = failure.started && (await startedUnhealthy(addon));
          throw new UpdateFailed(`${nameOf(addon)} ${version} didn’t start.`, failure.lines, unhealthy);
        }
        deps.updateRecords((records) => recordInstalled(records, addon, key, ref));
      }),

    restore: (input, previous, unhealthy, report) =>
      holdPendingAddonUpdate(async () => {
        const { addon, key, ref, version } = input;
        await deps.startSettled();
        report({ step: 'restore' });
        const fail = (lines: string[]) =>
          new StepFailed('restore', `The earlier version of ${nameOf(addon)} didn’t start again.`, lines);
        try {
          await putBack(deps, key, ref, previous);
        } catch (error) {
          // `pending` stays, so the next start of the stack puts the key back.
          throw fail(errorLines(error));
        }
        let failure: BringUpFailure | null = null;
        // On a stopped stack the next start brings the earlier version up.
        if (deps.stackReady()) {
          try {
            failure = await bringUp(addon);
          } catch (error) {
            failure = { lines: errorLines(error), started: false };
          }
        }
        deps.updateRecords((records) => {
          const cleared = clearPending(records, addon);
          if (!unhealthy) return cleared;
          const others = cleared.failed.filter((entry) => entry.id !== addon || entry.ref !== ref);
          return { ...cleared, failed: [...others, { id: addon, ref, version, at: deps.now().toISOString() }] };
        });
        if (failure) throw fail(failure.lines);
      }),
  };
}

/**
 * Runs `work`, an add-on's Get, with `.env` naming the offered version when there is one, and
 * records that version once `work` succeeds. When it fails or is cancelled, the key goes back to
 * what it was. An offer that can't be read or written leaves Get on the stack's own version.
 */
export async function installAtOffer<T>(deps: AddonVersionDeps, id: UpdatableAddonId, work: () => Promise<T>): Promise<T> {
  const log = (message: string, error: unknown) => deps.log(message, { id, error: errorText(error).slice(0, 300) });
  let offer: AddonOffer | null = null;
  try {
    offer = await deps.offer(id);
  } catch (error) {
    log('install: offer not read', error);
  }
  if (!offer) return work();
  const { key, ref } = offer;
  return holdPendingAddonUpdate(async () => {
    let previous: string | null = null;
    const undo = async () => {
      try {
        await putBack(deps, key, ref, previous);
        deps.updateRecords((records) => clearPending(records, id));
      } catch (error) {
        // `pending` stays, so the next start of the stack puts the key back.
        log('install: earlier version not put back', error);
      }
    };
    try {
      previous = (await deps.readEnv())[key] || null;
      deps.updateRecords((records) => ({ ...records, pending: { id, key, ref, previous } }));
      await deps.env.set({ [key]: ref });
    } catch (error) {
      log('install: offered version not set', error);
      await undo();
      return work();
    }
    let result: T;
    try {
      result = await work();
    } catch (error) {
      await undo();
      throw error;
    }
    deps.updateRecords((records) => recordInstalled(records, id, key, ref));
    return result;
  });
}
