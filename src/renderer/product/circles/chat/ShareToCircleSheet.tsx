import React, { useEffect, useMemo, useState } from 'react';
import {
  GENERAL_CHANNEL_ID,
  generalChannel,
  MAX_MESSAGE_TEXT_BYTES,
  messageTextBytes,
  type CircleChannel,
  type CircleSnapshot,
} from '@boundary/circles/shared';
import { Sheet, SheetConfirmActions } from '../../../components/ui/sheet';
import { NativeSelect } from '../../../components/ui/native-select';
import { Textarea } from '../../../components/ui/textarea';
import { useAction } from '../useCircles';
import './circleChat.css';
import { THIS_HOST } from '../../thisHost';

/** What a Hermes chat message offers to share: its text, who wrote it and, for a reply, the model. */
export interface CircleShareDraft {
  text: string;
  role: 'user' | 'assistant';
  model?: string;
}

/** Where a share went, for the toast's Open. */
export interface CircleShareTarget {
  circleKey: string;
  circleName: string;
  channel: string;
  channelName: string;
}

const LAST_KEY = 'boundary:circle-share-last';
/** When the sheet starts showing how much of the message limit is left. */
const SHOW_LEFT_BYTES = 10 * 1024;

function readLast(): { key: string; channel: string } | null {
  try {
    const last = JSON.parse(window.localStorage.getItem(LAST_KEY) ?? 'null') as { key?: unknown; channel?: unknown } | null;
    return typeof last?.key === 'string' && typeof last.channel === 'string' ? { key: last.key, channel: last.channel } : null;
  } catch {
    return null;
  }
}

function saveLast(key: string, channel: string): void {
  try {
    window.localStorage.setItem(LAST_KEY, JSON.stringify({ key, channel }));
  } catch {
    // The picker starts on the first Circle next time.
  }
}

/**
 * Share one Hermes chat message to a Circle channel (Circle chats spec decision 14). Only the
 * text in the box is posted, and only when the user presses Share.
 */
export const ShareToCircleSheet: React.FC<{
  draft: CircleShareDraft | null;
  circles: CircleSnapshot[];
  /** Each Circle's channels, by key. */
  channels: Record<string, CircleChannel[]>;
  onClose: () => void;
  onShared: (target: CircleShareTarget) => void;
}> = ({ draft, circles, channels, onClose, onShared }) => {
  const writable = useMemo(() => circles.filter((circle) => circle.writable && !circle.needsUpdate), [circles]);
  /** Where the share goes; null until this draft has started on a Circle. */
  const [place, setPlace] = useState<{ circleKey: string; channel: string } | null>(null);
  const [text, setText] = useState('');
  const { busy, error, run, setError } = useAction();

  // Each open starts from the message's text and the last place shared to.
  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    setPlace(null);
    setError(null);
  }, [draft]);

  // Once per draft, when there is a Circle to start on: `writable` changes with every Circles
  // update, and only the user moves a share after that.
  useEffect(() => {
    if (!draft || place || writable.length === 0) return;
    const last = readLast();
    const start = writable.find((circle) => circle.key === last?.key) ?? writable[0];
    setPlace({ circleKey: start.key, channel: last?.key === start.key ? last.channel : GENERAL_CHANNEL_ID });
  }, [draft, place, writable]);

  // Null when the place can't take the share now. The user then chooses again; it never moves by itself.
  const circle = writable.find((item) => item.key === place?.circleKey) ?? null;
  const loadedChannels = circle ? channels[circle.key] : undefined;
  const channelList = loadedChannels?.length ? loadedChannels : [generalChannel()];
  const chosen = (circle && channelList.find((item) => item.id === place?.channel)) || null;
  const bytes = messageTextBytes(text);
  const tooLong = bytes > MAX_MESSAGE_TEXT_BYTES;
  const from =
    draft?.role === 'assistant' && draft.model ? `Shared from a chat · reply from ${draft.model}` : 'Shared from a chat';

  const share = async () => {
    if (!draft || !circle || !chosen || busy || !text.trim() || tooLong) return;
    const shared = { role: draft.role, ...(draft.role === 'assistant' && draft.model ? { model: draft.model } : {}) };
    const result = await run(() => window.electronAPI.circles.chatPost({ key: circle.key, channel: chosen.id, text, shared }));
    if (!result || result.success === false) return;
    saveLast(circle.key, chosen.id);
    onShared({ circleKey: circle.key, circleName: circle.name, channel: chosen.id, channelName: chosen.name });
  };

  return (
    <Sheet
      open={draft !== null}
      onClose={onClose}
      busy={busy}
      titleId="circle-share"
      title="Share to Circle"
      error={error}
      actions={
        <SheetConfirmActions
          busy={busy}
          confirmLabel={busy ? 'Sharing…' : 'Share'}
          confirmDisabled={!circle || !chosen || !text.trim() || tooLong}
          onCancel={onClose}
          onConfirm={() => void share()}
        />
      }
    >
      {writable.length === 0 ? (
        <p className="wb-sheet-help">None of your Circles can take messages from {THIS_HOST} yet.</p>
      ) : (
        <div className="wb-circle-share">
          <div className="wb-circle-share-pick">
            <label>
              <span>Circle</span>
              <NativeSelect
                value={circle?.key ?? ''}
                onChange={(event) => setPlace({ circleKey: event.target.value, channel: GENERAL_CHANNEL_ID })}
              >
                {circle ? null : (
                  <option value="" disabled>
                    Choose a Circle
                  </option>
                )}
                {writable.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label>
              <span>Channel</span>
              <NativeSelect
                value={chosen?.id ?? ''}
                disabled={!circle}
                onChange={(event) => circle && setPlace({ circleKey: circle.key, channel: event.target.value })}
              >
                {chosen ? null : (
                  <option value="" disabled>
                    {circle && !loadedChannels ? 'Loading channels…' : 'Choose a channel'}
                  </option>
                )}
                {channelList.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
          </div>
          <Textarea aria-label="Text to share" rows={8} value={text} onChange={(event) => setText(event.target.value)} />
          {bytes > SHOW_LEFT_BYTES ? (
            <p className={`wb-circle-share-left${tooLong ? ' is-over' : ''}`}>
              {tooLong
                ? `Too long by ${Math.ceil((bytes - MAX_MESSAGE_TEXT_BYTES) / 1024)} KB.`
                : `${Math.floor((MAX_MESSAGE_TEXT_BYTES - bytes) / 1024)} KB left.`}
            </p>
          ) : null}
          <p className="wb-circle-share-from">Shows as: {from}</p>
          <p className="wb-sheet-help">Everyone in this Circle gets a copy that you can’t take back.</p>
        </div>
      )}
    </Sheet>
  );
};
