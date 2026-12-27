import { messageCustom } from './messageCustom';
import { projectPathsOf } from './projectPaths';
import type { ProjectMountPaths } from '../../../shared/hermesToolPaths';

type ThreadMessage = Parameters<typeof messageCustom>[0];

/**
 * The project files this chat's write tools touched, newest first, each once (ADR 0078 §3):
 * the paths each reply's Files line shows, relative to the project's main folder. Hermes history
 * carries the tool rows, so a reloaded chat gives the same list.
 */
export function chatFilesOf(messages: readonly ThreadMessage[], containerPath?: ProjectMountPaths): string[] {
  const newestFirst: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const files = messageCustom(messages[i]).files ?? [];
    for (let j = files.length - 1; j >= 0; j -= 1) newestFirst.push(files[j]);
  }
  return projectPathsOf(newestFirst, containerPath);
}

/** `chatFilesOf` as one string, for a store selector that stays equal while a reply streams. */
export function chatFilesKeyOf(messages: readonly ThreadMessage[], containerPath?: ProjectMountPaths): string {
  return chatFilesOf(messages, containerPath).join('\n');
}

/** What the thread tells the screen: the open chat's changed files, in its project. */
export interface ChatFiles {
  sessionId: string | null;
  projectId: string;
  relPaths: string[];
}
