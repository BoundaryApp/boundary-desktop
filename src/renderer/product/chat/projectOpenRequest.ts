import { createValueStore } from '../../lib/valueStore';
import { dispatchAppCommand } from '../useAppShortcuts';

/** A project another screen asked Chat to show, numbered so the same project can be asked for twice. */
export interface ProjectOpenRequest {
  projectId: string;
  seq: number;
}

const request = createValueStore<ProjectOpenRequest | null>(null);
let seq = 0;

/** Go to Chat and show a project's page, such as one a shared folder was just added as. */
export function requestOpenProject(projectId: string): void {
  seq += 1;
  request.set({ projectId, seq });
  dispatchAppCommand('go-chat');
}

/** The project another screen asked for, until Chat has shown it. */
export function useProjectOpenRequest(): ProjectOpenRequest | null {
  return request.use();
}

/** Chat has shown the requested project. */
export function clearProjectOpenRequest(seq: number): void {
  if (request.get()?.seq === seq) request.set(null);
}
