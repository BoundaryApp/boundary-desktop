import { useEffect, useState } from 'react';
import type { CatalogProviderId } from '../../../shared/providerCatalog';
import { SIGNUP_RUN_MAX_AGE_MS, type SignupRunRecord } from '../../../shared/providerSignupRuns';

/** The newest run per provider that is under 24 hours old. */
export function newestRuns(
  runs: readonly SignupRunRecord[],
  now: number
): Partial<Record<CatalogProviderId, SignupRunRecord>> {
  const out: Partial<Record<CatalogProviderId, SignupRunRecord>> = {};
  for (const run of runs) {
    const started = Date.parse(run.startedAt);
    if (!(now - started < SIGNUP_RUN_MAX_AGE_MS)) continue;
    const kept = out[run.catalogId];
    if (!kept || Date.parse(kept.startedAt) < started) out[run.catalogId] = run;
  }
  return out;
}

/** Sign-up runs from main, kept current by its change event. */
export function useSignupRuns(): Partial<Record<CatalogProviderId, SignupRunRecord>> {
  const [runs, setRuns] = useState<SignupRunRecord[]>([]);
  useEffect(() => {
    const bridge = window.electronAPI.providerSignup;
    if (!bridge || typeof bridge.runs !== 'function') return undefined;
    let live = true;
    const refresh = () => {
      let pending: Promise<SignupRunRecord[]>;
      try {
        pending = bridge.runs();
      } catch {
        return;
      }
      void pending.then(
        (next) => {
          if (live) setRuns(next);
        },
        (): void => undefined
      );
    };
    refresh();
    const off = typeof bridge.onChanged === 'function' ? bridge.onChanged(refresh) : undefined;
    return () => {
      live = false;
      off?.();
    };
  }, []);
  return newestRuns(runs, Date.now());
}
