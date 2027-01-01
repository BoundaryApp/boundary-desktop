import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineNotice } from '../../../shared/types/engineNotice';
import type { AssistantStackLifecycleSnapshot } from '../../../shared/types/assistantStack';

const stack = vi.hoisted(() => ({ snapshot: { phase: 'ready', services: [] } as AssistantStackLifecycleSnapshot }));
vi.mock('../assistantStack', () => ({ useAssistantStackLifecycle: () => stack.snapshot }));

async function show(notice: EngineNotice | null) {
  // A fresh module: closing the card lasts until the next launch.
  vi.resetModules();
  const { EngineNoticeCard } = await import('../EngineNoticeCard');
  window.electronAPI.assistantStack.getEngineNotice = vi.fn(async () => notice);
  const view = render(<EngineNoticeCard />);
  await act(async () => undefined);
  return { ...view, EngineNoticeCard };
}

describe('EngineNoticeCard', () => {
  beforeEach(() => {
    stack.snapshot = { phase: 'ready', services: [] };
  });

  it('shows nothing when the engine is fine', async () => {
    await show(null);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('names the old Docker Engine and the version needed', async () => {
    await show({ kind: 'docker-old', found: '24.0.7', needed: '25.0.0' });
    expect(screen.getByRole('alert').textContent).toContain('Docker Engine 24.0.7 is older');
    expect(screen.getByRole('alert').textContent).toContain('Update Docker to 25 or later');
  });

  it('names the old Compose and the version needed', async () => {
    await show({ kind: 'compose-old', found: 'v2.23.0', needed: '2.29.1' });
    expect(screen.getByRole('alert').textContent).toContain('Docker Compose 2.23 is older');
    expect(screen.getByRole('alert').textContent).toContain('Compose 2.29.1 or later');
  });

  it.each([
    [{ kind: 'engine-offline' }, 'couldn’t reach the download'],
    [{ kind: 'engine-low-disk', neededBytes: 8 * 1024 ** 3 }, 'needs 8'],
    [{ kind: 'engine-skipped' }, 'next launch tries again'],
    [{ kind: 'engine-failed' }, 'didn’t finish'],
    [{ kind: 'engine-undone' }, 'put the earlier one back'],
  ] as [EngineNotice, string][])('explains %o', async (notice, text) => {
    await show(notice);
    expect(screen.getByRole('alert').textContent).toContain(text);
  });

  it('stays closed when the shell mounts again', async () => {
    const { EngineNoticeCard, unmount } = await show({ kind: 'engine-skipped' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).toBeNull();
    unmount();
    render(<EngineNoticeCard />);
    await act(async () => undefined);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
