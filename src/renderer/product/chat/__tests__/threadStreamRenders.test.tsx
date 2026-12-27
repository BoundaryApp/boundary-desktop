import React from 'react';
import { act, cleanup, configure, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settle, type FakeBridge, type FakeHermesChat } from '../../../__tests__/fakeBridge';
import type { HermesConversationKind } from '../../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';

/**
 * How often the mounted thread renders while a reply streams (BD-0540). The thread reads the
 * transcript through string selectors, so a chunk that changes no message time, row id or
 * written file leaves it alone; only the message being streamed renders.
 */

configure({ defaultHidden: true });
vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));

// useHostChanges is called once per WorkbenchThread render and nowhere else, so its calls
// count the thread's renders.
const threadRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock('../useHostChanges', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../useHostChanges')>();
  return {
    ...actual,
    useHostChanges: (...args: Parameters<typeof actual.useHostChanges>) => {
      threadRenders.count += 1;
      return actual.useHostChanges(...args);
    },
  };
});

import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';
import { WorkbenchThread } from '../WorkbenchThread';
import { setStreamPacingEnabled } from '../usePacedText';
import { setRunningTurnsForTests } from '../runningTurns';

const SESSION = 's-1';
const ana: AgentProfile = {
  slug: 'ana',
  displayName: 'Ana',
  handle: 'Ana',
  role: 'Researcher',
  builtIn: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};

let bridge: FakeBridge;
let chat: FakeHermesChat;

async function renderChat(kind: HermesConversationKind) {
  render(
    <HostedChatRuntime sessionId={SESSION}>
      <WorkbenchThread
        {...threadProps({ sessionId: SESSION, kind, agent: kind === 'dm' ? ana : null, agents: [ana] })}
      />
    </HostedChatRuntime>
  );
  await settle();
}

async function send(text: string) {
  const input = document.querySelector('textarea:not([aria-hidden])') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    fireEvent.input(input);
  });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send message' })));
  await settle();
}

const replyText = () =>
  [...document.querySelectorAll<HTMLElement>('.wb-msg.is-assistant .wb-prose')].at(-1)?.textContent ?? '';

describe('WorkbenchThread renders while a reply streams (BD-0540)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    ({ bridge, chat } = installChatBridge(SESSION));
    chat.history = [
      { role: 'user', content: 'Earlier question', timestamp: 1_700_000_000, rowId: 1 },
      { role: 'assistant', content: 'Earlier answer', timestamp: 1_700_000_010, rowId: 2, files: ['/opt/notes/a.md'] },
    ];
    setStreamPacingEnabled(false);
    threadRenders.count = 0;
  });
  afterEach(async () => {
    await settle();
    cleanup();
    setRunningTurnsForTests([]);
    setStreamPacingEnabled(true);
    vi.useRealTimers();
    expect(bridge.unfaked).toEqual([]);
  });

  it.each(['dm', 'channel'] as const)('does not re-render the %s thread for chunks that change only text', async (kind) => {
    await renderChat(kind);
    await send('find the paper');
    await chat.stream('Here ');
    expect(replyText()).toBe('Here ');

    const before = threadRenders.count;
    const chunks = ['is ', 'the ', 'paper ', 'you ', 'asked ', 'for, ', 'with ', 'three ', 'sections.'];
    for (const chunk of chunks) await chat.stream(chunk);

    expect(replyText()).toBe(`Here ${chunks.join('')}`);
    expect(threadRenders.count - before).toBe(0);
    await chat.finish();
  });
});
