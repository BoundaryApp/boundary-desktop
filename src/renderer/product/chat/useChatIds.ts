import { useCallback, useRef, useState } from 'react';
import type { HermesChatThreadSummary, HermesLastOpened } from '../../../shared/types/hermesChat';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import type { ChatScreenSnapshot } from './chatScreenCache';
import { defaultThreadId, useOpenChatIds } from './useOpenChatIds';

/**
 * The main screen's open conversation: its id state, seeded from the screen snapshot, on the
 * shared id adoption (`useOpenChatIds`), plus the mount refresh's landing.
 */
export function useChatIds(cached: ChatScreenSnapshot | null) {
  const [activeThreadId, setActiveThreadId] = useState<string | null>(
    cached?.activeThreadId ?? null
  );
  const { openId: _openId, openIdRef, ...shared } = useOpenChatIds(
    { id: activeThreadId, set: setActiveThreadId, keeps: 'runtime' },
    cached?.idAliases
  );
  const { sameChatRef, openingRef } = shared;
  /** The mount refresh has chosen the open chat. A remount from the cache already had one. */
  const [landed, setLanded] = useState(cached !== null);

  /**
   * How many times the screen has opened an empty composer. Going from one to another leaves the
   * open id null, so this is what tells the runtime provider about it.
   */
  const [emptyOpens, setEmptyOpens] = useState(0);
  const seenEmptyOpensRef = useRef(emptyOpens);
  if (seenEmptyOpensRef.current !== emptyOpens) openingRef.current += 1;
  seenEmptyOpensRef.current = emptyOpens;
  const openEmptyComposer = useCallback(() => {
    setActiveThreadId(null);
    setEmptyOpens((n) => n + 1);
  }, []);

  /** The mount refresh's landing: keep a listed open chat, else land per `defaultThreadId`. */
  const land = useCallback(
    (
      threadList: HermesChatThreadSummary[],
      channelList: ChannelRecord[],
      lastOpened: HermesLastOpened | null | undefined
    ) => {
      setActiveThreadId((current) => {
        if (current && threadList.some((t) => sameChatRef.current(t.id, current))) {
          return current;
        }
        return defaultThreadId(threadList, channelList, lastOpened);
      });
      setLanded(true);
    },
    [sameChatRef]
  );

  return {
    activeThreadId,
    setActiveThreadId,
    activeThreadIdRef: openIdRef,
    emptyOpens,
    openEmptyComposer,
    ...shared,
    land,
    landed,
  };
}

export type ChatIds = ReturnType<typeof useChatIds>;
