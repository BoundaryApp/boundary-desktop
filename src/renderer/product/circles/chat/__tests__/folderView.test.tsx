import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedFolderChange, SharedFolderFile } from '@boundary/circles/shared';
import { loadOn } from '../../../../__tests__/loadOn';
import { stubElectronAPI } from '../../../../__tests__/electronApiFake';
import { added, circle } from '../../../chat/__tests__/sharedFolderFixtures';

beforeEach(() => {
  stubElectronAPI({
    circles: {
      folderFiles: async () => ({ success: true, files: [] as SharedFolderFile[] }),
      folderHistory: async () => ({ success: true, history: [] as SharedFolderChange[] }),
    },
  });
});

afterEach(cleanup);

describe('FolderView', () => {
  it.each([
    ['mac', 'Only on this Mac · not shared', 'stay on the Mac they were written on.'],
    ['windows', 'Only on this computer · not shared', 'stay on the computer they were written on.'],
  ] as const)('says where unshared files stay on %s', async (os, heading, note) => {
    const { FolderView } = await loadOn(os, () => import('../FolderView'));
    render(
      <FolderView folder={added()} circle={circle} selectedFile={null} onAdd={vi.fn()} onFile={vi.fn()} onResolve={vi.fn()} headerEnd={null} />
    );
    fireEvent.click(await screen.findByRole('button', { name: '1 not shared' }));
    expect(await screen.findByRole('heading', { name: heading })).toBeTruthy();
    expect(screen.getByText(`Git folders, node_modules, .env files, symbolic links and files over 100 MB ${note}`)).toBeTruthy();
  });
});
