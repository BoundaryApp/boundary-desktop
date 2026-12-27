import { type Dispatch, type SetStateAction, useCallback, useRef, useState } from 'react';
import { type CircleMessageRef, type CirclesResult, withOlder } from '@boundary/circles/shared';

/**
 * Keeps one conversation's state apart from the next one's in a hook that is reused across them.
 * `key` names the conversation asked for.
 */
export function useConversationScope(key: string) {
  const [shownKey, setShownKey] = useState(key);
  // Counts openings, so an answer can tell that its own is over, even back in the same conversation.
  const openings = useRef(0);

  /** Call from the effect that opens `key`, as it resets the state. */
  const opened = useCallback((): void => {
    openings.current++;
    setShownKey(key);
  }, [key]);

  /**
   * Puts an older page before the loaded messages. Dropped when another conversation opened, or
   * this one opened afresh, while the page was read: it no longer joins up.
   */
  const addOlder = useCallback(
    async <T extends CircleMessageRef>(
      page: Promise<CirclesResult<{ messages: T[]; more: boolean }>>,
      state: {
        setMessages: Dispatch<SetStateAction<T[]>>;
        setMore: (more: boolean) => void;
        setError: (error: string) => void;
      }
    ): Promise<void> => {
      const asked = openings.current;
      const result = await page;
      if (openings.current !== asked) return;
      if (result.success === false) {
        state.setError(result.error);
        return;
      }
      state.setMessages((loaded) => withOlder(loaded, result.messages));
      state.setMore(result.more);
    },
    []
  );

  return {
    /**
     * Whether the state is `key`'s. Until the first effect for a new conversation runs, the old
     * one's messages are still in state and must not show, or be marked read, under the new name.
     */
    current: shownKey === key,
    opened,
    addOlder,
  };
}
