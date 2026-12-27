import React from 'react';
import type { Zone } from '../../../shared/boundaryZones';
import './zones.css';
import { THIS_HOST } from '../thisHost';

const LABEL: Record<Zone, string> = { inside: 'Inside', edge: 'At the edge', outside: 'Outside' };

/**
 * The boundary zones mark (spec decision 1): a closed ring inside, with a center dot when the data
 * stays on this Mac; a dashed ring at the edge; an open ring with an arrow leaving it outside. The
 * shape carries the zone, so it reads in grayscale and at 12 px. Color follows the shape and is
 * never an error color (decision 2).
 */
export const ZoneRing: React.FC<{
  zone: Zone;
  onThisMac?: boolean;
  size?: 12 | 14 | 16 | 24 | 40;
  /** Text beside the ring already names the zone, so screen readers skip the ring. */
  decorative?: boolean;
}> = ({ zone, onThisMac = false, size = 16, decorative = false }) => {
  const dot = zone === 'inside' && onThisMac;
  const label = `${LABEL[zone]}${dot ? `, on ${THIS_HOST}` : ''}`;
  return (
    <svg
      className={`wb-zone-ring is-${zone}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      data-dot={dot ? 'true' : undefined}
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label })}
    >
      {zone === 'outside' ? (
        <>
          <path d="M16.25 4.64 A8.5 8.5 0 1 0 20.21 14.2" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" />
          <path
            d="M13 11 L21 3 M16.5 3 H21 V7.5"
            fill="none"
            stroke="currentColor"
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <circle
          cx={12}
          cy={12}
          r={8.5}
          fill="none"
          stroke="currentColor"
          strokeWidth={2.4}
          {...(zone === 'edge' ? { strokeDasharray: '3.6 2.6' } : {})}
        />
      )}
      {dot ? <circle cx={12} cy={12} r={2.8} fill="currentColor" /> : null}
    </svg>
  );
};
