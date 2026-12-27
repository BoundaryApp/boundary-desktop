import React, { useEffect, useState } from 'react';
import { ledgerRows, type ChatCrossingLedger } from '../../../shared/chatCrossingLedger';
import { formatRowTime, formatShortDate } from '../../../shared/messageTime';
import { APP_NAME } from '../../../shared/buildIdentity';
import { ZoneRing } from './ZoneRing';
import { AboutZonesLink } from './ZonesHelpSheet';

type Loaded = { sessionId: string; crossings: ChatCrossingLedger } | { sessionId: string; failed: true };

/** The open chat's list: null while it loads, 'failed' when main couldn't read it. */
export type ChatCrossings = ChatCrossingLedger | 'failed' | null;

/**
 * What left the chat, from main's list (boundary zones decision 10). Read again whenever main says
 * a turn's records were written or the chat list changed. A chat with no session yet has sent
 * nothing.
 */
export function useChatCrossings(sessionId: string | null): ChatCrossings {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  useEffect(() => {
    if (!sessionId) return undefined;
    let live = true;
    const read = async () => {
      try {
        const result = await window.electronAPI.hermesChat.getCrossings({ sessionId });
        if (!live) return;
        setLoaded(result.success ? { sessionId, crossings: result.crossings } : { sessionId, failed: true });
      } catch {
        if (live) setLoaded({ sessionId, failed: true });
      }
    };
    void read();
    // A turn's records were written, or a chat was deleted (its list goes with it).
    const stops = [
      window.electronAPI.hermesChat.onInferenceNoted(() => void read()),
      window.electronAPI.hermesChat.onSessionsChanged(() => void read()),
    ];
    return () => {
      live = false;
      for (const stop of stops) stop();
    };
  }, [sessionId]);
  if (!sessionId) return { since: '', entries: [] };
  if (!loaded || loaded.sessionId !== sessionId) return null;
  return 'failed' in loaded ? 'failed' : loaded.crossings;
}

/**
 * **What left this chat**: one row per destination with the ring, the kinds of data, a count and
 * the last time, or a line saying nothing has left. `startedAt` is when the chat began; a chat
 * older than the list says which turns it doesn't count.
 */
export const WhatLeftList: React.FC<{
  crossings: ChatCrossings;
  startedAt?: string | null;
  onAboutZones: () => void;
}> = ({ crossings, startedAt = null, onAboutZones }) => {
  const rows = crossings && crossings !== 'failed' ? ledgerRows(crossings.entries) : [];
  const started = startedAt ? Date.parse(startedAt) : NaN;
  const since = crossings && crossings !== 'failed' ? Date.parse(crossings.since) : NaN;
  // A chat that may have begun before the list did: say what isn't counted, and claim nothing before it.
  const olderThanList = Number.isFinite(since) && !(Number.isFinite(started) && started >= since);

  return (
    <>
      <section className="wb-what-left" aria-labelledby="wb-what-left-title">
        <div className="wb-what-left-title" id="wb-what-left-title">
          What left this chat
        </div>
        {crossings === null ? null : crossings === 'failed' ? (
          <div className="wb-left-empty">{APP_NAME} couldn’t read this list.</div>
        ) : rows.length > 0 ? (
          <ul className="wb-left-list">
            {rows.map((row) => (
              <li key={row.destination}>
                <ZoneRing zone={row.zone} />
                <div className="wb-left-dest">
                  <b>{row.destination}</b>
                  <span>{row.kinds.join(', ')}</span>
                </div>
                <div className="wb-left-count">
                  {row.count}
                  <small>last {formatRowTime(Date.parse(row.lastAt))}</small>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="wb-left-empty">
            <ZoneRing zone="inside" decorative />
            {olderThanList ? `Nothing has left the boundary since ${formatShortDate(since)}.` : 'Nothing has left the boundary.'}
          </div>
        )}
      </section>
      {olderThanList ? (
        <p className="wb-what-left-note">Counted from {formatShortDate(since)}. Earlier turns aren’t listed.</p>
      ) : null}
      <p className="wb-what-left-note">
        This list holds destinations and counts, never what was sent. It’s deleted with the chat.
      </p>
      <p className="wb-what-left-note">
        <AboutZonesLink onClick={onAboutZones} />
      </p>
    </>
  );
};
