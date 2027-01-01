import {
  type ActualConnectInput,
  type AddonId,
  type AddonInstallSnapshot,
  type AddonListing,
  type AddonStepId,
  type TwentyAccess,
  installStepIds,
  removalStepIds,
  UPDATE_STEP_IDS,
} from '../../../shared/types/addons';
import { isUpdatableAddonId } from '../../../shared/types/addonUpdates';
import { createIpcStore, followMain, useIpcStore, type IpcStore } from '../../lib/ipcStore';
import { errorText } from '../../../shared/utils/errorText';
import { inProgress, isRunning, updateFailure } from './addonCopy';
import { lineFromIpc, useWhenStackReady } from './addonPageActions';
import type { IpcResult } from '../../../shared/ipc/result';

// The add-on catalog and the installer's snapshot, shared by the Services list, the detail
// page and the install view. `addons:install` resolves only when the run ends, and a failed
// step resolves it too, so the screens follow the snapshot alone.

const listings = createIpcStore<AddonListing[] | null>({
  initial: null,
  start: () => {
    // What the channel file lists changes what's on offer.
    window.electronAPI.addons.onOffersChanged?.(() => void reloadAddons());
    void reloadAddons();
  },
});

/** Reads the catalog again: after an install, turn off or removal changes what's installed. */
export async function reloadAddons(): Promise<void> {
  try {
    listings.set(await window.electronAPI.addons.list());
  } catch (error) {
    // Keep the last list; with none, the section stays hidden. Main logs its own failures;
    // this covers a call that never reached it.
    console.warn('[addons] list failed', errorText(error));
  }
}

const install = createIpcStore<AddonInstallSnapshot | null>({
  initial: null,
  start: (store) => {
    forgetStuckUpdateOnRestart(store);
    followMain(store, {
      // Progress events don't replay, and none fires while the restart step waits.
      read: () => window.electronAPI.addons.snapshot(),
      // A null reply must not blank an install this window already started.
      accept: (first) => Boolean(first) || !store.get(),
      onChange: (apply) =>
        window.electronAPI.addons.onProgress((next) => {
          const before = store.get();
          apply(next);
          // A failed run ends with `done` false.
          if (
            next.done !== before?.done ||
            Boolean(next.error) !== Boolean(before?.error) ||
            restartStatus(next) !== restartStatus(before)
          ) {
            void reloadAddons();
          }
        }),
    });
  },
});

/** A restart of the stack brings the earlier version up, so an update that couldn't is over then. */
function forgetStuckUpdateOnRestart(store: IpcStore<AddonInstallSnapshot | null>): void {
  let down = false;
  window.electronAPI.assistantStack?.onReady?.((ready) => {
    if (ready && down && updateFailure(store.get()) === 'stuck') {
      store.set(null);
      void reloadAddons();
    }
    down = !ready;
  });
}

const restartStatus = (s: AddonInstallSnapshot | null) =>
  s?.steps.find((step) => step.id === 'restart')?.status;

export function useAddonListings(): AddonListing[] | null {
  return useIpcStore(listings);
}

export function useAddonListing(id: AddonId): AddonListing | null {
  return useAddonListings()?.find((l) => l.entry.id === id) ?? null;
}

/** The installer's snapshot for `id`, or null when nothing has run for it. */
export function useAddonInstall(id: AddonId): AddonInstallSnapshot | null {
  const current = useIpcStore(install);
  return current?.id === id ? current : null;
}

export function useAnyAddonInstall(): AddonInstallSnapshot | null {
  return useIpcStore(install);
}

/**
 * Starts an install. The installer's first snapshot has every step pending; showing the same
 * steps now keeps the view from flashing empty. A refused call (another run holds the
 * installer) shows as a failed check.
 */
export function startAddonInstall(id: AddonId, access?: TwentyAccess, makeRoom = false): void {
  // The installer writes the access choice into `crm-main` before its restart step (0023 R1).
  // `makeRoom` lets it restart the engine at a size that fits first (ADR 0055 §3).
  const options = { ...(access ? { access } : {}), ...(makeRoom ? { makeRoom } : {}) };
  runInstall(id, installStepIds(id), () =>
    Object.keys(options).length
      ? window.electronAPI.addons.install(id, options)
      : window.electronAPI.addons.install(id)
  );
}

