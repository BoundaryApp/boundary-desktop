/** A Circles bridge that starts with Circles not running, for the shared-services view's tests. */
import { vi } from 'vitest';
import type { CirclesState } from '../../../../../packages/circles/src/shared/types';
import type { OfferedService, SharedServicesView, SharingCircle } from '../../../../../packages/circles/src/shared/sharedServices';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';

export const family: SharingCircle = {
  service: 'twenty.main',
  credential: 'member',
  ownerSignIn: null,
  handout: false,
  circle: 'c1',
  circleName: 'Family',
  offer: null,
  members: [{ identity: 'bo', name: 'Bo', level: null, callsToday: 0, offline: false }],
};

/** Bo's Twenty, offered in `c1`; Bo was offline when main built the view. */
export const bosTwenty: OfferedService = {
  circle: 'c1',
  circleName: 'Family',
  provider: 'bo',
  providerName: 'Bo',
  online: false,
  service: 'twenty.main',
  name: 'Twenty',
  credential: 'member',
  levels: ['read'],
  available: true,
  slug: null,
  direct: false,
  trusted: false,
};

export function circlesState(status: CirclesState['status'], circles: { key: string; members: string[]; online?: boolean }[] = []): CirclesState {
  return {
    status,
    displayName: 'Ada',
    snapshot: {
      identity: 'ada',
      circles: circles.map(({ key, members, online = true }) => ({
        key,
        name: key,
        members: members.map((identity) => ({ identity, name: identity, role: 'member', isMe: identity === 'ada', online })),
      })),
    } as CirclesState['snapshot'],
    providers: {},
    sharing: { models: [], circles: [], paused: false, away: false },
  };
}

/**
 * Circles whose view is empty until Circles is running with a Circle, then lists `family` and
 * `offered`; `emit` sends `circles:state`.
 */
export function stubStartingCircles(offered: OfferedService[] = []) {
  let running = false;
  const listeners = new Set<(state: CirclesState) => void>();
  const circles = {
    services: vi.fn(async (): Promise<{ success: true; view: SharedServicesView }> => ({
      success: true,
      view: running ? { sharing: [family], offered } : { sharing: [], offered: [] },
    })),
    onState: vi.fn((listener: (state: CirclesState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  };
  stubElectronAPI({ circles });
  return {
    circles,
    emit(state: CirclesState) {
      running = state.status === 'running' && state.snapshot.circles.length > 0;
      for (const listener of listeners) listener(state);
    },
  };
}

type ServicesAnswer = { success: true; view: SharedServicesView } | { success: false; error: string };

/**
 * Circles whose `services` reads wait until the test answers them, one by one in any order;
 * `changed` sends `circles:services-changed`.
 */
export function stubPendingServices() {
  const pending: Array<(answer: ServicesAnswer) => void> = [];
  const changedListeners = new Set<() => void>();
  const circles = {
    services: vi.fn(() => new Promise<ServicesAnswer>((resolve) => pending.push(resolve))),
    onServicesChanged: vi.fn((listener: () => void) => {
      changedListeners.add(listener);
      return () => changedListeners.delete(listener);
    }),
  };
  stubElectronAPI({ circles });
  return {
    circles,
    /** Answers read `index` (0 is the first) with `view`, or with a failure when `view` is null. */
    answer(index: number, view: SharedServicesView | null) {
      pending[index]!(view ? { success: true, view } : { success: false, error: 'Circles is busy.' });
    },
    changed() {
      for (const listener of changedListeners) listener();
    },
  };
}
