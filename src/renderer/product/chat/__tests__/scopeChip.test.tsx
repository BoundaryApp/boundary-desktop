import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { ScopeProvider, type ScopeState } from '../ScopeSwitcher';
import { ThreadHead } from '../ThreadHead';

const site: HermesProjectRecord = {
  id: 'p1',
  name: 'boundary-site',
  hostPath: '/Users/ada/Sites/boundary-site',
  containerPath: '/opt/projects/boundary-site',
  slug: 'boundary-site',
  kind: 'host-folder',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

function scope(projects: HermesProjectRecord[], projectId: string | null, switchTo = vi.fn()): ScopeState {
  return { projects, projectId, connecting: false, switchTo, onNewProject: vi.fn() };
}

function head(state: ScopeState) {
  return (
    <ScopeProvider value={state}>
      <ThreadHead
        kind="hermes"
        threadTitle="Launch email draft"
        agent={null}
        agents={[]}
        channel={null}
        startedAt={null}
        sessionId="s1"
        filed={false}
        branchedFrom={null}
        moveDisabledReason={null}
        dmTabs={null}
      />
    </ScopeProvider>
  );
}

const topRow = () => document.querySelector('.wb-thread-id') as HTMLElement;

describe('the scope chip in the top bar (ADR 0084 §2, quiet start decision 6)', () => {
  beforeEach(() => {
    stubElectronAPI({
      hermesChat: {
        getCrossings: vi.fn(async () => ({ success: true, crossings: { since: null, entries: [] } })),
        onSessionsChanged: () => (): void => undefined,
        onInferenceNoted: () => (): void => undefined,
      },
    });
  });
  afterEach(() => cleanup());

  it('arrives after the title and before the ring, leaving what was before it in place', async () => {
    const view = render(head(scope([], null)));
    await act(async () => {});
    expect(document.querySelector('.wb-scope-chip')).toBeNull();
    const before = [...topRow().children];
    const [mark, copy, ring] = before;
    expect(ring.textContent).toContain('Nothing left');

    view.rerender(head(scope([site], 'p1')));
    await act(async () => {});
    const after = [...topRow().children];
    expect(after).toHaveLength(before.length + 1);
    // The mark and the title are the same nodes, and the chip sits between the title and the ring.
    expect(after[0]).toBe(mark);
    expect(after[1]).toBe(copy);
    expect(after[2].querySelector('.wb-scope-chip')?.textContent).toContain('boundary-site');
    expect(after[3]).toBe(ring);
  });

  it('names Home once a project exists, and opens the same switcher', () => {
    const switchTo = vi.fn();
    render(head(scope([site], null, switchTo)));
    const chip = document.querySelector('.wb-scope-chip') as HTMLElement;
    expect(chip.textContent).toContain('Home');

    fireEvent.click(chip);
    const options = screen.getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('Chats with no project'),
      expect.stringContaining('~/Sites/boundary-site'),
    ]);
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: /New project…/ })).toBeTruthy();
    fireEvent.click(options[1]);
    expect(switchTo).toHaveBeenCalledWith('p1');
  });
});
