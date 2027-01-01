import type { AddonFit } from '../../../shared/addonFit';
import type { AddonCatalogEntry } from '../../../shared/types/addons';
import type { AddonReport } from './addonRunSteps';
import { Cancelled } from './addonRunState';

export interface AddonFitStepDeps {
  checkFit(): Promise<AddonFit>;
  /**
   * Restart the engine at `targetMiB` or more, with `entry` reserved (ADR 0055 §3); `signal`
   * cancels it until the stack stops. Absent for an add-on whose Get doesn't make room.
   */
  makeRoom?(entry: AddonCatalogEntry, targetMiB: number, signal: AbortSignal): Promise<void>;
}

/**
 * Get's `check` step for every add-on: the fit check, with Make room first when the person asked
 * for it and memory is what's short. Returns the last fit, which can still be over.
 */
export async function checkFitMakingRoom(
  entry: AddonCatalogEntry,
  deps: AddonFitStepDeps,
  asked: { makeRoom?: boolean },
  signal: AbortSignal,
  report: AddonReport
): Promise<AddonFit> {
  const check = async (): Promise<AddonFit> => {
    const fit = await deps.checkFit();
    if (signal.aborted) throw new Cancelled();
    return fit;
  };
  const fit = await check();
  // A port or disk problem would still stop the Get after the restart.
  const memoryOnly = fit.memory === 'over' && fit.disk !== 'over' && fit.port !== 'over';
  if (!asked.makeRoom || !deps.makeRoom || !memoryOnly || !fit.suggestedEngineMiB) return fit;
  report({ step: 'check', detail: 'Making room in the container engine…' });
  await deps.makeRoom(entry, fit.suggestedEngineMiB, signal);
  return check();
}
