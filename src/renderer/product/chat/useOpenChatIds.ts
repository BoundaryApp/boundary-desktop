import { useCallback, useRef, useState } from 'react';
import type { SameChat } from './chatIdentity';
import type { SentElsewhere } from './HermesChatRuntimeProvider';
import type { HermesChatThreadSummary, HermesLastOpened } from '../../../shared/types/hermesChat';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import { newestFirst } from '../../../shared/utils/sort';


/**
 * Where the screen lands: the last-opened conversation, else the newest Hermes chat, else an
 * empty Hermes composer (null). Never Recent (ADR 0007, kept by 0023).
 */
export function defaultThreadId(
  threadList: HermesChatThreadSummary[],
  channelList: ChannelRecord[],
  lastOpened: HermesLastOpened | null | undefined
): string | null {
  if (lastOpened?.kind === 'channel') {
    const ch = channelList.find((c) => c.id === lastOpened.id);
    if (ch) return ch.sessionId;
  } else if (lastOpened && threadList.some((t) => t.id === lastOpened.id)) {
    return lastOpened.id;
  }
  const newest = threadList.filter((t) => t.kind === 'hermes').sort(newestFirst)[0];
  return newest?.id ?? null;
}

/** Where a screen keeps the id of the chat it has open. */
export interface OpenChatSource {
  id: string | null;
  set: (id: string | null) => void;
  /**
   * Which id the source keeps once the open chat runs under another. `runtime`: the id Hermes
   * runs it under (the main screen, which renames the list row to match). `listed`: the id chat
   * lists show for it (the agent panel, which stores it across launches); the runtime id is
   * then held here and handed out as `openId`.
   */
  keeps: 'runtime' | 'listed';
}

/**
 * The open chat's runtime id, the ids it has run under, and its Tools switch.
 *
 * Opening a chat resolves its stored id to a runtime id, but a chat-list refresh brings the
 * stored id back. The aliases remember which stored id each runtime id stands for, so the
 * open chat is still found, along with its branch record, draft and toast.
 */
export function useOpenChatIds(source: OpenChatSource, initialAliases: Record<string, string> = {}) {
  const sourceRef = useRef(source);
  sourceRef.current = source;
  // A `listed` source's open chat, and the runtime id it was last adopted under.
  const [running, setRunning] = useState<{ listed: string; id: string } | null>(null);
  const openId = running && running.listed === source.id ? running.id : source.id;
  // List refreshes are stable callbacks; they read the open id and aliases through refs.
  const openIdRef = useRef<string | null>(null);
  // Goes up each time another chat is opened. An adopted id is in `openIdRef` before the render
  // that shows it, so a different id there means a switch.
  const openingRef = useRef(0);
  if (openIdRef.current !== openId) openingRef.current += 1;
  openIdRef.current = openId;
  const [idAliases, setIdAliases] = useState<Record<string, string>>(initialAliases);
  const sameChat = useCallback<SameChat>(
    (a, b) => Boolean(a && b && (a === b || (idAliases[a] ?? a) === (idAliases[b] ?? b))),
    [idAliases]
  );
  const sameChatRef = useRef(sameChat);
  sameChatRef.current = sameChat;

  // The composer's Tools switch, per chat: the chats it is off in, by stored id. '' is the
  // empty composer, whose setting carries over to the chat its first send starts.
  const [toolsOff, setToolsOff] = useState<Record<string, true>>({});
  const toolsKey = openId ? (idAliases[openId] ?? openId) : '';
  const toolsEnabled = !toolsOff[toolsKey];
  const setToolsEnabled = useCallback(
    (enabled: boolean) =>
      setToolsOff((prev) => {
        if (enabled === !prev[toolsKey]) return prev;
        const next = { ...prev };
        if (enabled) delete next[toolsKey];
        else next[toolsKey] = true;
        return next;
      }),
    [toolsKey]
  );

  /**
   * The open chat now runs under `resolvedId`. Records the alias and calls `rename` with the
   * id it was open under, so the caller can rename that list row. `storedId` is the id lists
   * will bring back for it, which is new when a send had to start another session.
   * With `elsewhere`, the ids belong to that chat instead and the open one stays as it is.
   */
  const adoptResolvedId = useCallback(
    (
      resolvedId: string,
      rename: (from: string, to: string) => void,
      storedId?: string,
      elsewhere?: SentElsewhere
    ) => {
      // Read once and set outside an updater: React may run an updater twice.
      const current = elsewhere ? elsewhere.from : openIdRef.current;
      const { id: held, set, keeps } = sourceRef.current;
      if (!current) {
        setToolsOff((prev) => {
          if (!prev['']) return prev;
          // Another empty composer may be open and showing its own.
          if (elsewhere) return { ...prev, [resolvedId]: true };
          const { ['']: _empty, ...rest } = prev;
          return { ...rest, [resolvedId]: true };
        });
      } else if (current !== resolvedId) {
        rename(current, resolvedId);
      }
      setIdAliases((prev) => {
        const root = current ? (prev[current] ?? current) : resolvedId;
        const added = [resolvedId, storedId].filter(
          (id): id is string => Boolean(id) && id !== root && prev[id!] !== root
        );
        if (added.length === 0) return prev;
        return { ...prev, ...Object.fromEntries(added.map((id) => [id, root])) };
      });
      if (elsewhere) return;
      openIdRef.current = resolvedId;
      if (keeps === 'listed') {
        const listed = storedId ?? held ?? resolvedId;
        setRunning({ listed, id: resolvedId });
        set(listed);
      } else {
        set(resolvedId);
      }
    },
    []
  );

  return {
    openId,
    openIdRef,
    openingRef,
    idAliases,
    sameChat,
    sameChatRef,
    adoptResolvedId,
    toolsEnabled,
    setToolsEnabled,
  };
}
