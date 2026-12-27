import { useCallback, useRef } from 'react';
import type { SameChat } from './chatIdentity';
import type { CodingAccessRequestEvent } from '../../../shared/types/codingFolders';
import { usePendingQueue } from './usePendingQueue';

/**
 * Coding-access requests for the open chat (ADR 0028 §9), oldest first. Main holds each until it
 * is answered, and asks for a path once a turn; each mount or switch lists the open chat's.
 * With `knownProjectIds`, a request filed under a project that's gone is dropped (ADR 0067 §7),
 * once the project list has loaded at least once; a request with no project is always kept.
 */
export function useCodingAccessRequests(
  sessionId: string | null,
  sameChat: SameChat,
  knownProjectIds?: ReadonlySet<string>
) {
  // An empty set before the first list isn't "every project is gone".
  const listedRef = useRef(false);
  if (knownProjectIds && knownProjectIds.size > 0) listedRef.current = true;
  const projectGone = (projectId: string | null) =>
    projectId !== null &&
    knownProjectIds !== undefined &&
    listedRef.current &&
    !knownProjectIds.has(projectId);

  const { items, drop, respond } = usePendingQueue({
    subscribe: ({ add, clear }) => {
      const offRequest = window.electronAPI.codingFolders.onAccessRequest(add);
      const offCleared = window.electronAPI.codingFolders.onAccessRequestCleared(({ id }) => clear(id));
      return () => {
        offRequest();
        offCleared();
      };
    },
    // No `listCovers`: main leaves out a folder that has access, which the card's own grant gives
    // it before the card is done.
    list: sessionId ? () => window.electronAPI.codingFolders.listAccessRequests(sessionId) : null,
    listKey: sessionId,
    key: (item: CodingAccessRequestEvent) => item.id,
    // The card starts over when its request changes, so a held one stays as it is unless only the
    // listed copy carries an id this view knows the chat by.
    upsert: (held, item) =>
      held.some((other) => other.id === item.id)
        ? held.map((other) => (other.id === item.id && !sameChat(other.sessionId, item.sessionId) ? item : other))
        : [...held, item],
    settle: async (item: CodingAccessRequestEvent, _answer: null) => {
      await window.electronAPI.codingFolders.settleAccessRequest({ id: item.id });
      return {};
    },
    isSettled: () => true,
  });

  const mine = items.filter(
    (item) => sessionId !== null && sameChat(item.sessionId, sessionId) && !projectGone(item.projectId)
  );

  /** The user answered it, either way: it leaves this view now, and the others when main says so. */
  const resolve = useCallback(
    (request: CodingAccessRequestEvent) => {
      drop(request.id);
      void respond(request, null).catch((): void => undefined);
    },
    [drop, respond]
  );

  return { request: mine[0] ?? null, queueSize: mine.length, resolve };
}
