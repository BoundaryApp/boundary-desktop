import React, { useState } from 'react';
import {
  crossingGroups,
  crossingSummaryText,
  crossingsZone,
  type CrossingGroup,
  type ToolCrossing,
} from '../../../shared/boundaryCrossings';
import type { Zone } from '../../../shared/boundaryZones';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { zoneName } from './composerZones';
import { useMessageCustom } from './messageCustom';
import { ZoneRing } from './ZoneRing';
import { AboutZonesLink, ZonesHelpSheet } from './ZonesHelpSheet';

/**
 * A crossing line (boundary zones study decisions 7 and 8): the ring and what left, between two
 * dashed rules in the transcript's quiet style. The text names the zone, so the ring is decorative.
 */
export const CrossingRow: React.FC<{ zone: Exclude<Zone, 'inside'>; text: string }> = ({ zone, text }) => (
  <div className="wb-crossing" role="note">
    <span>
      <ZoneRing zone={zone} size={14} decorative />
      <span className="wb-crossing-text">{text}</span>
    </span>
  </div>
);

function callCount(count: number): string {
  return count === 1 ? '1 call' : `${count} calls`;
}

/** One group in the details: ring, name, count and destination, opening to its tools or hosts. */
const GroupRow: React.FC<{ group: CrossingGroup }> = ({ group }) => {
  const destination = group.unknown
    ? 'Destination unknown'
    : group.hosts.length > 0
      ? group.hosts.join(', ')
      : zoneName(group.zone);
  const detail = group.unknown
    ? group.tools.map((tool) => `${tool.name} ${tool.count}`).join(' · ')
    : group.hosts.length > 1
      ? group.hosts.join(', ')
      : null;
  const count = group.unknown ? callCount(group.count) : String(group.count);
  const summary = (
    <>
      <ZoneRing zone={group.zone} size={12} />
      <span className="wb-zone-tool-name">{group.label}</span>
      <span className="wb-crossing-count">{count}</span>
      <span className="wb-zone-tool-dest">{destination}</span>
    </>
  );
  return (
    <li>
      {detail ? (
        <details className="wb-zone-tool wb-crossing-group">
          <summary>{summary}</summary>
          <div className="wb-zone-route-why">{detail}</div>
        </details>
      ) : (
        <div className="wb-zone-tool wb-crossing-group">
          <div className="wb-crossing-group-row">{summary}</div>
        </div>
      )}
    </li>
  );
};

/**
 * A turn's crossing line, kept to one line: the two largest groups and a count of the rest. Its
 * **Details** button opens every group, the way the composer zone line does.
 */
const TurnCrossingRow: React.FC<{ crossings: readonly ToolCrossing[] }> = ({ crossings }) => {
  const [open, setOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const zone = crossingsZone(crossings);
  const text = crossingSummaryText(crossings);
  if (!zone || !text) return null;
  const groups = crossingGroups(crossings);
  return (
    <div className="wb-crossing" role="note">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger>
          <button
            type="button"
            className="wb-crossing-button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={`${text}. Details`}
            title={text}
          >
            <ZoneRing zone={zone} size={14} decorative />
            <span className="wb-crossing-text">{text}</span>
            <span className="wb-crossing-more">{open ? 'Hide' : 'Details'}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="wb-inf-menu wb-zone-pop"
          role="dialog"
          aria-label="What left in this turn"
          side="top"
          align="center"
        >
          <div className="wb-inf-kicker">What left in this turn</div>
          <ul className="wb-zone-tool-list">
            {groups.map((group) => (
              <GroupRow key={group.key} group={group} />
            ))}
          </ul>
          <p className="wb-zone-note">{APP_NAME} records tool names, hosts and counts, never what was sent.</p>
          <div className="wb-zone-pop-foot">
            <AboutZonesLink
              onClick={() => {
                setOpen(false);
                setHelpOpen(true);
              }}
            />
          </div>
        </PopoverContent>
      </Popover>
      {helpOpen ? <ZonesHelpSheet open onClose={() => setHelpOpen(false)} /> : null}
    </div>
  );
};

/** Under the last reply of a turn whose tools sent something past the inside. Nothing otherwise. */
export const TurnCrossingLine: React.FC = () => {
  const { crossings } = useMessageCustom();
  if (!crossings) return null;
  return <TurnCrossingRow crossings={crossings} />;
};
