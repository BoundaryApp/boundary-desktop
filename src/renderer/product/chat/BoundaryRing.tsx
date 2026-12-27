import React, { useState } from 'react';
import type { Zone } from '../../../shared/boundaryZones';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { ZoneRing } from './ZoneRing';
import { ZonesHelpSheet } from './ZonesHelpSheet';
import { useChatCrossings, WhatLeftList, type ChatCrossings } from './WhatLeftList';
import './boundaryRing.css';

const QUIET_LABEL = 'Nothing left';

/** How many things left and the furthest zone they went to, or null when nothing has (or isn't known). */
function ringState(crossings: ChatCrossings): { count: number; zone: Zone } | null {
  if (!crossings || crossings === 'failed') return null;
  let count = 0;
  let zone: Zone = 'edge';
  for (const entry of crossings.entries) {
    count += entry.count;
    if (entry.zone === 'outside') zone = 'outside';
  }
  return count > 0 ? { count, zone } : null;
}

/**
 * The boundary ring after the title (quiet start decision 13, ADR 0084 §7): **Nothing left** until
 * something crosses, then **N left** with an amber fill, in the same place. It opens What left this
 * chat (boundary zones decision 10) as a popover; clicking it again or Escape closes it.
 */
export const BoundaryRing: React.FC<{ sessionId: string; startedAt?: string | null }> = ({
  sessionId,
  startedAt = null,
}) => {
  const crossings = useChatCrossings(sessionId);
  const [open, setOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const left = ringState(crossings);
  const label = crossings === 'failed' ? 'What left' : left ? `${left.count} left` : QUIET_LABEL;

  return (
    <span className="wb-ring-wrap">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger>
          <button
            type="button"
            className={`wb-ring${left ? ' is-out' : ''}${open ? ' is-open' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            title="What left this chat"
          >
            <ZoneRing zone={left?.zone ?? 'inside'} size={14} decorative />
            {/* The widest label sits underneath, unseen, so the ring keeps its width as it changes. */}
            <span className="wb-ring-label">
              <span>{label}</span>
              <span aria-hidden="true">{QUIET_LABEL}</span>
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="wb-ring-menu"
          role="dialog"
          aria-label="What left this chat"
          side="bottom"
          align="start"
        >
          <WhatLeftList
            crossings={crossings}
            startedAt={startedAt}
            onAboutZones={() => {
              setOpen(false);
              setHelpOpen(true);
            }}
          />
        </PopoverContent>
      </Popover>
      <ZonesHelpSheet open={helpOpen} onClose={() => setHelpOpen(false)} />
    </span>
  );
};
