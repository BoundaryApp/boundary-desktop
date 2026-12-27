import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { directSlot } from '../../circlesNavigation';
import { circleDraftCount, resetRememberedForTests, useComposerDraft } from '../threadParts';

afterEach(() => resetRememberedForTests());

describe('circleDraftCount', () => {
  it('counts channel and direct-message drafts, and drops cleared ones', () => {
    const channel = renderHook(() => useComposerDraft('k1:general'));
    const direct = renderHook(() => useComposerDraft(`k1:${directSlot('peer')}`));
    expect(circleDraftCount()).toBe(0);
    act(() => channel.result.current.setText('for the channel'));
    act(() => direct.result.current.setText('for one person'));
    expect(circleDraftCount()).toBe(2);
    act(() => channel.result.current.setText(''));
    act(() => direct.result.current.setText(''));
    expect(circleDraftCount()).toBe(0);
  });
});
