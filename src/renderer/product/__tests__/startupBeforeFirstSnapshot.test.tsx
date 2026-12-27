import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { createLifecycleSnapshot, seedServiceProgress } from '../../../shared/assistantStackLifecycle';
import type { AssistantStackLifecycleSnapshot } from '../../../shared/types/assistantStack';
import { useAssistantStackLifecycle } from '../assistantStack';
import { AssistantStackStartingScreen } from '../AssistantStackStartingScreen';

const pending = (): Promise<never> => new Promise<never>(() => undefined);

function StartingScreenFromStore() {
  return <AssistantStackStartingScreen lifecycle={useAssistantStackLifecycle()} />;
}

describe('start-up screen before main’s first snapshot', () => {
  let push: (snapshot: AssistantStackLifecycleSnapshot) => void = () => undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    stubElectronAPI({
      assistantStack: {
        // Main hasn't answered yet, so the store still holds its initial snapshot.
        getLifecycle: vi.fn(pending),
        getStatus: vi.fn(pending),
        ensureRunning: vi.fn(pending),
        onReady: vi.fn((): (() => void) => () => undefined),
        onLifecycle: vi.fn((cb: typeof push): (() => void) => {
          push = cb;
          return () => undefined;
        }),
      },
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('draws no add-on tiles until main says which add-ons are on', () => {
    const { container } = render(<StartingScreenFromStore />);
    expect(container.querySelector('[aria-label^="Assistant:"]')).not.toBeNull();
    expect(container.querySelector('[aria-label^="Memory:"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Automations:"]')).toBeNull();

    act(() => push(createLifecycleSnapshot('starting', { services: seedServiceProgress(['n8n']) })));
    expect(container.querySelector('[aria-label^="Automations:"]')).not.toBeNull();
    expect(container.querySelector('[aria-label^="Memory:"]')).toBeNull();
  });
});
