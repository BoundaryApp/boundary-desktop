import { useEffect, useState } from 'react';
import type { ConfidentialSpend } from '../../../shared/types/confidentialState';

/**
 * The confidential pool's spend over the last 30 days. Fetches each time `open` turns true; main
 * pushes no updates, so a turn that ends while it is open shows next time. `spend` is null while
 * closed, while `loading`, when the read `failed`, and when main has no record to give: pools are
 * off, or it keeps no spend log.
 */
export function useConfidentialSpend(open: boolean): {
  spend: ConfidentialSpend | null;
  loading: boolean;
  failed: boolean;
} {
  const [answer, setAnswer] = useState<{ spend: ConfidentialSpend | null; failed: boolean } | null>(null);
  useEffect(() => {
    if (!open) {
      // Closed: drop the last answer so the next open doesn't show it while it fetches.
      setAnswer(null);
      return;
    }
    let current = true;
    window.electronAPI.confidential.getSpend().then(
      (spend): void => {
        if (current) setAnswer({ spend, failed: false });
      },
      (): void => {
        if (current) setAnswer({ spend: null, failed: true });
      }
    );
    return () => {
      current = false;
    };
  }, [open]);
  return {
    spend: answer?.spend ?? null,
    // Derived, so the first render of an open sheet already says it is loading.
    loading: open && answer === null,
    failed: answer?.failed ?? false,
  };
}
