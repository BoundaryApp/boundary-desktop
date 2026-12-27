import type { ProjectCrossingFolder } from '../../../shared/projectAgents';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import type { HermesProjectSourcesInspect } from '../../../shared/types/hermesProjectTypes';

/** A project folder an agent added to the project would reach (quiet start decision 8). */
export interface ReachFolder extends ProjectCrossingFolder {
  name: string;
}

/** What an agent would reach in a project: its folders and the channels it is invited to. */
export interface ProjectReach {
  folders: ReachFolder[];
  /** Channel slugs, without `#`. */
  channels: string[];
}

const baseName = (path: string): string => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

/**
 * The project's folders agents can see, with their access: the project folder and writable
 * folders can be edited, read-only ones read. A folder not visible to agents is left out.
 */
export function reachFolders(inspect: HermesProjectSourcesInspect | null): ReachFolder[] {
  if (!inspect) return [];
  return inspect.sources.flatMap((row): ReachFolder[] => {
    if (row.visibility === 'unmounted') return [];
    const access = row.visibility === 'readonly' ? 'read' : 'edit';
    return [{ id: row.id, name: baseName(row.hostPath || row.path), access }];
  });
}

/** The project's channels `agentSlug` is a member of. */
export function reachChannels(channels: readonly ChannelRecord[], projectId: string, agentSlug: string): string[] {
  return channels
    .filter((c) => c.projectId === projectId && c.memberSlugs.includes(agentSlug))
    .map((c) => c.slug)
    .sort((a, b) => a.localeCompare(b));
}

function list(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const accessLabel = (folder: ReachFolder) => `${folder.name} (${folder.access === 'edit' ? 'can edit' : 'read only'})`;

/** The Add menu's line under an agent: "Would get site (can edit), assets (read only) and #launch." */
export function wouldGetText(reach: ProjectReach | null): string {
  const folders = reach ? reach.folders.map(accessLabel) : ["this project's folders"];
  const channels = reach && reach.channels.length > 0 ? reach.channels.map((c) => `#${c}`) : ['channels you invite it to'];
  return `Would get ${list([...folders, ...channels])}.`;
}

/** The note after adding: what the agent can now reach. */
export function canNowReachText(agentName: string, projectName: string, reach: ProjectReach | null): string {
  const edit = reach?.folders.filter((f) => f.access === 'edit').map((f) => f.name) ?? [];
  const read = reach?.folders.filter((f) => f.access === 'read').map((f) => f.name) ?? [];
  const parts: string[] = [];
  if (edit.length > 0) parts.push(`edit ${list(edit)}`);
  if (read.length > 0) parts.push(`read ${list(read)}`);
  if (!reach) parts.push(`reach ${projectName}'s folders`);
  parts.push(
    reach && reach.channels.length > 0
      ? `be @-mentioned in ${list(reach.channels.map((c) => `#${c}`))}`
      : 'be @-mentioned in channels you invite it to'
  );
  return `${agentName} can now ${list(parts)}. This is recorded as a crossing for ${projectName}.`;
}
