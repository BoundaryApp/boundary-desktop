import { useEffect, useRef, type RefObject } from 'react';
import { createValueStore } from '../../lib/valueStore';

/**
 * A request to show Twenty's page from elsewhere, such as a row in a Circle's **Shared** section:
 * at one shared row, or with the share sheet open at a Circle. The shell moves to Services, the
 * Services screen opens Twenty's page, and the row or sheet takes its part when it renders, so
 * the request survives the page loading its workspaces after it mounts.
 */
export interface OpenTwentyRequest {
  /** A row's id from `sharedRowId`. */
  row?: string;
  /** Open the share sheet for this workspace at this Circle. */
  share?: { service: string; circle: string };
}

interface TwentyRequestState {
  row: string | null;
  share: { service: string; circle: string } | null;
  /** Counts requests, so the shell and the Services screen act once on each. */
  seq: number;
}

const request = createValueStore<TwentyRequestState>({ row: null, share: null, seq: 0 });
let pageSeq = 0;

export function openTwenty(asked: OpenTwentyRequest = {}): void {
  request.set({ row: asked.row ?? null, share: asked.share ?? null, seq: request.get().seq + 1 });
}

export function useTwentyRequest(): TwentyRequestState {
  return request.use();
}

/** Whether a request is waiting for the Services screen, without taking it (safe during render). */
export function twentyPagePending(): boolean {
  return request.get().seq !== pageSeq;
}

/** True once for each request: the Services screen opens Twenty's page on it. */
export function takeTwentyPage(): boolean {
  const { seq } = request.get();
  if (seq === pageSeq) return false;
  pageSeq = seq;
  return true;
}

function clearTwentyRow(): void {
  const now = request.get();
  if (now.row) request.set({ ...now, row: null });
}

export function clearTwentyShare(): void {
  const now = request.get();
  if (now.share) request.set({ ...now, share: null });
}

/** Drops what nothing took, so a later visit to Twenty's page doesn't act on it. */
export function clearTwentyRequest(): void {
  const now = request.get();
  if (now.row || now.share) request.set({ ...now, row: null, share: null });
}

/**
 * For a row a request can land on: once the row is rendered and asked for, it scrolls into view
 * and takes focus (give it `tabIndex={-1}`), and the request lets go of the row.
 */
export function useRequestedRow<T extends HTMLElement>(id: string): RefObject<T | null> {
  const ref = useRef<T>(null);
  const { row } = useTwentyRequest();
  useEffect(() => {
    if (row !== id || !ref.current) return;
    ref.current.scrollIntoView?.({ block: 'center' });
    ref.current.focus({ preventScroll: true });
    clearTwentyRow();
  }, [row, id]);
  return ref;
}

/** Element ids for the rows a request can land on. */
export const sharedRowId = {
  /** Where this user shares a workspace with a Circle. */
  sharing: (service: string, circle: string): string => `twenty-sharing-${service}-${circle}`,
  /** A workspace another member shares with this user. */
  offered: (offer: { circle: string; provider: string; service: string }): string =>
    `twenty-offered-${offer.circle}-${offer.provider}-${offer.service}`,
};

/** Test hook: forget every request. */
export function resetTwentyRequests(): void {
  pageSeq = 0;
  request.set({ row: null, share: null, seq: 0 });
}
