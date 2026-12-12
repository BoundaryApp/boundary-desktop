import React, { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { BUILTIN_ASSISTANT_SLUG } from '../../../shared/types/hermesAgentTypes';
import { Button } from '../../components/ui/button';
import { AgentChatPanel } from '../agentPanel/AgentChatPanel';
import { usePanelChat } from '../agentPanel/agentPanelChat';
import { useFocusComposer } from '../agentPanel/useFocusComposer';
import { AgentMark } from '../chat/ConversationMark';
import { requestChatOpen } from '../chat/chatOpenRequests';
import { besideStyle, SHEET_QUERY, sheetSide, sheetStyle, type AgentButtonSpot } from './agentButtonSpot';

/** Something open in the window, or portalled from it, that takes Escape for itself. */
const OWNS_ESCAPE = '[role="dialog"]:not(.wb-agent-window), [role="alertdialog"], [role="menu"], [role="listbox"]';

/** Drops are refused across the window (decision 10); paste is left alone. */
const refuseDrop = (event: React.DragEvent<HTMLElement>): void => {
  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = 'none';
};

const sheetList = (): MediaQueryList | null =>
  typeof window.matchMedia === 'function' ? window.matchMedia(SHEET_QUERY) : null;

const onWidthChange = (onChange: () => void): (() => void) => {
  const list = sheetList();
  list?.addEventListener('change', onChange);
  return () => list?.removeEventListener('change', onChange);
};

/** Whether the app window is narrow enough for the sheet. Without `matchMedia` (tests) it isn't. */
function useNarrowWindow(): boolean {
  return useSyncExternalStore(onWidthChange, () => sheetList()?.matches ?? false);
}

/**
 * The built-in agent's chat over any screen but Chat (ADR 0052 §8, agent window spec decisions 5
 * to 10), beside the agent button: a bar with the agent's mark and name, ⤢ and ×, over the same
 * chat view the desktop panel's Agent tab shows. It shows the chat Chat would, through the
 * shared runtime host, and takes nothing from the screen behind it.
 */
export const AgentWindow: React.FC<{ name: string; spot: AgentButtonSpot; onClose: () => void }> = ({
  name,
  spot,
  onClose,
}) => {
  const root = useRef<HTMLElement>(null);
  const chatId = usePanelChat();
  const expand = useCallback(
    (id: string | null) => {
      requestChatOpen(id);
      onClose();
    },
    [onClose]
  );

  // Below 720 pixels wide it is a full-height sheet on the button's side (decision 11).
  const sheet = useNarrowWindow();

  useFocusComposer(root, true);

  // Escape closes the window when focus is in it (decision 8), unless a menu, list or sheet open
  // from it takes the key; those register their handlers before this one runs. The compact
  // thread leaves Escape alone, so a running reply keeps going.
  useEffect(() => {
    const doc = root.current?.ownerDocument ?? document;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!root.current?.contains(doc.activeElement)) return;
      if (doc.querySelector(OWNS_ESCAPE)) return;
      event.preventDefault();
      onClose();
    };
    doc.defaultView?.addEventListener('keydown', onKeyDown);
    return () => doc.defaultView?.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <section
      ref={root}
      className={sheet ? `wb-agent-window is-sheet is-${sheetSide(spot)}` : 'wb-agent-window'}
      style={sheet ? sheetStyle(spot) : besideStyle(spot)}
      role="dialog"
      aria-label={`${name}, only you see this`}
      onDragEnterCapture={refuseDrop}
      onDragOverCapture={refuseDrop}
      onDropCapture={refuseDrop}
    >
      <div className="wb-agent-window-bar">
        <span className="wb-agent-window-agent">
          <AgentMark agent={{ slug: BUILTIN_ASSISTANT_SLUG, displayName: name, builtIn: true }} size={24} />
          <b>{name}</b>
        </span>
        <Button
          type="button"
          variant="quiet"
          size="icon-xs"
          className="ml-auto"
          aria-label="Open in Chat"
          title="Open in Chat"
          onClick={() => expand(chatId)}
        >
          ⤢
        </Button>
        <Button type="button" variant="quiet" size="icon-xs" aria-label="Close" title="Close · Esc" onClick={onClose}>
          ×
        </Button>
      </div>
      {/* A prompt too wide for the window opens the chat in Chat, so its link says that. */}
      <AgentChatPanel onExpand={expand} expandLabel="Answer in Chat" />
    </section>
  );
};
