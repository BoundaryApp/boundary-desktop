import { useEffect, useRef, type RefObject } from 'react';
import { createValueStore } from '../../lib/valueStore';
import type { AddonId } from '../../../shared/types/addons';

/**
 * A request to show a shareable add-on's page from elsewhere, such as a row in a Circle's
 * **Shared** section: at one shared row, or with the share sheet open at a Circle. The shell moves
 * to Services, the Services screen opens the add-on's page, and the row or sheet takes its part
 * when it renders, so the request survives the page loading its instances after it mounts.
 */
export interface OpenAddonPageRequest {
  /** A row's id from `sharedRowId`. */
  row?: string;
  /** Open the share sheet for this instance at this Circle. */
  share?: { service: string; circle: string };
}

interface AddonPageRequestState {
  /** The add-on whose page to open, the kind in its service ids (`twenty`, `actual`, `vikunja`). */
  addon: AddonId;
  row: string | null;
  share: { service: string; circle: string } | null;
  /** Counts requests, so the shell and the Services screen act once on each. */
  seq: number;
}

const request = createValueStore<AddonPageRequestState>({ addon: 'twenty', row: null, share: null, seq: 0 });
let pageSeq = 0;

export function openAddonPage(addon: AddonId, asked: OpenAddonPageRequest = {}): void {
  request.set({ addon, row: asked.row ?? null, share: asked.share ?? null, seq: request.get().seq + 1 });
}

export function openTwenty(asked: OpenAddonPageRequest = {}): void {
  openAddonPage('twenty', asked);
}

export function useAddonPageRequest(): AddonPageRequestState {
  return request.use();
}

/** The add-on whose page a request is waiting to show, without taking it (safe during render). */
export function addonPagePending(): AddonId | null {
  const now = request.get();
  return now.seq === pageSeq ? null : now.addon;
}

/** The add-on to open, once for each request: the Services screen opens its page. */
export function takeAddonPage(): AddonId | null {
  const pending = addonPagePending();
  pageSeq = request.get().seq;
  return pending;
}

function clearRowRequest(): void {
  const now = request.get();
  if (now.row) request.set({ ...now, row: null });
}

export function clearShareRequest(): void {
  const now = request.get();
  if (now.share) request.set({ ...now, share: null });
}

/** Drops what nothing took, so a later visit to Twenty's page doesn't act on it. */
export function clearAddonPageRequest(): void {
  const now = request.get();
  if (now.row || now.share) request.set({ ...now, row: null, share: null });
}

/**
 * For a row a request can land on: once the row is rendered and asked for, it scrolls into view
 * and takes focus (give it `tabIndex={-1}`), and the request lets go of the row.
 */
export function useRequestedRow<T extends HTMLElement>(id: string): RefObject<T | null> {
  const ref = useRef<T>(null);
  const { row } = useAddonPageRequest();
  useEffect(() => {
    if (row !== id || !ref.current) return;
    ref.current.scrollIntoView?.({ block: 'center' });
    ref.current.focus({ preventScroll: true });
    clearRowRequest();
  }, [row, id]);
  return ref;
}

/** Element ids for the rows a request can land on; the service id names the add-on. */
export const sharedRowId = {
  /** Where this user shares an instance with a Circle. */
  sharing: (service: string, circle: string): string => `shared-sharing-${service}-${circle}`,
  /** An instance another member shares with this user. */
  offered: (offer: { circle: string; provider: string; service: string }): string =>
    `shared-offered-${offer.circle}-${offer.provider}-${offer.service}`,
};

/** Test hook: forget every request. */
export function resetAddonPageRequests(): void {
  pageSeq = 0;
  request.set({ addon: 'twenty', row: null, share: null, seq: 0 });
}
