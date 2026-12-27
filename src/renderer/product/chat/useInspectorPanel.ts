import { useCallback, useEffect, useState } from 'react';
import { useInspectorBeside, useInspectorOpenPref } from './inspectorOpenPref';

/** Popups that handle Escape themselves; Escape closes them before the overlay. */
const ESCAPE_OWNERS = '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]';

export interface InspectorPanel {
  open: boolean;
  /** Below 1280px: drawn over the center pane, closed again in each conversation (ADR 0069 §5). */
  overlay: boolean;
  setOpen: (open: boolean) => void;
  /** The toggle. Project warnings are on the left panel now (ADR 0084 §9). */
  toggle: () => void;
}

/**
 * Whether the chat inspector is open (ADR 0069). From 1280px up that is the stored, app-wide
 * choice. Below it the inspector overlays the center pane and stays open only for the view
 * (`viewKey`) it was opened in, without changing the stored choice.
 */
export function useInspectorPanel({
  viewKey,
  available,
}: {
  viewKey: string;
  /** False where the screen leaves the inspector out (the Tasks board). */
  available: boolean;
}): InspectorPanel {
  const [stored, setStored] = useInspectorOpenPref();
  const beside = useInspectorBeside();
  const [overlayFor, setOverlayFor] = useState<string | null>(null);
  const open = available && (beside ? stored : overlayFor === viewKey);

  const setOpen = useCallback(
    (next: boolean) => {
      if (beside) setStored(next);
      else setOverlayFor(next ? viewKey : null);
    },
    [beside, setStored, viewKey]
  );

  const toggle = useCallback(() => setOpen(!open), [open, setOpen]);

  useEffect(() => {
    if (!open || beside) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector(ESCAPE_OWNERS)) return;
      setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, beside, setOpen]);

  return { open, overlay: !beside, setOpen, toggle };
}
