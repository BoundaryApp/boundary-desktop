import React, { createContext, useContext } from 'react';
import { ariaShortcut, formatShortcut } from '../../../shared/appCommands';
import { isMacPlatform } from '../useAppShortcuts';
import { Button } from '../../components/ui/button';
import type { PanelDetails } from './rightPanelDetails';

/** What the center pane's headers need to draw the inspector toggle (ADR 0069 §1). */
export interface InspectorToggleState {
  open: boolean;
  /** Waiting items in this scope (quiet start decision 14), counted on the button while closed. */
  waiting?: number;
  toggle: () => void;
  /**
   * Opens details in the right panel, showing it if hidden (ADR 0084 §4), for the channel members
   * button and the title menu.
   */
  openDetails: (details: PanelDetails) => void;
}

const InspectorToggleContext = createContext<InspectorToggleState | null>(null);

export const InspectorToggleProvider = InspectorToggleContext.Provider;

/** The toggle's state, or null outside the chat screen or where the inspector is left out. */
export function useInspectorToggle(): InspectorToggleState | null {
  return useContext(InspectorToggleContext);
}

/**
 * The inspector toggle, at the right end of a center pane header. Draws nothing outside the chat
 * screen (the agent panel) or where the screen leaves the inspector out (the Tasks board).
 */
export const InspectorToggle: React.FC = () => {
  const state = useInspectorToggle();
  if (!state) return null;
  const isMac = isMacPlatform();
  const shortcut = formatShortcut('toggle-inspector', isMac);
  const action = state.open ? 'Hide details' : 'Show details';
  const waiting = !state.open && state.waiting ? state.waiting : 0;
  const label = waiting > 0 ? `${action}, ${waiting} waiting` : action;
  return (
    <Button
      variant="quiet"
      size="icon-sm"
      type="button"
      className={`wb-insp-toggle${state.open ? ' is-on' : ''}`}
      aria-label={label}
      aria-keyshortcuts={ariaShortcut('toggle-inspector', isMac)}
      title={`${label}  ${shortcut}`}
      onClick={state.toggle}
    >
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
        <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
        <path d="M10 2.5v11" />
      </svg>
      {waiting > 0 ? (
        <span className="wb-insp-toggle-count" aria-hidden="true">
          {waiting > 9 ? '9+' : waiting}
        </span>
      ) : null}
    </Button>
  );
};
