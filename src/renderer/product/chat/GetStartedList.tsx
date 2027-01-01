import React, { useEffect } from 'react';
import { Check, ChevronRight, Circle } from 'lucide-react';
import { Button } from '@boundaryapp/ui/button';
import { openSettings } from '../settingsNavigation';
import {
  retireGetStarted,
  useGetStartedItems,
  useGetStartedRetired,
  type GetStartedId,
} from './getStartedStore';

const LABELS: Record<GetStartedId, string> = {
  calendar: 'Connect a calendar',
  login: 'Save a login your assistant can use',
  access: 'Allow computer access',
  coding: 'Add a coding folder',
};

interface GetStartedListProps {
  /** Opens the sheet that adds a coding folder; it belongs to the chat screen. */
  onAddCodingFolder: () => void;
}

const OpenGetStartedList: React.FC<GetStartedListProps> = ({ onAddCodingFolder }) => {
  const items = useGetStartedItems();
  const doneCount = items?.filter((item) => item.done).length ?? 0;
  const finished = items !== null && doneCount === items.length;
  useEffect(() => {
    if (finished) retireGetStarted();
  }, [finished]);
  if (!items || finished) return null;

  const open: Record<GetStartedId, () => void> = {
    calendar: () => openSettings({ tab: 'calendars', connectFromChat: true }),
    login: () => openSettings({ tab: 'passwords' }),
    access: () => openSettings({ tab: 'access' }),
    coding: onAddCodingFolder,
  };

  return (
    <section className="wb-get-started" aria-labelledby="wb-get-started-title">
      <div className="wb-get-started-head">
        <h3 id="wb-get-started-title">Get started</h3>
        <span>
          {doneCount} of {items.length} done
        </span>
        <Button type="button" variant="quiet" size="sm" aria-label="Hide Get started" onClick={retireGetStarted}>
          Hide
        </Button>
      </div>
      <ul>
        {items.map(({ id, done }) => (
          <li key={id}>
            {done ? (
              <span className="wb-get-started-done">
                <Check size={14} aria-hidden="true" />
                <span>{LABELS[id]}</span>
                <span className="sr-only">, done</span>
              </span>
            ) : (
              <Button type="button" variant="quiet" block className="wb-get-started-row justify-start rounded-none font-normal" onClick={open[id]}>
                <Circle size={14} aria-hidden="true" />
                <span>{LABELS[id]}</span>
                <ChevronRight size={14} aria-hidden="true" className="ml-auto" />
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
};

/**
 * Optional setup under an empty chat with the built-in agent (first-run spec, phase 3). Each row
 * opens the screen that completes it. Once hidden or finished, it reads nothing and never returns.
 */
export const GetStartedList: React.FC<GetStartedListProps> = (props) =>
  useGetStartedRetired() ? null : <OpenGetStartedList {...props} />;
