import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useSharedServices } from '../useSharedServices';
import { bosTwenty, circlesState, family, stubStartingCircles } from './circlesFixtures';

describe('useSharedServices', () => {
  it('reads the view again once Circles is running with a Circle', async () => {
    const { circles, emit } = stubStartingCircles();
    const { result } = renderHook(() => useSharedServices());
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(1));
    expect(result.current.sharing).toEqual([]);

    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'] }])));
    await waitFor(() => expect(result.current.sharing).toEqual([family]));
  });

  it('reads again when a member joins, but not when someone only comes online', async () => {
    const { circles, emit } = stubStartingCircles();
    renderHook(() => useSharedServices());
    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'], online: false }])));
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(2));

    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'], online: true }])));
    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo', 'cy'] }])));
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(3));
  });

  it('follows a provider coming online and going offline without reading the view again', async () => {
    const { circles, emit } = stubStartingCircles([bosTwenty]);
    const { result } = renderHook(() => useSharedServices());
    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'], online: false }])));
    await waitFor(() => expect(result.current.offered).toEqual([bosTwenty]));
    const reads = circles.services.mock.calls.length;

    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'], online: true }])));
    expect(result.current.offered[0].online).toBe(true);
    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'], online: false }])));
    expect(result.current.offered[0].online).toBe(false);
    expect(circles.services).toHaveBeenCalledTimes(reads);
  });
});
