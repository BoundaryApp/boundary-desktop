import { useEffect, useState } from 'react';
import type { FeatureFlagsView } from '../../../shared/featureFlags';

/**
 * The Feature flags experiment's bridge. Product code may not import the experiment, so this is
 * the shape of what its preload exposes (`feature-flags:get` and `feature-flags:changed`).
 */
interface FeatureFlagsBridge {
  get: () => Promise<FeatureFlagsView>;
  onChanged: (listener: () => void) => () => void;
}

/** Whether agent sign-up is switched on, following changes made in Settings. */
export function useSignupFlag(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const bridge = (window.electronAPI as unknown as { featureFlags?: FeatureFlagsBridge }).featureFlags;
    if (!bridge || typeof bridge.onChanged !== 'function') return undefined;
    let live = true;
    const refresh = () => {
      let pending: Promise<FeatureFlagsView>;
      try {
        pending = bridge.get();
      } catch {
        return;
      }
      void pending.then(
        (view) => {
          if (live) setOn(view.flags.some((flag) => flag.name === 'BOUNDARY_PROVIDER_SIGNUP' && flag.on));
        },
        (): void => undefined
      );
    };
    refresh();
    const off = bridge.onChanged(refresh);
    return () => {
      live = false;
      off();
    };
  }, []);
  return on;
}