/**
 * Connects Actual's first budget on another server while the add-on is off. Turning Actual on
 * the first time builds its MCP images, so this runs as an install and the page shows its steps.
 */
export function startActualRemoteInstall(input: ActualConnectInput): void {
  runInstall('actual', installStepIds('actual', { remote: true }), () =>
    window.electronAPI.addons.install('actual', { remote: input })
  );
}

/**
 * Turns email on with its first account (spec decision 36). The stack's `enable` refuses
 * without an account that has mailboxes, so the sheet saves the account first and this runs
 * the steps the email installer reports.
 */
export function startEmailInstall(account: string): void {
  emailAccount = account;
  runInstall('email', installStepIds('email'), () => window.electronAPI.addons.install('email', { email: { account } }));
}

/** The account email was last turned on with, for Try again. */
let emailAccount: string | null = null;

/** Try again on a failed install: asks for what the first try did. Main keeps Twenty's access itself. */
export function retryAddonInstall(id: AddonId): void {
  if (id === 'email' && emailAccount) startEmailInstall(emailAccount);
  else startAddonInstall(id);
}

function runInstall(
  id: AddonId,
  steps: AddonStepId[],
  call: () => Promise<IpcResult>
): void {
  install.set({ id, kind: 'install', steps: steps.map((step) => ({ id: step, status: 'pending' })), done: false });
  const refused = (message: string) => failFirstStep(id, 'install', message);
  call().then(
    (result) => {
      if (!result.success) refused(result.error ?? 'The install didn’t start.');
      void reloadAddons();
    },
    (error: unknown) => refused(errorText(error))
  );
}

/**
 * Shows a refused install, removal or update as its first step failed. Does nothing once main's own
 * snapshot for another add-on or run has replaced ours, or one already carries an error.
 */
function failFirstStep(id: AddonId, kind: AddonInstallSnapshot['kind'], message: string): void {
  const current = install.get();
  const first = current?.steps[0];
  if (current?.id !== id || current.kind !== kind || current.error || !first) return;
  install.set({
    ...current,
    steps: current.steps.map((s) => (s === first ? { ...s, status: 'error' } : s)),
    error: { step: first.id, message, logTail: [] },
  });
}

/**
 * Starts a removal, or resumes a failed one. As with an install, the first snapshot is ours so
 * the view isn't empty, and a refused call (local stack, another run holds the installer)
 * shows as a failed first step. A run that fails a step still resolves; the snapshot says so.
 */
export function startAddonRemoval(id: AddonId, installed: boolean, deleteImages: boolean): void {
  const ids = removalStepIds(id, { installed, deleteImages });
  install.set({ id, kind: 'remove', steps: ids.map((step) => ({ id: step, status: 'pending' })), done: false });
  const refused = (message: string) => failFirstStep(id, 'remove', message);
  window.electronAPI.addons.remove(id, { deleteImages }).then(
    (result) => {
      if (!result.success) refused(result.error ?? 'The removal didn’t start.');
      void reloadAddons();
    },
    (error: unknown) => refused(errorText(error))
  );
}

/**
 * Starts the update on offer, or with `retry` the one that was undone. As with an install, the
 * first snapshot is ours and a refused call shows as a failed first step. Does nothing while a
 * run is under way, so a double click starts one update.
 */
export function startAddonUpdate({ entry, version: from }: AddonListing, version: string, retry = false): void {
  const { id } = entry;
  if (!isUpdatableAddonId(id) || isRunning(install.get())) return;
  install.set({
    id,
    kind: 'update',
    update: { version, from },
    steps: UPDATE_STEP_IDS.map((step) => ({ id: step, status: 'pending' })),
    done: false,
  });
  const refused = (message: string) => failFirstStep(id, 'update', message);
  (retry ? window.electronAPI.addons.update(id, { retry: version }) : window.electronAPI.addons.update(id)).then(
    (result) => {
      if (!result.success) refused(result.error ?? 'The update didn’t start.');
      void reloadAddons();
    },
    (error: unknown) => refused(errorText(error))
  );
}

