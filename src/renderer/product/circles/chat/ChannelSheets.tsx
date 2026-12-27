import React, { useEffect, useState } from 'react';
import { MAX_CHANNEL_NAME, type CircleChannel } from '@boundary/circles/shared';
import { Field } from '../../../components/ui/field';
import { Sheet, SheetConfirmActions } from '../../../components/ui/sheet';
import { CircleFormSheet } from './CircleFormSheet';
import { Input } from '../../../components/ui/input';
import { useAction } from '../useCircles';

/** Which channel sheet is open: adding one, renaming one, or removing one. */
export type ChannelSheet = { kind: 'add' } | { kind: 'rename'; channel: CircleChannel } | { kind: 'remove'; channel: CircleChannel };

const api = () => window.electronAPI.circles;

/**
 * An admin's channel sheets (Circle chats spec phase 5). Channels are Circle records, so a
 * change shows on members' Macs once it replicates. `onAdded` opens a new channel.
 */
export const ChannelSheets: React.FC<{
  circleKey: string;
  circleName: string;
  sheet: ChannelSheet | null;
  onClose: () => void;
  onAdded: (channelId: string) => void;
}> = ({ circleKey, circleName, sheet, onClose, onAdded }) => {
  const [name, setName] = useState('');
  const { busy, error, run, setError } = useAction();
  useEffect(() => {
    setName(sheet?.kind === 'rename' ? sheet.channel.name : '');
    setError(null);
  }, [sheet]);

  const submit = async () => {
    if (!sheet || busy) return;
    if (sheet.kind === 'add') {
      const result = await run(() => api().chatAddChannel({ key: circleKey, name }));
      // `=== false`, not `!`: without strictNullChecks only the literal compare narrows.
      if (!result || result.success === false) return;
      onClose();
      onAdded(result.id);
      return;
    }
    const result = await run(() =>
      sheet.kind === 'rename'
        ? api().chatRenameChannel({ key: circleKey, channel: sheet.channel.id, name })
        : api().chatRemoveChannel({ key: circleKey, channel: sheet.channel.id })
    );
    if (result && result.success !== false) onClose();
  };

  if (sheet?.kind === 'remove') {
    return (
      <Sheet
        open
        onClose={onClose}
        busy={busy}
        titleId="circle-remove-channel"
        title={`Remove ${sheet.channel.name}?`}
        error={error}
        actions={
          <SheetConfirmActions
            busy={busy}
            tone="danger"
            confirmLabel={busy ? 'Removing…' : 'Remove'}
            onCancel={onClose}
            onConfirm={() => void submit()}
          />
        }
      >
        <p className="wb-sheet-help">
          It’s hidden for everyone in {circleName}. Its messages stay in the Circle’s history on every member’s Mac.
        </p>
      </Sheet>
    );
  }

  const adding = sheet?.kind === 'add';
  return (
    <CircleFormSheet
      open={sheet !== null}
      onClose={onClose}
      busy={busy}
      titleId="circle-channel-name"
      title={adding ? 'Add a channel' : 'Rename channel'}
      error={error}
      submitLabel={adding ? (busy ? 'Adding…' : 'Add') : busy ? 'Renaming…' : 'Rename'}
      canSubmit={Boolean(name.trim())}
      onSubmit={() => void submit()}
    >
      <Field
        label="Name"
        htmlFor="circle-channel-name-input"
        hint={adding ? `Everyone in ${circleName} can read it.` : 'Everyone sees the new name.'}
      >
        <Input
          id="circle-channel-name-input"
          value={name}
          maxLength={MAX_CHANNEL_NAME}
          autoFocus
          placeholder="Channel name"
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
    </CircleFormSheet>
  );
};
