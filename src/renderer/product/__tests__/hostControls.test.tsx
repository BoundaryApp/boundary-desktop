import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

/** Controls as a window on that system draws them; their words are fixed when modules load. */
async function controlsOn(userAgent: string) {
  vi.resetModules();
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  const [{ BusySendMenu }, { ProjectFileRow }, { TaskComposer }, { TrashNotice }] = await Promise.all([
    import('../chat/BusySendMenu'),
    import('../chat/ProjectFileRow'),
    import('../chat/TaskControls'),
    import('../TrashNotice'),
  ]);
  render(
    <>
      <BusySendMenu
        listId="busy"
        optionId={(index) => `busy-${index}`}
        agentName="Hermes"
        activeIndex={1}
        alwaysQueue={false}
        onPick={vi.fn()}
        onAlwaysQueueChange={vi.fn()}
      />
      <ProjectFileRow name="notes.md" onPreview={vi.fn()} onOpen={vi.fn()} onReveal={vi.fn()} />
      <TaskComposer taskId="t1" running={false} />
      <TrashNotice notice="Moved notes" onDismiss={vi.fn()} />
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.resetModules();
});

describe('controls that name the system', () => {
  it('reads Finder and ⌘ on macOS', async () => {
    await controlsOn(MAC);
    expect(screen.getByRole('button', { name: 'Show notes.md in Finder' }).title).toBe('Show in Finder');
    expect(screen.getByRole('button', { name: 'Show in Trash' })).toBeTruthy();
    expect(screen.getByText('⌘↵')).toBeTruthy();
    expect(screen.getByText('⌘↵ to send')).toBeTruthy();
  });

  it('reads File Explorer and Ctrl on Windows', async () => {
    await controlsOn(WINDOWS);
    expect(screen.getByRole('button', { name: 'Show notes.md in File Explorer' }).title).toBe('Show in File Explorer');
    expect(screen.getByRole('button', { name: 'Show in Recycle Bin' })).toBeTruthy();
    expect(screen.getByText('Ctrl+↵')).toBeTruthy();
    expect(screen.getByText('Ctrl+↵ to send')).toBeTruthy();
  });
});
