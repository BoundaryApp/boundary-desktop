import React from 'react';

/**
 * The line at the top of an agent's thread saying which scope it belongs to (quiet start
 * decision 9). It says nothing about the agent's memory, which every scope shares (decision 20);
 * agent details say that.
 */
export const AgentScopeNote: React.FC<{
  agentName: string;
  /** Null for the Home thread, else the project's name. */
  scope: { projectName: string | null };
}> = ({ agentName, scope }) => (
  <div className="wb-scope-note" role="note">
    {scope.projectName
      ? `Your thread with ${agentName} in ${scope.projectName}. ${agentName} can use this project's folders here; ${agentName}'s Home thread is separate.`
      : `Your Home thread with ${agentName}. ${agentName}'s threads in projects are separate.`}
  </div>
);
