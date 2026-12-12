import React, { useCallback, useEffect, useState } from 'react';
import {
  MENTIONS_FORMAT,
  type CircleNotifyLevel,
  type CircleNotifyPrefs,
  type CircleSnapshot,
} from '@boundary/circles/shared';
import { Segmented } from '../../components/ui/segmented';
import { announceNotifyPrefs, onNotifyPrefs } from './circleNotifyPrefsEvents';
import { Switch } from '../../components/ui/switch';

const api = () => window.electronAPI.circles;

interface NotifyState {
  prefs: CircleNotifyPrefs;
  resolved: 'all' | 'mentions' | 'nothing';
  people: number;
}

export const NOTIFY_LEVELS = [
  { value: 'default', label: 'Default' },
  { value: 'all', label: 'All' },
  { value: 'mentions', label: 'Mentions' },
  { value: 'nothing', label: 'Nothing' },
] as const;

/**
 * This device's notification preferences for one Circle, read from main while `enabled` and again
 * whenever any view saves them, and a save that tells every reader. The Circle tab's section, a
 * Circle row's menu and the Circle place all use it.
 */
export function useCircleNotifyPrefs(circle: CircleSnapshot, enabled = true) {
  const [state, setState] = useState<NotifyState | null>(null);
  const count = circle.members.length;

  // The default level depends on the people count, so a join or leave asks again.
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    const read = (): void => {
      void Promise.resolve()
        .then(() => api().notifyPrefs({ key: circle.key }))
        .then((next) => {
          if (live) setState({ prefs: next.prefs, resolved: next.resolved, people: next.people });
        })
        .catch((): void => undefined);
    };
    read();
    const off = onNotifyPrefs((circleKey) => {
      if (circleKey === circle.key) read();
    });
    return () => {
      live = false;
      off();
    };
  }, [circle.key, count, enabled]);

  // Another Circle's preferences aren't shown while this one's are read.
  const [shownKey, setShownKey] = useState(circle.key);
  if (shownKey !== circle.key) {
    setShownKey(circle.key);
    setState(null);
  }

  const save = useCallback(
    (prefs: CircleNotifyPrefs) => {
      // Every reader, this one included, reads the saved value back on the announcement.
      void Promise.resolve(api().setNotifyPrefs({ key: circle.key, prefs })).then(() => announceNotifyPrefs(circle.key));
    },
    [circle.key],
  );
  return { state, save };
}

/** This device's notification level for one Circle, and whether @channel counts as a mention of the user. */
export const CircleNotifySection: React.FC<{ circle: CircleSnapshot }> = ({ circle }) => {
  const { state, save } = useCircleNotifyPrefs(circle);

  if (!state) return null;
  const { prefs } = state;
  const needsUpdate = state.resolved === 'mentions' && circle.format < MENTIONS_FORMAT ? 'Mentions need this Circle updated by an admin.' : null;
  const help =
    prefs.level === 'default'
      ? `Default: ${state.resolved === 'mentions' ? 'mentions only' : 'all messages'}, because this Circle has ${state.people} people.` +
        (needsUpdate ? ` ${needsUpdate}` : '')
      : needsUpdate;
  return (
    <>
      <h3 className="wb-circle-insp-head">Notifications</h3>
      <Segmented<CircleNotifyLevel>
        aria-label="Notifications"
        value={prefs.level}
        onChange={(level) => save({ ...prefs, level })}
        options={[...NOTIFY_LEVELS]}
      />
      {help ? <p className="wb-circle-insp-note">{help}</p> : null}
      <div className="wb-circle-insp-row">
        <span className="wb-circle-insp-copy">
          <span>@channel notifies me</span>
          <small>When someone mentions #channel, treat it as a mention of you.</small>
        </span>
        <Switch
          checked={prefs.channelMentions}
          label="@channel notifies me"
          onChange={(channelMentions) => save({ ...prefs, channelMentions })}
        />
      </div>
    </>
  );
};
