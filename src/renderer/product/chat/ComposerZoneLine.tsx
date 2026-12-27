import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PoolServedTurn, ResolvedSessionInference } from '../../../shared/types/inference';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { LevelBadge } from '../inference/LevelBadge';
import { useWordsZones } from './useWordsZones';
import {
  toolRoutes,
  toolZoneCounts,
  zoneLineParts,
  zoneName,
  type ToolRoute,
  type WordsRoute,
  type WordsZones,
} from './composerZones';
import { ZoneRing } from './ZoneRing';
import { AboutZonesLink, ZonesHelpSheet } from './ZonesHelpSheet';

/**
 * The tool names Hermes offers this chat, or null until they're read or when the read fails.
 * Asked again when the chat changes and whenever `refresh` runs.
 */
function useChatTools(sessionId: string | null): { tools: string[] | null; refresh: () => void } {
  const [tools, setTools] = useState<string[] | null>(null);
  const latest = useRef(0);
  const refresh = useCallback(() => {
    const mine = ++latest.current;
    void Promise.resolve()
      .then(() => window.electronAPI.hermesChat.listTools({ sessionId }))
      .then((result) => {
        if (mine === latest.current) setTools(result.success ? result.tools : null);
      })
      .catch(() => {
        if (mine === latest.current) setTools(null);
      });
  }, [sessionId]);
  useEffect(() => {
    setTools(null);
    refresh();
  }, [refresh]);
  return { tools, refresh };
}

const RouteRow: React.FC<{
  name: string;
  route: Pick<WordsRoute, 'zone' | 'onThisMac' | 'destination' | 'reason'> & { level?: WordsRoute['level'] };
  note?: string;
}> = ({ name, route, note }) => (
  <li>
    <ZoneRing zone={route.zone} onThisMac={route.onThisMac} />
    <div>
      <div className="wb-zone-route-name">
        {name}
        {route.level ? <LevelBadge level={route.level} /> : null}
      </div>
      <div className="wb-zone-route-dest">{route.destination}</div>
      <div className="wb-zone-route-why">
        {route.reason}
        {note ? ` ${note}` : ''}
      </div>
    </div>
  </li>
);

/**
 * One tool group in the popover: ring, name and destination on one line, opening to the reason and
 * the tool names when the group holds more than one.
 */
const ToolRow: React.FC<{ route: ToolRoute }> = ({ route }) => (
  <li>
    <details className="wb-zone-tool">
      <summary>
        <ZoneRing zone={route.zone} onThisMac={route.onThisMac} size={12} />
        <span className="wb-zone-tool-name">{route.name}</span>
        <span className="wb-zone-tool-dest">{route.destination}</span>
      </summary>
      <div className="wb-zone-route-why">{route.reason}</div>
      {route.tools.length > 1 ? <div className="wb-zone-route-why">{`Tools: ${route.tools.join(', ')}`}</div> : null}
    </details>
  </li>
);

/** The tools that stay inside, as one row that opens to their names. */
const InsideToolsRow: React.FC<{ routes: readonly ToolRoute[] }> = ({ routes }) => {
  const names = routes.flatMap((route) => route.tools);
  const reasons = [...new Set(routes.map((route) => route.reason))].join(' ');
  return (
    <li>
      <details className="wb-zone-tool">
        <summary>
          <ZoneRing zone="inside" size={12} />
          <span className="wb-zone-tool-name">{names.length === 1 ? '1 tool' : `${names.length} tools`}</span>
          <span className="wb-zone-tool-dest">Your stack</span>
        </summary>
        <div className="wb-zone-route-why">{reasons}</div>
        <div className="wb-zone-route-why">{names.join(', ')}</div>
      </details>
    </li>
  );
};

const UNREAD_TOOLS = {
  zone: 'outside' as const,
  onThisMac: false,
  destination: 'Unknown',
  reason: `${APP_NAME} couldn’t read this chat’s tools from your stack, so they count as outside.`,
};

