import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SameChat } from './chatIdentity';
import type {
  HermesChatContextBreakdown,
  HermesChatPhase,
  HermesChatPhaseEvent,
  HermesChatTurnStats,
  HermesChatUsageSnapshot,
  HermesHistoryWindow,
} from '../../../shared/types/hermesChat';
import { formatTurnStatsLine, type ProjectMountPaths } from '../../../shared/hermesToolPaths';
import { isOwnedRunningTurn, useRunningTurns } from './runningTurns';
import type { CodingProgressEvent } from '../../../shared/types/codingProgress';
import { useCodingTasks } from './codingProgress';
import { clearSetupOffer, recordSetupOffer, setupOfferKind } from './setupOffers';
import { withContextFiles, withToolEvent, type ToolCardState } from './ToolCards';
import { useOnChatSwitch } from './useOnChatSwitch';


/** The chat's context breakdown, or null when it can't be read (a failure draws nothing). */
async function loadBreakdown(sessionId: string): Promise<HermesChatContextBreakdown | null> {
  try {
    const result = await window.electronAPI.hermesChat.getContextBreakdown({ sessionId });
    return result.success ? (result.breakdown ?? null) : null;
  } catch {
    return null;
  }
}

export interface LiveTurn {
  phaseEvent: HermesChatPhaseEvent | null;
  phase: HermesChatPhase;
  /** Held, preparing, restarting, running a tool or generating. */
  livePhase: boolean;
  usage: HermesChatUsageSnapshot | null;
  /** The cards to draw now: the live turn's, while it runs past preparing. */
  visibleToolCards: ToolCardState[];
  toggleToolCard: (toolId: string) => void;
  /** The live turn's coding tasks, kept apart from the cards, which a chat switch or `preparing` clears. */
  codingTasks: CodingProgressEvent[];
  /** The finished turn's token stats, up to four rows. */
  statsRows: ReturnType<typeof formatTurnStatsLine>;
  /** The agent speaking in the live turn (rooms), or null. */
  liveSpeakerSlug: string | null;
  /** The DM's context horizon as the stack reports it (CR 0002 R2). */
  historyWindow: HermesHistoryWindow | null;
  /** What fills the context window now, for the meter split. */
  contextCategories: HermesChatContextBreakdown['categories'] | null;
}

/**
 * The open chat's live turn: phase, tool cards, stats and speaker. Events arrive for every
 * running turn; this keeps the open chat's own (another chat's "Preparing…" here would look
 * like the reply is coming to this chat).
 */
