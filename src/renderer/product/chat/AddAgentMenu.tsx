import React, { useEffect, useState } from 'react';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import type { HermesProjectSourcesInspect } from '../../../shared/types/hermesProjectTypes';
import { Button } from '../../components/ui/button';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '../../components/ui/menu';
import { AgentMark } from './ConversationMark';
import { PlusIcon } from './panelIcons';
import { reachChannels, reachFolders, wouldGetText, type ProjectReach } from './projectAgentReach';

/** A small ×, for dismiss and remove buttons. */
function CloseIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2.5 2.5l5 5M7.5 2.5l-5 5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** The project's folders as agents see them, read when the menu opens. */
function useProjectFolders(projectId: string, open: boolean): HermesProjectSourcesInspect | null {
  const [inspect, setInspect] = useState<HermesProjectSourcesInspect | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void window.electronAPI.projects
      .inspectSources({ projectId })
      .then((result) => {
        if (live) setInspect(result.success && result.inspect ? result.inspect : null);
      })
      .catch(() => {
        if (live) setInspect(null);
      });
    return () => {
      live = false;
    };
  }, [projectId, open]);
  return inspect;
}

/**
 * **Add an agent…** in a project's Who's here (quiet start decision 8): its count of agents not
 * in the project, and a menu saying what each would get here, its folders and the channels it
 * is invited to. Agents are made at Home, so **New agent…** is last.
 */
export const AddAgentMenu: React.FC<{
  projectId: string;
  projectName: string;
  others: AgentProfile[];
  channels: readonly ChannelRecord[];
  onAdd: (agent: AgentProfile, reach: ProjectReach | null) => void;
  onNewAgent: () => void;
}> = ({ projectId, projectName, others, channels, onAdd, onNewAgent }) => {
  const [open, setOpen] = useState(false);
  const inspect = useProjectFolders(projectId, open);
  const reachOf = (agent: AgentProfile): ProjectReach | null =>
    inspect && inspect.projectId === projectId
      ? { folders: reachFolders(inspect), channels: reachChannels(channels, projectId, agent.slug) }
      : null;
  const more = others.length;
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger>
        <button type="button" className="wb-row wb-here-hint wb-here-add">
          <PlusIcon />
          <span className="wb-row-title">Add an agent…</span>
          {more > 0 ? <span className="wb-here-count">{more} more</span> : null}
        </button>
      </MenuTrigger>
      <MenuContent side="left" align="start" aria-label={`Add to ${projectName}`} className="wb-here-add-menu">
        <MenuLabel>Add to {projectName}</MenuLabel>
        {others.map((agent) => (
          <MenuItem
            key={agent.slug}
            icon={<AgentMark agent={agent} />}
            description={`${agent.role.trim().replace(/[.!?]?$/, '.')} ${wouldGetText(reachOf(agent))}`}
            onSelect={() => onAdd(agent, reachOf(agent))}
          >
            {agent.displayName}
          </MenuItem>
        ))}
        {others.length > 0 ? <MenuSeparator /> : null}
        <MenuItem icon={<PlusIcon />} description="Made at Home, added here" onSelect={onNewAgent}>
          New agent…
        </MenuItem>
      </MenuContent>
    </Menu>
  );
};

/** The note after an agent joins a project: what it can now reach. */
export const AgentJoinedNote: React.FC<{
  title: string;
  body: string;
  onDismiss: () => void;
}> = ({ title, body, onDismiss }) => (
  <div className="wb-here-note" role="status">
    <p>
      <b>{title}</b> {body}
    </p>
    <Button type="button" variant="quiet" size="icon-xs" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
      <CloseIcon />
    </Button>
  </div>
);
