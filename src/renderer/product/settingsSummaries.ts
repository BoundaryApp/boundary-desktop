import { useEffect, useRef, useState } from 'react';
import { BUILTIN_ASSISTANT_SLUG } from '../../shared/types/hermesAgentTypes';
import type { AgentAccess } from './agentAccess';
import { useCodingFolders } from './chat/codingFoldersStore';
import { useStackCapability } from './stackCapabilities';
import { THIS_HOST } from './thisHost';
import { useStoredAgents } from './useBuiltinAgentName';
import { HOST_ACCESS_LEVELS, useHostAccess } from './useHostAccess';
import { describeUpdate } from './updateModel';
import { useUpdates } from './updatesStore';

// The live summary on each Settings row (settings spec, Phase 4). A summary is null until its
// state has loaded, or when it couldn't be read; the row then shows its name alone. The panels
// change most of this state without an event, so it is read again whenever a panel closes.

type Summary = string | null;

const UNAVAILABLE = 'Not available';

const count = (n: number, one: string, none: string): string => (n === 0 ? none : `${n} ${one}${n === 1 ? '' : 's'}`);

/** What `read` answers, read on mount, when `key` changes and each time a panel closes. A failed read keeps the last answer. */
function useRead<T>(read: () => Promise<T | null>, panelOpen: boolean, key = ''): T | null {
  const [value, setValue] = useState<T | null>(null);
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (panelOpen) return;
    let alive = true;
    void latest.current().then(
      (next) => {
        if (alive && next !== null) setValue(() => next);
      },
      (): void => undefined
    );
    return () => {
      alive = false;
    };
  }, [panelOpen, key]);
  return value;
}

/** Stopped, else the level commands run at with the number of standing grants. */
export function useAccessSummary({ agent }: AgentAccess, panelOpen: boolean): Summary {
  const hostCallbacks = useStackCapability('hostCallbacks');
  const [view] = useHostAccess();
  const grants = useRead(async () => (await window.electronAPI.hostBridge.listGrants())?.length ?? null, panelOpen);
  if (!hostCallbacks) return UNAVAILABLE;
  if (agent?.stopped) return 'Stopped';
  if (!agent || !view || grants === null) return null;
  const level = HOST_ACCESS_LEVELS.find((entry) => entry.value === view.effective)?.label;
  const parts = [
    ...(view.available && level ? [view.effective === 'off' ? 'Commands off' : level] : []),
    ...(grants ? [`${grants} always allowed`] : []),
  ];
  return parts.length ? parts.join(' · ') : 'Asks each time';
}

/** Every agent's saved logins together. */
export function useLoginsSummary(panelOpen: boolean): Summary {
  const agents = useStoredAgents();
  const slugs = agents.length ? agents.map((agent) => agent.slug) : [BUILTIN_ASSISTANT_SLUG];
  const logins = useRead(
    async () => {
      const lists = await Promise.all(slugs.map((agentSlug) => window.electronAPI.hermesVault.listLogins({ agentSlug })));
      return lists.every((list) => list?.success) ? lists.reduce((n, list) => n + list.logins.length, 0) : null;
    },
    panelOpen,
    slugs.join()
  );
  return logins === null ? null : count(logins, 'login', 'No logins');
}

export function useBrowserSummary(panelOpen: boolean): Summary {
  const hostCallbacks = useStackCapability('hostCallbacks');
  const state = useRead(() => window.electronAPI.hostBridge.getBrowserState(), panelOpen);
  if (!hostCallbacks) return UNAVAILABLE;
  if (!state) return null;
  if (!state.chromeInstalled) return 'Needs Google Chrome';
  return state.settings.enabled ? 'On' : 'Off';
}

export function useCodingSummary(): Summary {
  const hostFolders = useStackCapability('hostFolders');
  const coding = useCodingFolders();
  if (!hostFolders) return UNAVAILABLE;
  if (!coding.loaded) return null;
  return coding.managed ? count(coding.grants.length, 'folder', 'No folders') : 'Managed by your stack checkout';
}

export function useVoicesSummary(panelOpen: boolean): Summary {
  const voices = useRead(async () => {
    const result = await window.electronAPI.writingVoices.list();
    return result && 'voices' in result ? result.voices.length : null;
  }, panelOpen);
  return voices === null ? null : count(voices, 'voice', 'No voices');
}

export function useAssistantSummary(panelOpen: boolean): Summary {
  const state = useRead(() => window.electronAPI.stackLocation.getState(), panelOpen);
  if (!state) return null;
  return state.location?.kind === 'ssh' ? 'On another computer' : `On ${THIS_HOST}`;
}

export function useUpdatesSummary(): Summary {
  const state = useUpdates();
  return state ? describeUpdate(state).title : null;
}
