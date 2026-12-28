import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { poolBridge } from '../../../__tests__/confidentialFixtures';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import type { WritingVoiceSampleCheck } from '../../../../shared/types/writingVoices';
import { NewWritingVoiceSheet } from '../NewWritingVoiceSheet';

const summary = {
  files: [{ label: 'a.md', source: { kind: 'file' as const, path: '/a.md' }, words: 600, listHeavy: false, refused: null as WritingVoiceSampleCheck['refused'] }],
  pieces: 1,
  words: 600,
  longPieces: 1,
  listHeavy: 0,
  enough: false,
};

const status = {
  configured: true,
  encryptionAvailable: true,
  appDefault: 'local' as const,
  appSharedModel: { slot: 'confidential' as const, modelId: 'qwen' },
  slots: { local: { configured: true, modelId: 'qwen3:14b', health: 'reachable' as const } },
};

describe('NewWritingVoiceSheet', () => {
  beforeEach(() => {
    resetIpcStoresForTests();
    stubElectronAPI({
      onboarding: { getStatus: vi.fn().mockResolvedValue(status), onStatus: () => () => {} },
      confidential: poolBridge(),
    });
  });
  afterEach(() => {
    stubElectronAPI({ confidential: { getState: vi.fn(() => new Promise<never>(() => undefined)) } });
    resetIpcStoresForTests();
  });

  it('names a pool app default by its model', async () => {
    render(<NewWritingVoiceSheet open onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByText('Calibrates with Confidential · Qwen 3.8 27B')).toBeTruthy();
  });

  const stubVoices = (writingVoices: Record<string, unknown>) =>
    stubElectronAPI({
      onboarding: { getStatus: vi.fn().mockResolvedValue(status), onStatus: () => () => {} },
      confidential: poolBridge(),
      writingVoices: { pick: vi.fn().mockResolvedValue({ paths: ['/a.md'] }), ...writingVoices },
    });

  it('shows a thrown create error and is no longer busy', async () => {
    stubVoices({
      check: vi.fn().mockResolvedValue(summary),
      create: vi.fn().mockRejectedValue(new Error('IPC channel closed')),
    });
    render(<NewWritingVoiceSheet open onClose={() => {}} onCreated={() => {}} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Ops' } });
    fireEvent.click(screen.getByRole('button', { name: 'Choose files…' }));
    expect(await screen.findByText('1 pieces')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create voice' }));
    expect(await screen.findByText('IPC channel closed')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Create voice' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows a file dialog that failed, and clears it when the next one opens', async () => {
    let answer!: (picked: { paths: string[] }) => void;
    const pick = vi
      .fn()
      .mockRejectedValueOnce(new Error('IPC channel closed'))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    stubVoices({ pick, check: vi.fn().mockResolvedValue(summary) });
    render(<NewWritingVoiceSheet open onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose files…' }));
    expect(await screen.findByText('IPC channel closed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Choose files…' }));
    expect(screen.queryByText('IPC channel closed')).toBeNull();
    // The sheet isn't busy while the dialog is open.
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(false);
    answer({ paths: ['/a.md'] });
    expect(await screen.findByText('1 pieces')).toBeTruthy();
  });

  it('shows a thrown sample check error', async () => {
    stubVoices({ check: vi.fn().mockRejectedValue(new Error('IPC channel closed')) });
    render(<NewWritingVoiceSheet open onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose files…' }));
    expect(await screen.findByText('IPC channel closed')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Create voice' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
