import React, { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import { useAssistantStackLifecycle } from './assistantStack';

/** A drop shorter than this never shows, so a reconnect that works at once doesn't flash. */
const STACK_LINK_CALLOUT_DELAY_MS = 5000;

/**
 * Why the last attempt failed, in plain words. Only reasons that keep reconnecting reach here;
 * the rest stop the loop and show on the start-up screen. Worded after stackHostSelection.ts.
 */
function reasonLine(reason: string | null): string {
  switch (reason) {
    case 'connect_failed':
      return 'That computer isn’t answering. It may be asleep, or on another network.';
    case 'listener_not_found':
      return 'No listener answers to its key. On a Mac the listener runs only while someone is logged in.';
    case 'listener_unreachable':
      return 'The listener answered, but no direct path to it opened yet.';
    case 'host_failed':
      return 'The container engine there isn’t running. On a Mac it starts when someone logs in.';
    default:
      return 'The connection dropped. Chat comes back once it reconnects.';
  }
}

/**
 * The ready shell's notice while the connection to a stack on another computer is down, with
 * **Try now**. Shows once the drop has lasted {@link STACK_LINK_CALLOUT_DELAY_MS}.
 */
export const StackLinkCallout: React.FC = () => {
  const link = useAssistantStackLifecycle().link;
  const since = link?.since;
  const [, setShownAt] = useState(0);
  useEffect(() => {
    if (since === undefined) return;
    const wait = since + STACK_LINK_CALLOUT_DELAY_MS - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(() => setShownAt(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [since]);
  if (!link || Date.now() - link.since < STACK_LINK_CALLOUT_DELAY_MS) return null;
  return (
    <section className="wb-addon-alert" role="alert" aria-labelledby="stack-link-alert">
      <div className="wb-addon-alert-head">
        <h3 id="stack-link-alert">{`Reconnecting to the agent stack on ${link.host}…`}</h3>
      </div>
      <p>{reasonLine(link.reason)}</p>
      <div className="wb-callout-actions">
        <Button type="button" size="sm" onClick={() => void window.electronAPI.assistantStack.reconnectNow()}>
          Try now
        </Button>
      </div>
    </section>
  );
};