function toolCount(count: number): string {
  return count === 1 ? '1 tool' : `${count} tools`;
}
export interface ComposerZoneLineViewProps {
  words: WordsZones;
  /** Null when the chat's tools couldn't be read. */
  tools: readonly ToolRoute[] | null;
  /** The composer's Tools switch. */
  toolsEnabled: boolean;
  onOpen?: () => void;
}

/**
 * The composer zone line (boundary zones spec decision 4): where the next message goes, route by
 * route, collapsing to **Inside the boundary**. Selecting it opens each route's destination and
 * reason, and names a fallback to a lower zone (decision 6).
 */
export const ComposerZoneLineView: React.FC<ComposerZoneLineViewProps> = ({ words, tools, toolsEnabled, onOpen }) => {
  const [open, setOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const parts = zoneLineParts(words.next, tools);
  const summary = parts.map((part) => (part.value ? `${part.name}: ${part.value}` : part.name)).join(' · ');
  const { next, fallback } = words;
  const outward = tools?.filter((route) => route.zone !== 'inside') ?? [];
  const inside = tools?.filter((route) => route.zone === 'inside') ?? [];
  const counts = toolZoneCounts(tools ?? []);
  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) onOpen?.();
        }}
      >
        <PopoverTrigger>
          <button
            type="button"
            className="wb-zone-line"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={`Where the next message goes: ${summary}`}
          >
            {parts.map((part) => (
              <span key={part.key} className="wb-zone-part">
                <ZoneRing zone={part.zone} onThisMac={part.onThisMac} decorative />
                {part.value ? (
                  <>
                    <b>{part.name}:</b> {part.value}
                  </>
                ) : (
                  <b>{part.name}</b>
                )}
              </span>
            ))}
            <span className="wb-zone-more">{open ? 'Hide' : 'Details'}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="wb-inf-menu wb-zone-pop"
          role="dialog"
          aria-label="Where the next message goes"
          side="top"
          align="start"
        >
          <div className="wb-inf-kicker">Where the next message goes</div>
          <ul className="wb-zone-routes">
            <RouteRow name="Your words and the reply" route={{ ...next, destination: next.label }} />
            {tools === null ? <RouteRow name="Tools" route={UNREAD_TOOLS} /> : null}
          </ul>
          {outward.length ? (
            <section className="wb-zone-tools" aria-label="Tools that send data out">
              <div className="wb-zone-tools-head">{`Tools that send data out · ${toolCount(counts.outside + counts.edge)}`}</div>
              <ul className="wb-zone-tool-list">
                {outward.map((route) => (
                  <ToolRow key={route.key} route={route} />
                ))}
              </ul>
            </section>
          ) : null}
          {inside.length ? (
            <section className="wb-zone-tools" aria-label="Tools that stay inside">
              <div className="wb-zone-tools-head">{`Tools that stay inside · ${toolCount(counts.inside)}`}</div>
              <ul className="wb-zone-tool-list">
                <InsideToolsRow routes={inside} />
              </ul>
            </section>
          ) : null}
          {fallback ? (
            <p className="wb-zone-note">
              {`If ${next.label} can’t answer, this chat falls back to ${fallback.label}: ${zoneName(fallback.zone).toLowerCase()}.`}
            </p>
          ) : null}
          {!toolsEnabled && tools?.length ? (
            <p className="wb-zone-note">
              The Tools switch is off, so the agent is asked not to use them. Your stack still offers them.
            </p>
          ) : null}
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
      <ZonesHelpSheet open={helpOpen} onClose={() => setHelpOpen(false)} />
    </>
  );
};

/** The zone line for a chat, or nothing while it has no model to send to. */
export const ComposerZoneLine: React.FC<{
  sessionId: string | null;
  resolved: ResolvedSessionInference | null;
  poolTurns: readonly PoolServedTurn[];
  toolsEnabled: boolean;
}> = ({ sessionId, resolved, poolTurns, toolsEnabled }) => {
  const words = useWordsZones(resolved, poolTurns);
  const { tools, refresh } = useChatTools(sessionId);
  const routes = useMemo(() => (tools ? toolRoutes(tools) : null), [tools]);
  if (!words) return null;
  return <ComposerZoneLineView words={words} tools={routes} toolsEnabled={toolsEnabled} onOpen={refresh} />;
};
