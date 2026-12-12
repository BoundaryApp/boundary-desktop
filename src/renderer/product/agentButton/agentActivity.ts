import { useCallback, useEffect, useRef, useState } from 'react';
import { type HermesRunningTurn } from '../../../shared/types/hermesChat';
import { BUILTIN_ASSISTANT_SLUG } from '../../../shared/types/hermesAgentTypes';
import { useRunningTurns } from '../chat/runningTurns';

const isBuiltin = (slug: string | null): boolean => slug === null || slug === BUILTIN_ASSISTANT_SLUG;

/**
 * Whether a turn with the built-in agent is running, and whether one ended while nobody was
 * looking (spec decision 2): away from Chat (`hidden` is true on Chat) and not in the chat the
 * agent window shows (`showing`). The dot belongs to the chats it ended in, so `seen` clears
 * only that chat's replies and `clear` clears them all.
 */
export function useAgentActivity(
  hidden: boolean,
  showing: string | null = null
): { running: boolean; replied: boolean; clear: () => void; seen: (chatId: string) => void } {
  const turns = useRunningTurns().filter((turn) => isBuiltin(turn.agentSlug));
  // Each entry is every id the chat a reply ended in goes by.
  const [repliedIn, setRepliedIn] = useState<string[][]>([]);
  const previous = useRef<HermesRunningTurn[]>(turns);
  const looking = useRef({ hidden, showing });
  looking.current = { hidden, showing };
  const key = turns.map((turn) => turn.requestId).join(',');
  useEffect(() => {
    const now = key ? key.split(',') : [];
    const ended = previous.current.filter((turn) => !now.includes(turn.requestId));
    previous.current = turns;
    const { hidden: inView, showing: open } = looking.current;
    if (inView) return;
    const unseen = ended.filter((turn) => !(open && turn.sessionIds.includes(open)));
    if (unseen.length) setRepliedIn((was) => [...was, ...unseen.map((turn) => turn.sessionIds)]);
    // `turns` is a new array each render; the key says when it changed.
  }, [key]);
  // On Chat the reply is in view.
  useEffect(() => {
    if (hidden) setRepliedIn([]);
  }, [hidden]);
  const clear = useCallback(() => setRepliedIn([]), []);
  const seen = useCallback((chatId: string) => {
    setRepliedIn((was) => {
      const left = was.filter((ids) => !ids.includes(chatId));
      return left.length === was.length ? was : left;
    });
  }, []);
  return { running: turns.length > 0, replied: repliedIn.length > 0, clear, seen };
}
