import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FakeBridge } from '../../../__tests__/fakeBridge';
import type { SkillWriteOutcome, StagedSkillWrite } from '../../../../shared/skillWrites';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import { useChatInterrupts } from '../useChatInterrupts';
import { installChatBridge } from './threadHarness';

function write(pendingId: string, sessionId: string): StagedSkillWrite {
  return {
    pendingId,
    sessionId,
    requestId: '',
    readWeb: false,
    unreadableOps: 0,
    stagedAt: 1,
    ops: [{ action: 'create', name: `skill-${pendingId}`, content: '---\nname: x\n---\n' }],
  };
}

const held: Record<string, StagedSkillWrite[]> = {};
let answer: (outcome: SkillWriteOutcome) => void = () => {};
let bridge: FakeBridge;

function mount(sessionId: string) {
  return renderHook(
    ({ id }: { id: string }) =>
      useChatInterrupts({ sessionId: id, sameChat: (a, b) => a === b, speakerSlug: 'hermes' }),
    { initialProps: { id: sessionId } }
  );
}

// CR 0055: the skill-write queue across windows and chat switches.
describe('the skill-write queue', () => {
  beforeEach(() => {
    held.s1 = [write('aaaa1111', 's1')];
    held.s2 = [write('bbbb2222', 's2')];
    ({ bridge } = installChatBridge('s1', {
      hermesChat: {
        listStagedSkillWrites: async (sessionId: string) => held[sessionId] ?? [],
        resolveSkillWrite: () => new Promise<SkillWriteOutcome>((resolve) => (answer = resolve)),
      },
    }));
  });
  afterEach(() => {
    cleanup();
    resetIpcStoresForTests();
  });

  it('drops a card when main says the write left (answered in another window)', async () => {
    const { result } = mount('s1');
    await waitFor(() => expect(result.current.skillWrite?.pendingId).toBe('aaaa1111'));
    await act(() => bridge.emit('hermes-chat:skill-write-cleared', { pendingId: 'aaaa1111' }));
    expect(result.current.skillWrite).toBeNull();
  });

  it('drops a held card the chat\'s list leaves out', async () => {
    const { result, rerender } = mount('s1');
    await waitFor(() => expect(result.current.skillWrite?.pendingId).toBe('aaaa1111'));
    held.s1 = [];
    rerender({ id: 's2' });
    rerender({ id: 's1' });
    await waitFor(() => expect(result.current.skillWrite).toBeNull());
  });

  it('keeps a failure on the card it belongs to after a chat switch', async () => {
    const { result, rerender } = mount('s1');
    await waitFor(() => expect(result.current.skillWrite?.pendingId).toBe('aaaa1111'));
    let responding: Promise<void> = Promise.resolve();
    act(() => {
      responding = result.current.respondSkillWrite('approve');
    });
    rerender({ id: 's2' });
    await waitFor(() => expect(result.current.skillWrite?.pendingId).toBe('bbbb2222'));
    await act(async () => {
      answer({ failed: 'name exists' });
      await responding;
    });
    expect(result.current.skillWriteError).toBeNull();
  });

  it('shows a failure on its own card', async () => {
    const { result } = mount('s1');
    await waitFor(() => expect(result.current.skillWrite?.pendingId).toBe('aaaa1111'));
    let responding: Promise<void> = Promise.resolve();
    act(() => {
      responding = result.current.respondSkillWrite('approve');
    });
    await act(async () => {
      answer({ failed: 'name exists' });
      await responding;
    });
    expect(result.current.skillWriteError).toBe('name exists');
  });
});
