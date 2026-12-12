import { createValueStore } from '../../lib/valueStore';
import { dispatchAppCommand } from '../useAppShortcuts';
import type { StorePage } from './AddonStore';

/**
 * A request to show a page of the add-on store, or Services home, from outside the Services
 * screen (a test run). The shell moves to Services and the screen applies the page when it
 * renders, so the request survives the screen mounting after it is made.
 */
interface StoreRequestState {
  /** `null` is the Services home. */
  page: StorePage | null;
  /** Counts requests, so the Services screen acts once on each. */
  seq: number;
}

const request = createValueStore<StoreRequestState>({ page: null, seq: 0 });
let takenSeq = 0;

export function openStorePage(page: StorePage | null): void {
  request.set({ page, seq: request.get().seq + 1 });
  dispatchAppCommand('go-services');
}

export function useStoreRequest(): StoreRequestState {
  return request.use();
}

/** The page a request is waiting to show, without taking it (safe during render). */
export function pendingStorePage(): { page: StorePage | null } | null {
  const now = request.get();
  return now.seq === takenSeq ? null : { page: now.page };
}

/** The page of the latest request, once for each request. */
export function takeStorePage(): { page: StorePage | null } | null {
  const pending = pendingStorePage();
  if (pending) takenSeq = request.get().seq;
  return pending;
}

/** Test hook: forget every request. */
export function resetStoreRequests(): void {
  takenSeq = 0;
  request.set({ page: null, seq: 0 });
}