/**
 * Asks main to cancel the running install, removal or update. Resolves with an error message when main
 * refuses, as when the run has just passed the last step that can be cancelled.
 */
export function cancelAddonRun(id: AddonId): Promise<string | null> {
  return lineFromIpc(() => window.electronAPI.addons.cancel(id), 'Couldn’t cancel.');
}

/** Main drops its snapshot after undo and turn off without sending one. */
export function forgetAddonInstall(id: AddonId): void {
  if (install.get()?.id === id) install.set(null);
}

/** Forgets a finished run, but not a failed update, whose reason and log the page still shows. */
export function forgetEndedAddonRun(id: AddonId): void {
  if (!updateFailure(install.get())) forgetAddonInstall(id);
}

// An installed add-on whose server isn't running while the stack is ready (`stopped`): the
// alert on every screen and the detail page offer Start, or Mark as not installed (Turn off).
// Both read one action state, so a start begun in one shows in the other.

export interface StoppedAction {
  doing: 'starting' | 'marking' | null;
  error: string | null;
}

const IDLE: StoppedAction = { doing: null, error: null };

const stoppedActions = createIpcStore<Partial<Record<AddonId, StoppedAction>>>({ initial: {} });
/** Add-ons whose alert was put off until the next launch. The detail page still offers both. */
const later = createIpcStore<AddonId[]>({ initial: [] });

/** Installed add-ons whose server isn't running, without one an install is working on. */
export function useStoppedAddons(): AddonListing[] {
  const all = useAddonListings();
  const current = useIpcStore(install);
  return (all ?? []).filter(
    (l) => l.installed && l.stopped && !(current?.id === l.entry.id && inProgress(current))
  );
}

/** Stopped add-ons whose alert hasn't been put off. */
export function useStoppedAddonAlerts(): AddonListing[] {
  const hidden = useIpcStore(later);
  const actions = useIpcStore(stoppedActions);
  // One that's starting stays, so its progress and any error stay in view.
  return useStoppedAddons().filter((l) => !hidden.includes(l.entry.id) || actions[l.entry.id]?.doing);
}

export function useStoppedAction(id: AddonId): StoppedAction {
  return useIpcStore(stoppedActions)[id] ?? IDLE;
}

function setAction(id: AddonId, next: StoppedAction): void {
  stoppedActions.update((all) => ({ ...all, [id]: next }));
}

async function runStoppedAction(
  id: AddonId,
  doing: 'starting' | 'marking',
  call: () => Promise<IpcResult>,
  fallback: string
): Promise<void> {
  if (stoppedActions.get()[id]?.doing) return;
  setAction(id, { doing, error: null });
  const error = await lineFromIpc(call, fallback);
  // The add-on runs or is off now, so a failed update has nothing left to say.
  if (!error) forgetAddonInstall(id);
  setAction(id, { doing: null, error });
  await reloadAddons();
}

/** Starts a stopped add-on's containers; the assistant restarts once its server answers. */
export function startStoppedAddon(id: AddonId, name: string): Promise<void> {
  return runStoppedAction(id, 'starting', () => window.electronAPI.addons.start(id), `${name} didn’t start.`);
}

/** Records a stopped add-on as not installed, as Turn off does. Its data stays. */
export function markAddonNotInstalled(id: AddonId, name: string): Promise<void> {
  return runStoppedAction(
    id,
    'marking',
    () => window.electronAPI.addons.turnOff(id),
    `Couldn’t mark ${name} as not installed.`
  );
}

/** Hides the alert until the next launch. */
export function putOffStoppedAlert(id: AddonId): void {
  later.update((ids) => (ids.includes(id) ? ids : [...ids, id]));
}

/**
 * Reads the catalog again each time the stack becomes ready. `stopped` is only reported once
 * it is, so a list read during start-up would otherwise never show it.
 */
export function useReloadAddonsWhenReady(phase: string): void {
  useWhenStackReady(phase, true, reloadAddons);
}
