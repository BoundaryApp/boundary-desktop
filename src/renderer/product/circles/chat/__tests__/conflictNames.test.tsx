import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedFolderChange, SharedFolderConflict, SharedFolderFile } from '@boundary/circles/shared';
import { stubElectronAPI } from '../../../../__tests__/electronApiFake';
import { added, change, circle } from '../../../chat/__tests__/sharedFolderFixtures';
import { ResolveConflictSheet } from '../FolderHistory';
import { FolderView } from '../FolderView';

const COPY = 'brief (conflict, Sam (work)).md';

let compare: () => Promise<{ success: true; conflict: SharedFolderConflict } | { success: false; error: string }>;

beforeEach(() => {
  compare = async () => ({ success: false, error: 'The history isn’t here yet.' });
  stubElectronAPI({
    circles: {
      folderFiles: async () => ({ success: true, files: [] as SharedFolderFile[] }),
      folderHistory: async () => ({ success: true, history: [] as SharedFolderChange[] }),
      folderCompare: () => compare(),
    },
  });
});

afterEach(cleanup);

describe('the original’s name for a conflict copy', () => {
  it('is whole in the folder’s strip when the member’s name has brackets', async () => {
    render(
      <FolderView
        folder={added({ conflicts: [COPY] })}
        circle={circle}
        selectedFile={null}
        onAdd={vi.fn()}
        onFile={vi.fn()}
        onResolve={vi.fn()}
        headerEnd={null}
      />
    );
    expect((await screen.findByText(/^1 conflict in/)).textContent).toBe('1 conflict in brief.md');
  });

  it('is whole in the resolve sheet before the history answers', async () => {
    render(<ResolveConflictSheet folder={added()} circle={circle} copy={COPY} onClose={vi.fn()} />);
    expect(await screen.findByText('The history isn’t here yet.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'brief.md: two edits crossed' })).toBeTruthy();
  });

  it('comes from the history in the resolve sheet once it answers', async () => {
    compare = async () => ({
      success: true,
      conflict: { original: change({ path: 'renamed.md' }), copy: change({ path: COPY, conflictOf: 'renamed.md' }), texts: null },
    });
    render(<ResolveConflictSheet folder={added()} circle={circle} copy={COPY} onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'renamed.md: two edits crossed' })).toBeTruthy();
  });
});
