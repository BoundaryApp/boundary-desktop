import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { clearProjectOpenRequest, requestOpenProject, useProjectOpenRequest } from '../projectOpenRequest';

const commands = vi.hoisted(() => ({ dispatchAppCommand: vi.fn() }));
vi.mock('../../useAppShortcuts', () => commands);

describe('project open request', () => {
  it('goes to Chat, holds the project until Chat clears it, and counts the same project twice', () => {
    const { result } = renderHook(() => useProjectOpenRequest());
    act(() => requestOpenProject('p-1'));
    expect(commands.dispatchAppCommand).toHaveBeenCalledWith('go-chat');
    const first = result.current;
    expect(first).toMatchObject({ projectId: 'p-1' });

    act(() => requestOpenProject('p-1'));
    const second = result.current;
    expect(second?.projectId).toBe('p-1');
    expect(second?.seq).not.toBe(first?.seq);

    // Clearing an earlier request leaves the newer one.
    act(() => clearProjectOpenRequest(first!.seq));
    expect(result.current).toBe(second);
    act(() => clearProjectOpenRequest(second!.seq));
    expect(result.current).toBeNull();
  });
});
