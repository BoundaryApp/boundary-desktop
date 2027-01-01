import React, { useRef, useState } from 'react';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@boundaryapp/ui/menu';
import { useOwnerDocument } from '@boundaryapp/ui/ownerDocument';
import type { HermesRunningTurn } from '../../../shared/types/hermesChat';
import { CANCEL_HELD, RUN_HELD_NOW } from './chatLabels';
import { cancelHeldTurn, runHeldNow } from './heldActions';

/** What a row's button takes so its held menu opens from it. */
export interface HeldRowProps {
  ref: React.Ref<HTMLButtonElement>;
  onContextMenu?: (event: React.MouseEvent) => void;
  onKeyDown?: (event: React.KeyboardEvent) => void;
}

/**
 * A chat row in the rail whose turn may be held: **Run now** and **Cancel** on its context menu,
 * from the pointer or from Shift+F10 and the menu key.
 */
export const HeldRow: React.FC<{
  turn: HermesRunningTurn | null;
  name: string;
  children: (row: HeldRowProps) => React.ReactNode;
}> = ({ turn, name, children }) => {
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const ownerDocument = useOwnerDocument();
  const [open, setOpen] = useState(false);
  const held = turn?.admission === 'held' ? turn : null;
  const runnable = held?.held?.waitingFor === 'server';
  const menu = held && (runnable || !held.posted) ? held : null;
  const show = (event: React.SyntheticEvent) => {
    event.preventDefault();
    setOpen(true);
  };
  return (
    <>
      {children({
        ref: rowRef,
        ...(menu
          ? {
              onContextMenu: show,
              onKeyDown: (event) => {
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) show(event);
              },
            }
          : null),
      })}
      {menu ? (
        <Menu open={open} onOpenChange={setOpen}>
          {/* Only places the menu under the row: the row itself opens the chat. */}
          <MenuTrigger>
            <span className="absolute h-0 w-0" aria-hidden="true" tabIndex={-1} />
          </MenuTrigger>
          <MenuContent
            aria-label={name}
            align="start"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              // Not after a press elsewhere, which has focus already.
              const active = ownerDocument.activeElement;
              const content = event.target instanceof Node ? event.target : null;
              if (!active || active === ownerDocument.body || content?.contains(active)) rowRef.current?.focus();
            }}
          >
            {runnable ? <MenuItem onSelect={() => runHeldNow(menu.requestId)}>{RUN_HELD_NOW}</MenuItem> : null}
            {menu.posted ? null : (
              <MenuItem onSelect={() => void cancelHeldTurn(menu.requestId, menu.sessionIds)}>{CANCEL_HELD}</MenuItem>
            )}
          </MenuContent>
        </Menu>
      ) : null}
    </>
  );
};
