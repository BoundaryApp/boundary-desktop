import type { CodingAccessRequestEvent } from '../../../../shared/types/codingFolders';
import { isPathUnder } from '../../hostPaths';
import { broadcast } from '../../windows';
import { getStoredHermesProject } from '../hermes/hermesProjectStore';
import { sameChatId } from '../hermes/hermesSessionIds';
import { currentCodingRoots } from './codingMounts';

/**
 * Coding-access requests that wait on the user (ADR 0028 §9), oldest first by id. Held in memory
 * so a view that mounts after the request arrived can list it: the agent window can't show the
 * card and sends the user to Chat, which mounts then.
 */
const pending = new Map<string, CodingAccessRequestEvent>();

/** Turn and path of each answered request, so the path isn't asked for again that turn. */
const answered = new Set<string>();

const turnPath = (request: CodingAccessRequestEvent) => `${request.requestId}:${request.hostPath}`;

/** Hold a request. False when its turn already asked for the path, answered or not. */
export function holdCodingAccessRequest(request: CodingAccessRequestEvent): boolean {
  const key = turnPath(request);
  if (answered.has(key)) return false;
  if ([...pending.values()].some((held) => turnPath(held) === key)) return false;
  pending.set(request.id, request);
  return true;
}

/**
 * A chat's waiting requests, under the id asked with: a request names the runtime id its turn ran
 * under, which a view that has just opened the chat doesn't know yet. Leaves out a request whose
 * project was removed (ADR 0067 §7) or whose folder has been given access since.
 */
export function listCodingAccessRequests(sessionId: string): CodingAccessRequestEvent[] {
  const roots = currentCodingRoots();
  return [...pending.values()]
    .filter(
      (request) =>
        sameChatId(request.sessionId, sessionId) &&
        (request.projectId === null || getStoredHermesProject(request.projectId) !== null) &&
        !roots.some((root) => isPathUnder(request.hostPath, root))
    )
    .map((request) => ({ ...request, sessionId }));
}

/** The user answered a request, either way: every view drops its card. */
export function settleCodingAccessRequest(id: string): void {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  answered.add(turnPath(request));
  broadcast('coding-folders:access-request-cleared', { id });
}

/** Forget every request and answer (tests). */
export function resetCodingAccessRequestsForTests(): void {
  pending.clear();
  answered.clear();
}
