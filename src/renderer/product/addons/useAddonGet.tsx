import React, { useState } from 'react';
import { Button } from '@boundaryapp/ui/button';
import { Callout } from '@boundaryapp/ui/alert';
import type { AddonId, TwentyAccess } from '../../../shared/types/addons';
import { useRestartWhenIdle } from '../assistantRestart';
import { canMakeRoom } from './addonCapabilities';
import { engineDown } from './addonCopy';
import { startAddonInstall, useAddonListing } from './useAddons';

export interface AddonGet {
  id: AddonId;
  /** Get restarts the container engine larger first (ADR 0055 §3). */
  makesRoom: boolean;
  /** Get can run: it fits, or room can be made, and it isn't waiting already. */
  canGet: boolean;
  /** A Get that makes room is waiting for agent work to finish. */
  waiting: boolean;
  /** The button's label: `plain`, or `Make room and …` when the engine restarts first. */
  label(plain: string): string;
  get(access?: TwentyAccess): void;
  stopWaiting(): void;
}

/**
 * An add-on page's Get, with Make room when memory is short and the engine can grow. Making room
 * restarts the assistant, so it waits for agent work, as the restart bar does. `onStarted` runs as
 * the install starts.
 */
export function useAddonGet(id: AddonId, onStarted: (madeRoom: boolean) => void): AddonGet {
  const listing = useAddonListing(id);
  const [queued, setQueued] = useState<{ access?: TwentyAccess } | null>(null);
  const makesRoom = listing !== null && canMakeRoom(listing);

  const start = (access: TwentyAccess | undefined, makeRoom: boolean) => {
    startAddonInstall(id, access, makeRoom);
    onStarted(makeRoom);
  };
  useRestartWhenIdle(queued !== null, true, () => {
    const access = queued?.access;
    setQueued(null);
    start(access, true);
  });

  return {
    id,
    makesRoom,
    canGet: listing !== null && !engineDown(listing) && (listing.fit.verdict !== 'over' || makesRoom) && queued === null,
    waiting: queued !== null,
    label: (plain) => (makesRoom ? `Make room and ${plain === 'Get' ? 'install' : plain.toLowerCase()}` : plain),
    get: (access) => {
      if (!makesRoom) return start(access, false);
      void window.electronAPI.addons
        .runningWork()
        .then((work) => (work.length ? setQueued({ access }) : start(access, true)))
        .catch(() => start(access, true));
    },
    stopWaiting: () => setQueued(null),
  };
}

/** Shown while a Get that makes room waits for agent work. */
export const WaitingForWork: React.FC<{ get: AddonGet }> = ({ get }) => {
  const name = useAddonListing(get.id)?.entry.name;
  if (!get.waiting) return null;
  return (
    <Callout>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>Agent work is running. {name} installs when it finishes, after the container engine restarts.</span>
        <Button type="button" variant="secondary" size="sm" onClick={get.stopWaiting}>
          Don’t wait
        </Button>
      </div>
    </Callout>
  );
};
