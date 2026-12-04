import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAgentActivity } from './agentActivity';
import { useBuiltinAgentName } from '../useBuiltinAgentName';
import { ariaShortcut, formatShortcut } from '../../../shared/appCommands';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/ui/menu';
import { rendererExperiments } from '../../experiments';
import { Bubble } from '../chat/ConversationMark';
import { usePanelChat } from '../agentPanel/agentPanelChat';
import { WorkingDot } from '../chat/WorkingDot';
import { isMacPlatform, useAppCommand } from '../useAppShortcuts';
import {
  BUTTON_SIZE,
  CORNERS,
  nearestSpot,
  saveAgentButtonSpot,
  spotStyle,
  useAgentButtonSpot,
  type AgentButtonEdge,
} from './agentButtonSpot';
import { AgentWindow } from './AgentWindow';
import './agentButton.css';

/** Movement under this many pixels is a click, not a drag (spec decision 3). */
const DRAG_THRESHOLD = 4;

interface Drag {
  pointerId: number;
  startX: number;
  startY: number;
  /** The centre while dragging, relative to the content area; null until past the threshold. */
  at: { x: number; y: number } | null;
}

/**
 * The built-in agent over every screen but Chat (ADR 0052 §7–8, agent window spec decisions 1 to
 * 9): a button with the agent's chat mark in the content area's corner, which opens and closes
 * the agent window beside it. Both sit under sheets and menus.
 */
export const AgentButton: React.FC<{ hidden: boolean }> = ({ hidden }) => {
  const spot = useAgentButtonSpot();
  const name = useBuiltinAgentName();
  const [open, setOpen] = useState(false);
  const chatId = usePanelChat();
  const showing = open ? chatId : null;
  const { running, replied, seen } = useAgentActivity(hidden, showing);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [menu, setMenu] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // A drag ends with a click event; this swallows it.
  const dragged = useRef(false);

  const close = useCallback((): void => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);
  const toggle = (): void => {
    if (open) close();
    else setOpen(true);
  };

  useAppCommand((command) => {
    if (command === 'toggle-agent' && !hidden) toggle();
  });

  // Opening a chat in the window clears its reply dot, and only its own (decision 2).
  useEffect(() => {
    if (showing) seen(showing);
  }, [showing, seen]);

  // Chat shows the agent's chats itself, so the window closes there.
  useEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);

  if (hidden) return null;

  // The button is placed in its parent, the positioned content area.
  const area = (): DOMRect | null => buttonRef.current?.parentElement?.getBoundingClientRect() ?? null;

  const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    dragged.current = false;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, at: null });
  };

  const onPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    if (!drag.at && moved < DRAG_THRESHOLD) return;
    const rect = area();
    if (!rect) return;
    setDrag({ ...drag, at: { x: event.clientX - rect.left, y: event.clientY - rect.top } });
  };

  const onPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rect = area();
    if (drag.at && rect) {
      dragged.current = true;
      saveAgentButtonSpot(nearestSpot(drag.at.x, drag.at.y, rect.width, rect.height));
    }
    setDrag(null);
  };

  const target = drag?.at && area() ? nearestSpot(drag.at.x, drag.at.y, area()!.width, area()!.height).edge : null;
  const Figure = rendererExperiments.find((e) => e.BuiltinAgentMark)?.BuiltinAgentMark;
  const isMac = isMacPlatform();
  const label = `Ask ${name}`;
  const style = drag?.at
    ? { left: `${drag.at.x - BUTTON_SIZE / 2}px`, top: `${drag.at.y - BUTTON_SIZE / 2}px` }
    : spotStyle(spot);

  return (
    <>
      {drag?.at ? <DragGuides target={target} /> : null}
      <button
        ref={buttonRef}
        type="button"
        className={`wb-agent-button${drag?.at ? ' is-dragging' : ''}${Figure ? ' has-figure' : ''}`}
        style={style}
        aria-label={label}
        aria-expanded={open}
        aria-keyshortcuts={ariaShortcut('toggle-agent', isMac)}
        title={`${label}  ${formatShortcut('toggle-agent', isMac)}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => setDrag(null)}
        onClick={() => {
          if (dragged.current) {
            dragged.current = false;
            return;
          }
          toggle();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu(true);
        }}
      >
        <span className="wb-agent-button-mark" aria-hidden="true">
          {Figure ? <Figure size={48} /> : <Bubble />}
        </span>
        {running ? <WorkingDot label={`${name} is working`} className="wb-agent-button-badge" /> : null}
        {replied && !running ? <span className="wb-agent-button-dot" role="img" aria-label={`${name} replied`} /> : null}
      </button>
      {open ? <AgentWindow name={name} spot={spot} onClose={close} /> : null}
      <Menu open={menu} onOpenChange={setMenu}>
        {/* The menu opens from a right-click on the button, so its trigger is an inert box over
            the button that only places the menu; clicks and keys stay with the button. */}
        <MenuTrigger>
          <span aria-hidden="true" tabIndex={-1} style={anchorStyle(spot)} />
        </MenuTrigger>
        <MenuContent
          aria-label="Move the agent button"
          className="z-[36]"
          {...menuSide(spot.edge, spot.along)}
          sideOffset={8}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const active = document.activeElement;
            const content = event.target instanceof Node ? event.target : null;
            if (!active || active === document.body || content?.contains(active)) buttonRef.current?.focus();
          }}
        >
          {Object.entries(CORNERS).map(([corner, at]) => (
            <MenuItem key={corner} onSelect={() => saveAgentButtonSpot(at)}>
              {corner}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
    </>
  );
};

/** The corner slots and the edge the button will snap to, shown while it's dragged. */
const DragGuides: React.FC<{ target: AgentButtonEdge | null }> = ({ target }) => (
  <div className="wb-agent-guides" aria-hidden="true">
    {Object.entries(CORNERS).map(([corner, at]) => (
      <span key={corner} className="wb-agent-slot" style={spotStyle(at)} />
    ))}
    {target ? <span className={`wb-agent-edge is-${target}`} /> : null}
  </div>
);

/** A box the button's size at its spot, for the corner menu to open from. */
function anchorStyle(spot: { edge: AgentButtonEdge; along: number }): React.CSSProperties {
  return { ...spotStyle(spot), position: 'absolute', width: BUTTON_SIZE, height: BUTTON_SIZE, pointerEvents: 'none' };
}

/**
 * The corner menu opens beside the button, toward the middle of the content area. Past the
 * middle of its edge, the menu lines up with the button's far side so it stays on screen.
 */
function menuSide(edge: AgentButtonEdge, along: number): { side: AgentButtonEdge; align: 'start' | 'end' } {
  const toward: Record<AgentButtonEdge, AgentButtonEdge> = { bottom: 'top', top: 'bottom', left: 'right', right: 'left' };
  return { side: toward[edge], align: along > 0.5 ? 'end' : 'start' };
}
