import { useEffect } from 'react';
import type { CirclesState, OfferedService, SharedServicesView  } from '@boundary/circles/shared';
import { createIpcStore, useIpcStore } from '../../lib/ipcStore';

// Shared services for Twenty's page (ADR 0048): where this user shares their Twenty, and the
// workspaces others share with them. Read again whenever an offer or a use changes, and when
// Circles starts or its Circles or members change: main answers an empty view until Circles is
// running, and sends no services event when it starts or someone joins. A provider coming online
// or going offline only updates `online` in place, without a read. Twenty's page and a Circle's
// details read again when they open, so a missed event shows at the latest on the next visit.

const EMPTY: SharedServicesView = { sharing: [], offered: [] };

const view = createIpcStore<SharedServicesView>({
  initial: EMPTY,
  start: (store) => {
    window.electronAPI.circles.onServicesChanged(() => void reloadSharedServices());
    let seen = '';
    window.electronAPI.circles.onState((state) => {
      const key = circlesKey(state);
      if (key !== seen) {
        seen = key;
        void reloadSharedServices();
        return;
      }
      const next = state.status === 'running' ? withOnline(store.get(), state) : store.get();
      if (next !== store.get()) store.set(next);
    });
    void reloadSharedServices();
  },
});

/** What the view depends on in Circles' state: status, the Circles and who is in them (with names), not who is online. */
function circlesKey(state: CirclesState): string {
  if (state.status !== 'running') return state.status;
  return JSON.stringify(state.snapshot.circles.map((circle) => [circle.key, circle.name, circle.members.map((member) => [member.identity, member.name])]));
}

/** The view with each provider's `online` taken from Circles' state; the same object when none changed. */
function withOnline(prev: SharedServicesView, state: CirclesState): SharedServicesView {
  const online = (offer: OfferedService): boolean =>
    state.snapshot.circles
      .find((circle) => circle.key === offer.circle)
      ?.members.find((member) => member.identity === offer.provider)?.online ?? offer.online;
  if (prev.offered.every((offer) => online(offer) === offer.online)) return prev;
  return { ...prev, offered: prev.offered.map((offer) => ({ ...offer, online: online(offer) })) };
}

/** How long a failed read waits before its one retry. */
export const SERVICES_RETRY_MS = 2000;

// Each read takes seconds in main (it lists the workspaces and reads each Circle's records), so
// reads overlap and can answer out of order. Each gets a number; an answer older than the one
// shown is dropped.
let issued = 0;
let applied = 0;
let retry: ReturnType<typeof setTimeout> | null = null;

/**
 * Reads the view again. When the read fails, keeps what is shown and tries once more after
 * `SERVICES_RETRY_MS`, unless a later read has started by then.
 */
export function reloadSharedServices(): Promise<void> {
  return read(false);
}

async function read(isRetry: boolean): Promise<void> {
  const seq = ++issued;
  if (retry) {
    clearTimeout(retry);
    retry = null;
  }
  let next: SharedServicesView | null = null;
  try {
    const result = await window.electronAPI.circles.services();
    if (result.success) next = result.view;
  } catch {
    // Circles not running or busy; counted as a failed read below.
  }
  if (next) {
    if (seq > applied) {
      applied = seq;
      view.set(next);
    }
    return;
  }
  if (isRetry || seq !== issued) return;
  retry = setTimeout(() => {
    retry = null;
    void read(true);
  }, SERVICES_RETRY_MS);
}

export function useSharedServices(): SharedServicesView {
  return useIpcStore(view);
}

/**
 * Reads the view again when the component mounts and when `key` changes, for screens that show
 * sharing: opening one never shows a view that missed an event.
 */
export function useRereadSharedServices(key?: string): void {
  useEffect(() => {
    // The store's first start reads already; read again only when it didn't.
    const before = issued;
    view.start();
    if (issued === before) void reloadSharedServices();
  }, [key]);
}
