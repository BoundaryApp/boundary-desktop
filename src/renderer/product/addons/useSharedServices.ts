import type { CirclesState, OfferedService, SharedServicesView  } from '@boundary/circles/shared';
import { createIpcStore, useIpcStore } from '../../lib/ipcStore';

// Shared services for Twenty's page (ADR 0048): where this user shares their Twenty, and the
// workspaces others share with them. Read again whenever an offer or a use changes, and when
// Circles starts or its Circles or members change: main answers an empty view until Circles is
// running, and sends no services event when it starts or someone joins. A provider coming online
// or going offline only updates `online` in place, without a read.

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

/** Reads the view again. Keeps the last one when Circles can't answer. */
export async function reloadSharedServices(): Promise<void> {
  try {
    const result = await window.electronAPI.circles.services();
    if (result.success) view.set(result.view);
  } catch {
    // Circles not running or busy; the page keeps what it showed.
  }
}

export function useSharedServices(): SharedServicesView {
  return useIpcStore(view);
}
