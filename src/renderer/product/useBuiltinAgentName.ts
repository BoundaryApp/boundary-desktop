import { useEffect, useState } from 'react';
import { builtinAgentName } from '../../shared/hermesAgentIdentity';
import type { AgentProfile } from '../../shared/types/hermesAgentTypes';

/**
 * The stored agents, loaded on mount and again whenever main says an agent changed (a rename,
 * new writing voices). Empty until they arrive; a failed load keeps the last list.
 */
export function useStoredAgents(): AgentProfile[] {
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => {
      void Promise.resolve()
        .then(() => window.electronAPI.agents.list())
        .then((result) => {
          if (alive && result.success) setAgents(result.agents);
        })
        .catch((): void => undefined);
    };
    load();
    const unsubscribe = window.electronAPI.agents.onChanged(load);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);
  return agents;
}

/** Display name of the built-in agent, from its stored record (ADR 0023 §8); the fallback name until it arrives. */
export function useBuiltinAgentName(): string {
  return builtinAgentName(useStoredAgents());
}
