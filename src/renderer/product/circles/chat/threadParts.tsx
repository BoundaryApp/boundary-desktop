import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage,
  type ExternalStoreAdapter,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import { messageRowSelector } from '@boundary/circles/shared';
import { Sheet, SheetConfirmActions } from '../../../components/ui/sheet';
import { useSheetAction } from '../../../components/ui/use-sheet-action';
import { useOwnerDocument } from '../../../components/ui/ownerDocument';
import { Icon } from '../../chat/MessageActions';
import { RunButton } from '../../chat/RunButton';
import { Button } from '../../../components/ui/button';
import { Textarea } from '../../../components/ui/textarea';

/**
 * Pieces a Circle channel and a direct conversation share: the edit box, the delete icon and
 * dialog, the composer's draft and growing box, the runtime, the earlier-messages button, and the
 * row pieces: grouping, time label, Reply icon and waiting for a row to render.
 */

/** Messages from one person this close together share a who-line. */
export const GROUP_MS = 5 * 60_000;
/** A message never loads anything from the network when it renders (Circle chats spec decision 11). */
export const NO_IMAGES = ['img'];
/** How long a message a quote went to stays highlighted (ADR 0053 §7). */
const HIGHLIGHT_MS = 2_000;

export function timeLabel(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * Whether a message shares the who-line of the one before it: same author, same day, within
 * GROUP_MS, and both from the agent or both from the person.
 */
export function isGrouped(
  previous: { author: string; at: number; agent?: unknown } | null | undefined,
  message: { author: string; at: number; agent?: unknown },
): boolean {
  if (!previous) return false;
  const sameDay = new Date(previous.at).toDateString() === new Date(message.at).toDateString();
  return (
    sameDay &&
    previous.author === message.author &&
    Boolean(previous.agent) === Boolean(message.agent) &&
    message.at - previous.at < GROUP_MS
  );
}

export const ReplyIcon = () => (
  <Icon>
    <path d="M6.5 4L3 7.5 6.5 11M3 7.5h6.5A3.5 3.5 0 0 1 13 11v1" />
  </Icon>
);

/**
 * Calls `found` with the element matching `selector` once it exists: now, or when it is added.
 * The runtime renders rows a beat after the messages arrive. Returns a function that stops waiting.
 */
export function whenRow(doc: Document, selector: string, found: (row: Element) => void): () => void {
  const now = doc.querySelector(selector);
  if (now) {
    found(now);
    return () => undefined;
  }
  const observer = new MutationObserver(() => {
    const row = doc.querySelector(selector);
    if (!row) return;
    observer.disconnect();
    found(row);
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

/**
 * Going to a message: `highlight(key)` scrolls to the row with that `refKey` once it is rendered and
 * lights it for two seconds. Calling it again for the same message scrolls again and restarts the time.
 */
export function useHighlight(doc: Document): { highlighted: string | null; highlight: (key: string) => void } {
  // A new object each time, so the same key still re-runs the effect.
  const [target, setTarget] = useState<{ key: string } | null>(null);
  useEffect(() => {
    if (!target) return;
    const stop = whenRow(doc, messageRowSelector(target.key), (row) => row.scrollIntoView({ block: 'center' }));
    const timer = setTimeout(() => setTarget(null), HIGHLIGHT_MS);
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [target, doc]);
  const highlight = useCallback((key: string) => setTarget({ key }), []);
  return { highlighted: target?.key ?? null, highlight };
}

/** The composer grows to this many lines, then scrolls. */
const COMPOSER_LINES = 5;

export const DeleteIcon = () => (
  <Icon>
    <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />
  </Icon>
);

/** The byte countdown shows once this little is left. */
const COUNTDOWN_FROM = 512;

/**
 * The row under a composer's text: who gets the message, the count of bytes its text has left
 * once fewer than 512 are (over the limit, by how much), and Send.
 */
export const ComposerTools: React.FC<{ audience: React.ReactNode; left: number; canSend: boolean; onSend: () => void }> = ({
  audience,
  left,
  canSend,
  onSend,
}) => (
  <div className="wb-circle-tools">
    {audience}
    {left < COUNTDOWN_FROM ? (
      <span className={`wb-chat-bytes${left < 0 ? ' is-over' : ''}`} role="status">
        {left < 0 ? `${(-left).toLocaleString()} bytes over` : `${left.toLocaleString()} bytes left`}
      </span>
    ) : null}
    <RunButton running={false} held={false} canSend={canSend} onSend={onSend} onStop={() => undefined} />
  </div>
);

/**
 * A message's text being edited in place. `problem` blocks saving and says why; `onSave` resolves
 * to an error, or null once saved. Saving unchanged text just closes the box.
 */
export const EditBox: React.FC<{
  initial: string;
  onSave: (text: string) => Promise<string | null>;
  onCancel: () => void;
  problem?: (text: string) => string | null;
}> = ({ initial, onSave, onCancel, problem }) => {
  const [text, setText] = useState(initial);
  const { busy, error, setError, run } = useSheetAction();
  const blocked = problem?.(text) ?? null;
  const save = async () => {
    if (!text.trim() || busy || blocked) return;
    if (text === initial) {
      onCancel();
      return;
    }
    const failed = await run(() => onSave(text));
    if (failed === undefined) return;
    if (failed) setError(failed);
    else onCancel();
  };
  return (
    <div className="wb-circle-edit">
      <Textarea
        className="wb-circle-edit-input min-h-0"
        aria-label="Edit message"
        value={text}
        rows={2}
        autoFocus
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => composerKey(event, onCancel, () => void save())}
      />
      {blocked || error ? (
        <p className="wb-circle-error" role="alert">
          {blocked ?? error}
        </p>
      ) : null}
      <div className="wb-circle-edit-row">
        <span>Esc to cancel · Enter to save</span>
        <Button variant="secondary" block type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" block type="button" disabled={busy || !text.trim() || Boolean(blocked)} onClick={() => void save()}>
          Save
        </Button>
      </div>
    </div>
  );
};

/** The user's own message: in a bubble, unless `plain` (an editor or a card) stands alone. */
export const Bubble: React.FC<{ plain: boolean; gone: boolean; children: React.ReactNode }> = ({ plain, gone, children }) =>
  plain ? <>{children}</> : <div className={`wb-bubble${gone ? ' is-gone' : ''}`}>{children}</div>;

/**
 * Values by conversation that outlive the thread showing them, for this page only: moving
 * between a channel, a direct conversation and a folder unmounts one thread and mounts another,
 * and every view of the same conversation shows the same value.
 */
/** Every mounted view of a store, so a channel open in the panel and the Circles screen shows one draft. */
const storeListeners = new WeakMap<Map<string, unknown>, Set<() => void>>();

export function useRemembered<T>(store: Map<string, T>): [Record<string, T>, (key: string, value: T | undefined) => void] {
  const [values, setValues] = useState<Record<string, T>>(() => Object.fromEntries(store));
  useEffect(() => {
    const key = store as Map<string, unknown>;
    const listeners = storeListeners.get(key) ?? new Set<() => void>();
    storeListeners.set(key, listeners);
    const listener = (): void => setValues(Object.fromEntries(store));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [store]);
  const set = (key: string, value: T | undefined): void => {
    if (value === undefined) store.delete(key);
    else store.set(key, value);
    for (const listener of [...(storeListeners.get(store as Map<string, unknown>) ?? [])]) listener();
  };
  return [values, set];
}

const rememberedStores: Map<string, unknown>[] = [];

/** A store for `useRemembered`, emptied by `resetRememberedForTests`. */
export function rememberedStore<T>(): Map<string, T> {
  const store = new Map<string, T>();
  rememberedStores.push(store as Map<string, unknown>);
  return store;
}

/** For tests: forget remembered drafts and reply targets. */
export function resetRememberedForTests(): void {
  for (const store of rememberedStores) store.clear();
}

const drafts = rememberedStore<string>();

/** How many channels and direct conversations hold an unsent draft. */
export function circleDraftCount(): number {
  return drafts.size;
}

/**
 * A composer's draft for each conversation, kept while the user moves between them, with a box
 * that grows with the text up to five lines, then scrolls.
 */
export function useComposerDraft(draftKey: string) {
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const [saved, save] = useRemembered(drafts);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = saved[draftKey] ?? '';
  const setText = (value: string): void => save(draftKey, value || undefined);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const style = (box.ownerDocument.defaultView ?? window).getComputedStyle(box);
    const line = parseFloat(style.lineHeight) || 20;
    const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    box.style.height = 'auto';
    box.style.height = `${Math.min(box.scrollHeight, line * COMPOSER_LINES + padding)}px`;
  }, [text]);
  return { boxRef, text, setText, sending, setSending, error, setError };
}

/** An assistant-ui runtime over messages from props, where a new message is plain text to send. */
export function useTextRuntime<T>(messages: T[], convert: (message: T) => ThreadMessageLike, send: (text: string) => Promise<string | null>) {
  const adapter = {
    messages,
    convertMessage: convert,
    isRunning: false,
    onNew: async (message: AppendMessage) => {
      const text = message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
      const failed = await send(text);
      if (failed) throw new Error(failed);
    },
  };
  // The adapter's type is conditional on T, which TypeScript can't settle while T is generic;
  // the two callers' message types aren't assistant-ui messages, so the converter form applies.
  return useExternalStoreRuntime<T>(adapter as unknown as ExternalStoreAdapter<T>);
}

/**
 * The scrolling log: Show earlier messages when there are more, `empty` while a loaded
 * conversation has no messages, then the messages.
 */
export const ThreadLog: React.FC<{
  more: boolean;
  onLoadOlder: () => Promise<void>;
  /** Shown once loading is done and nothing came back. */
  empty: React.ReactNode | null;
  children: React.ReactNode;
}> = ({ more, onLoadOlder, empty, children }) => (
  <ThreadPrimitive.Viewport className="wb-log wb-circle-log" role="log" aria-label="Messages">
    {more ? (
      <Button variant="secondary" block type="button" className="wb-circle-older" onClick={() => void onLoadOlder()}>
        Show earlier messages
      </Button>
    ) : null}
    {empty ? <div className="wb-circle-empty">{empty}</div> : null}
    {children}
  </ThreadPrimitive.Viewport>
);

/** The dialog that asks before a message is deleted. */
export const DeleteSheet: React.FC<{
  open: boolean;
  busy: boolean;
  title: string;
  titleId: string;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
  children: React.ReactNode;
}> = ({ open, busy, title, titleId, error, onClose, onConfirm, children }) => (
  <Sheet
    open={open}
    onClose={onClose}
    busy={busy}
    titleId={titleId}
    title={title}
    error={error}
    actions={
      <SheetConfirmActions busy={busy} tone="danger" confirmLabel={busy ? 'Deleting…' : 'Delete'} onCancel={onClose} onConfirm={onConfirm} />
    }
  >
    <p className="wb-sheet-help">{children}</p>
  </Sheet>
);

/**
 * Mark `newest` read while the window has focus, and again when focus returns. Read only with
 * focus, as main stays silent only then (ADR 0051 §5): a message marked read in a visible but
 * unfocused window would be dropped from its notification. `again` re-marks when it changes.
 */
export function useReadWhileFocused<T>(newest: T | undefined, markRead: (message: T) => void, again?: unknown): void {
  const doc = useOwnerDocument();
  useEffect(() => {
    if (!newest) return;
    const win = doc.defaultView ?? window;
    if (doc.hasFocus()) markRead(newest);
    const onFocus = (): void => markRead(newest);
    win.addEventListener('focus', onFocus);
    return () => win.removeEventListener('focus', onFocus);
  }, [newest, markRead, again, doc]);
}

/**
 * The composer's keys: Escape cancels a reply when `cancel` is given, and Enter without Shift
 * sends, unless an input method is composing.
 */
export function composerKey(event: React.KeyboardEvent<HTMLTextAreaElement>, cancel: (() => void) | null, send: () => void): void {
  if (event.key === 'Escape' && cancel) {
    // Claimed, so a surface around the thread (the desktop panel) doesn't close too.
    event.preventDefault();
    cancel();
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
    event.preventDefault();
    send();
  }
}
