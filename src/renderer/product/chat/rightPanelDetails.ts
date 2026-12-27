import { useCallback, useState } from 'react';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import { agentInProject, type MembershipProject, type ProjectAgentMembership } from '../../../shared/projectAgents';
import type { ProjectFilePreview } from './ProjectPanel';

/**
 * What the right panel shows in place of Who's here (quiet start decisions 10 and 11, ADR 0084
 * §4). One level deep: details never open further details on top of themselves.
 */
export type PanelDetails =
  | { kind: 'channel'; channelId: string }
  | { kind: 'agent'; slug: string }
  | { kind: 'check' }
  | { kind: 'file'; file: ProjectFilePreview };

export interface RightPanelDetails {
  details: PanelDetails | null;
  /** Shows `details`, opening the panel if it was hidden. */
  open: (details: PanelDetails) => void;
  /** **‹ Who's here**: back to the list, hiding the panel again if details opened it. */
  back: () => void;
  /** Back to the list without touching the panel, for details whose subject is gone. */
  drop: () => void;
}

/**
 * The right panel's details. They stay through a change of conversation (decision 12). Hiding the
 * panel or switching scope returns it to Who's here, since the scope decides who is listed
 * (decision 5).
 */
export function useRightPanelDetails({
  panelOpen,
  setPanelOpen,
  scope,
}: {
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
  /** The scope shown: a project id, or null for Home. */
  scope: string | null;
}): RightPanelDetails {
  const [state, setState] = useState<{
    details: PanelDetails;
    /** The panel was hidden when details first opened, so going back hides it again. */
    openedPanel: boolean;
    scope: string | null;
  } | null>(null);

  if (state && (!panelOpen || state.scope !== scope)) setState(null);

  const open = useCallback(
    (details: PanelDetails) => {
      setState((previous) => ({
        details,
        openedPanel: previous ? previous.openedPanel : !panelOpen,
        scope,
      }));
      setPanelOpen(true);
    },
    [panelOpen, setPanelOpen, scope]
  );

  const back = useCallback(() => {
    if (state?.openedPanel) setPanelOpen(false);
    setState(null);
  }, [state, setPanelOpen]);

  const drop = useCallback(() => setState(null), []);

  return { details: state?.details ?? null, open, back, drop };
}

/**
 * The scopes an agent is in, for agent details: Home, then the projects it has been added to
 * (decision 8). The main agent is in every project.
 */
export function agentScopeNames(input: {
  agent: AgentProfile;
  agents: readonly AgentProfile[];
  membership: ProjectAgentMembership | null | undefined;
  projects: readonly (MembershipProject & { name: string })[];
}): string[] {
  const { agent, agents, membership, projects } = input;
  if (agent.builtIn) return ['Home', 'Every project'];
  return [
    'Home',
    ...projects.filter((p) => agentInProject(membership, p, agent, agents)).map((p) => p.name),
  ];
}
