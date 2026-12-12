import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { Button } from './button';
import { useCopyText } from './ownerDocument';
import { cn } from '../../lib/utils';

const FEEDBACK_MS = 2000;

type Outcome = 'copied' | 'failed' | null;

type CopyButtonProps = {
  /** Exactly what goes on the clipboard. */
  text: string;
  /** The button's name before a copy. */
  label?: string;
  /**
   * In a list row the row itself is the tab stop and Cmd+C on it copies (see `copyOnCmdC`), so
   * the button stays out of the Tab order and shows only on row hover or focus.
   */
  inList?: boolean;
  className?: string;
};

/**
 * A small icon button that copies `text`. Its click and keys stay inside it, so a row that opens
 * on click doesn't open. For 2 seconds after a copy the icon is a check (or a cross when the
 * clipboard refused) and a hidden live region says so.
 */
export const CopyButton: React.FC<CopyButtonProps> = ({ text, label = 'Copy name', inList = false, className }) => {
  const copyText = useCopyText();
  const [outcome, setOutcome] = useState<Outcome>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  const copy = async () => {
    const ok = await copyText(text);
    setOutcome(ok ? 'copied' : 'failed');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setOutcome(null), FEEDBACK_MS);
  };

  const said = outcome === 'copied' ? 'Copied' : outcome === 'failed' ? 'Couldn’t copy' : null;
  const Icon = outcome === 'copied' ? Check : outcome === 'failed' ? X : Copy;

  return (
    <span className={cn('wb-copy', className)} data-in-list={inList ? '' : undefined} data-outcome={outcome ?? undefined}>
      <Button
        type="button"
        variant="quiet"
        size="icon-xs"
        aria-label={said ?? label}
        tabIndex={inList ? -1 : undefined}
        onClick={(event) => {
          event.stopPropagation();
          void copy();
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <Icon aria-hidden="true" />
      </Button>
      {/* A plain live region, not role="status": a list holds one per row, and the page's own
          status line (a toast) should stay the only status. */}
      <span aria-live="polite" className="sr-only">
        {said ?? ''}
      </span>
    </span>
  );
};

/**
 * For a focusable row's onKeyDown: Cmd+C (Ctrl+C off macOS) on the row itself copies `text`,
 * unless some text is selected, which the normal copy handles. Keys from a control inside the
 * row are left alone. Returns whether it copied.
 */
export function copyOnCmdC(
  event: React.KeyboardEvent,
  text: string,
  copy: (text: string) => Promise<boolean>
): boolean {
  if (event.target !== event.currentTarget) return false;
  if (event.key.toLowerCase() !== 'c' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
  const selection = event.currentTarget.ownerDocument.defaultView?.getSelection();
  if (selection && !selection.isCollapsed) return false;
  event.preventDefault();
  void copy(text);
  return true;
}
