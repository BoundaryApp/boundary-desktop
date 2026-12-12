import React from 'react';
import { crossingLineText, crossingsZone } from '../../../shared/boundaryCrossings';
import type { Zone } from '../../../shared/boundaryZones';
import { useMessageCustom } from './messageCustom';
import { ZoneRing } from './ZoneRing';

/**
 * A crossing line (boundary zones study decisions 7 and 8): the ring and what left, between two
 * dashed rules in the transcript's quiet style. The text names the zone, so the ring is decorative.
 */
export const CrossingRow: React.FC<{ zone: Exclude<Zone, 'inside'>; text: string }> = ({ zone, text }) => (
  <div className="wb-crossing" role="note">
    <span>
      <ZoneRing zone={zone} size={14} decorative />
      {text}
    </span>
  </div>
);

/** Under the last reply of a turn whose tools sent something past the inside. Nothing otherwise. */
export const TurnCrossingLine: React.FC = () => {
  const { crossings } = useMessageCustom();
  if (!crossings) return null;
  const zone = crossingsZone(crossings);
  const text = crossingLineText(crossings);
  if (!zone || !text) return null;
  return <CrossingRow zone={zone} text={text} />;
};
