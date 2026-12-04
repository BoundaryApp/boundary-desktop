import { useEffect } from 'react';
import { useOwnerWindow } from '../../components/ui/ownerDocument';

/**
 * Opening the agent's chat puts focus in its composer (agent window spec decision 9, ADR 0058
 * §3), once the composer has drawn. `active` is false while the chat isn't what is shown.
 */
export function useFocusComposer(root: React.RefObject<HTMLElement | null>, active: boolean): void {
  const win = useOwnerWindow();
  useEffect(() => {
    const at = root.current;
    if (!active || !at) return undefined;
    const focus = (): boolean => {
      const input = at.querySelector<HTMLElement>('textarea:not([aria-hidden])');
      input?.focus();
      return Boolean(input);
    };
    if (focus()) return undefined;
    const observer = new (win as Window & typeof globalThis).MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    observer.observe(at, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [root, active, win]);
}