export function useLiveTurn({
  sessionId,
  sameChat,
  containerPath,
  isDm,
  hasMessages,
}: {
  sessionId: string | null;
  sameChat: SameChat;
  containerPath: ProjectMountPaths;
  isDm: boolean;
  hasMessages: boolean;
}): LiveTurn {
  const [phaseEvent, setPhaseEvent] = useState<HermesChatPhaseEvent | null>(null);
  const [usage, setUsage] = useState<HermesChatUsageSnapshot | null>(null);
  const [toolCards, setToolCards] = useState<ToolCardState[]>([]);
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const [turnStats, setTurnStats] = useState<HermesChatTurnStats | null>(null);
  const [liveSpeakerSlug, setLiveSpeakerSlug] = useState<string | null>(null);
  const [historyWindow, setHistoryWindow] = useState<HermesHistoryWindow | null>(null);
  const [contextCategories, setContextCategories] = useState<
    HermesChatContextBreakdown['categories'] | null
  >(null);

  const runningTurns = useRunningTurns();
  const isThisChatsTurn = useRef<(event: { requestId: string; sessionId?: string }) => boolean>(
    () => false
  );
  // Turns already accepted for this chat; events of one turn arrive faster than renders.
  const acceptedTurnsRef = useRef(new Set<string>());
  isThisChatsTurn.current = (event: { requestId: string; sessionId?: string }) => {
    if (acceptedTurnsRef.current.has(event.requestId) || event.requestId === activeRequestId) {
      return true;
    }
    const turn = runningTurns.find((t) => t.requestId === event.requestId);
    const mine = !sessionId
      ? isOwnedRunningTurn(event.requestId)
      : Boolean(
          (event.sessionId && sameChat(event.sessionId, sessionId)) ||
            turn?.sessionIds.some((id) => sameChat(id, sessionId))
        );
    if (mine) acceptedTurnsRef.current.add(event.requestId);
    return mine;
  };
  // The listeners below are set up once, so they read the chat from here.
  const chatIdRef = useRef(sessionId);
  chatIdRef.current = sessionId;
  const sameChatRef = useRef(sameChat);
  sameChatRef.current = sameChat;

  // Chat switches seen so far, adoption of a real id not counted (see useOnChatSwitch).
  const switchesRef = useRef(0);

  /**
   * Loads `chatId`'s breakdown and hands it to `apply` only if that chat is still the one shown
   * when the answer arrives. The thread stays mounted across chat switches, so a late answer
   * would otherwise land in the chat the user moved to. A new chat with no id yet is still
   * shown if no switch happened while the request was out.
   */
  const refreshBreakdown = useCallback(
    async (chatId: string, apply: (breakdown: HermesChatContextBreakdown) => void) => {
      const switches = switchesRef.current;
      const breakdown = await loadBreakdown(chatId);
      if (!breakdown) return;
      const open = chatIdRef.current;
      const stillShown = open ? sameChatRef.current(chatId, open) : switches === switchesRef.current;
      if (stillShown) apply(breakdown);
    },
    []
  );

  /** The horizon and the meter's context figures, on open and after a turn. */
  const applyContext = useCallback((breakdown: HermesChatContextBreakdown) => {
    setHistoryWindow(breakdown.history ?? null);
    setContextCategories(breakdown.categories ?? null);
    setUsage((prev) => ({
      ...prev,
      contextUsed: breakdown.contextUsed,
      contextMax: breakdown.contextMax,
      contextPercent: breakdown.contextPercent,
      contextEstimated: breakdown.contextEstimated,
    }));
  }, []);

  /** After a turn: the context, and context files on finished cards. */
  const applyBreakdown = useCallback(
    (breakdown: HermesChatContextBreakdown) => {
      applyContext(breakdown);
      // Finished cards with no paths take the context files. They show again if the
      // model restarts for an inference switch, which keeps the live turn's cards.
      const rawFilePaths = (breakdown.contextFiles ?? []).map((f) => f.path).filter(Boolean);
      setToolCards((prev) => withContextFiles(prev, rawFilePaths, containerPath));
    },
    [applyContext, containerPath]
  );

  // Refreshed on open and after each turn; nothing is drawn without a reported cut.
  useEffect(() => {
    setHistoryWindow(null);
    setContextCategories(null);
    if (!isDm || !sessionId || !hasMessages) return undefined;
    let live = true;
    void refreshBreakdown(sessionId, (breakdown) => {
      if (live) applyContext(breakdown);
    });
    return () => {
      live = false;
    };
  }, [isDm, sessionId, hasMessages, refreshBreakdown, applyContext]);

  useEffect(() => {
    const unsubPhase = window.electronAPI.hermesChat.onChatPhase((event) => {
      if (!isThisChatsTurn.current(event)) return;
      setPhaseEvent(event);
      if (event.usage) {
        setUsage(event.usage);
      }
      if (
        event.phase === 'held' ||
        event.phase === 'preparing' ||
        event.phase === 'tool' ||
        event.phase === 'generating'
      ) {
        setActiveRequestId(event.requestId);
        if (event.phase === 'preparing' || event.phase === 'held') {
          setToolCards([]);
          setTurnStats(null);
          const chatId = event.sessionId ?? chatIdRef.current;
          if (chatId) clearSetupOffer(chatId, sameChatRef.current);
        }
      }
      if (event.phase === 'done' && event.sessionId) {
        void refreshBreakdown(event.sessionId, applyBreakdown);
      }
    });

    const unsubTool = window.electronAPI.hermesChat.onChatTool((event) => {
      if (!isThisChatsTurn.current(event)) return;
      setActiveRequestId(event.requestId);
      const offerKind = setupOfferKind(event);
      const offerChat = event.sessionId ?? chatIdRef.current;
      if (offerKind && offerChat) {
        recordSetupOffer({ chatId: offerChat, requestId: event.requestId, kind: offerKind }, sameChatRef.current);
      }
      setToolCards((prev) => withToolEvent(prev, event, containerPath));
    });

    const unsubStats = window.electronAPI.hermesChat.onChatTurnStats((event) => {
      if (!isThisChatsTurn.current(event)) return;
      setTurnStats(event);
    });

    return () => {
      unsubPhase();
      unsubTool();
      unsubStats();
    };
  }, [containerPath, refreshBreakdown, applyBreakdown]);

  useOnChatSwitch(sessionId, sameChat, () => {
    switchesRef.current += 1;
    acceptedTurnsRef.current = new Set();
    setPhaseEvent(null);
    // The meter shows the open chat's figures; a DM refills them from its breakdown on open.
    setUsage(null);
    setToolCards([]);
    setTurnStats(null);
    setActiveRequestId(null);
    setLiveSpeakerSlug(null);
  });

  useEffect(() => {
    const unsub = window.electronAPI.hermesChat.onChatSpeaker((event) => {
      if (activeRequestId && event.requestId !== activeRequestId) return;
      if (!isThisChatsTurn.current(event)) return;
      setLiveSpeakerSlug(event.agentSlug);
      setActiveRequestId(event.requestId);
    });
    return () => unsub();
  }, [activeRequestId]);

  const codingTasks = useCodingTasks().filter((task) => isThisChatsTurn.current(task));

  const phase: HermesChatPhase = phaseEvent?.phase ?? 'idle';
  const livePhase =
    phase === 'held' ||
    phase === 'preparing' ||
    phase === 'restarting' ||
    phase === 'tool' ||
    phase === 'generating';

  const visibleToolCards = useMemo(() => {
    if (!livePhase || phase === 'preparing' || phase === 'held') return [];
    return activeRequestId ? toolCards.filter((c) => c.requestId === activeRequestId) : toolCards;
  }, [toolCards, activeRequestId, livePhase, phase]);

  const statsRows = useMemo(
    () =>
      phase === 'done' && turnStats
        ? formatTurnStatsLine({
            prompt: turnStats.prompt,
            generated: turnStats.generated,
            visible: turnStats.visible,
            ttftSec: turnStats.ttftSec,
          }).slice(0, 4)
        : [],
    [turnStats, phase]
  );

  const toggleToolCard = useCallback((toolId: string) => {
    setToolCards((prev) =>
      prev.map((c) => (c.toolId === toolId ? { ...c, collapsed: !c.collapsed } : c))
    );
  }, []);

  return {
    phaseEvent,
    phase,
    livePhase,
    usage,
    visibleToolCards,
    toggleToolCard,
    codingTasks,
    statsRows,
    liveSpeakerSlug,
    historyWindow,
    contextCategories,
  };
}
