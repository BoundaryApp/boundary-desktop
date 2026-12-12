import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SharingCircle } from '../../../../../packages/circles/src/shared/sharedServices';
import { SERVICES_RETRY_MS, useRereadSharedServices, useSharedServices } from '../useSharedServices';
import { bosTwenty, circlesState, family, stubPendingServices, stubStartingCircles } from './circlesFixtures';

const unshared: SharingCircle = { ...family, offer: null };
const shared: SharingCircle = { ...family, offer: { levels: ['write' as const], away: false, available: true } };

afterEach(() => {
  vi.useRealTimers();
});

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

  it('keeps the newer view when an older read answers last', async () => {
    const { circles, answer, changed } = stubPendingServices();
    const { result } = renderHook(() => useSharedServices());
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(1));
    act(() => changed());
    expect(circles.services).toHaveBeenCalledTimes(2);

    await act(async () => answer(1, { sharing: [shared], offered: [] }));
    expect(result.current.sharing).toEqual([shared]);
    await act(async () => answer(0, { sharing: [unshared], offered: [] }));
    expect(result.current.sharing).toEqual([shared]);
  });

  it('keeps the view after a failed read and tries once more after a pause', async () => {
    vi.useFakeTimers();
    const { circles, answer, changed } = stubPendingServices();
    const { result } = renderHook(() => useSharedServices());
    expect(circles.services).toHaveBeenCalledTimes(1);
    await act(async () => answer(0, { sharing: [unshared], offered: [] }));

    act(() => changed());
    await act(async () => answer(1, null));
    expect(result.current.sharing).toEqual([unshared]);
    await act(async () => vi.advanceTimersByTime(SERVICES_RETRY_MS - 1));
    expect(circles.services).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTime(1));
    expect(circles.services).toHaveBeenCalledTimes(3);

    await act(async () => answer(2, { sharing: [shared], offered: [] }));
    expect(result.current.sharing).toEqual([shared]);
  });

  it('retries a failed read only once', async () => {
    vi.useFakeTimers();
    const { circles, answer } = stubPendingServices();
    renderHook(() => useSharedServices());
    await act(async () => answer(0, null));
    await act(async () => vi.advanceTimersByTime(SERVICES_RETRY_MS));
    await act(async () => answer(1, null));
    await act(async () => vi.advanceTimersByTime(SERVICES_RETRY_MS * 5));
    expect(circles.services).toHaveBeenCalledTimes(2);
  });

  it('drops the retry when a later read has started', async () => {
    vi.useFakeTimers();
    const { circles, answer, changed } = stubPendingServices();
    renderHook(() => useSharedServices());
    act(() => changed());
    await act(async () => answer(0, null));
    await act(async () => vi.advanceTimersByTime(SERVICES_RETRY_MS * 5));
    expect(circles.services).toHaveBeenCalledTimes(2);
  });

  it('reads again each time a screen that shows sharing mounts, once on the first', async () => {
    const { circles, answer } = stubPendingServices();
    const first = renderHook(() => useRereadSharedServices());
    expect(circles.services).toHaveBeenCalledTimes(1);
    first.unmount();

    const { result } = renderHook(() => useSharedServices());
    await act(async () => answer(0, { sharing: [unshared], offered: [] }));
    renderHook(() => useRereadSharedServices('c1'));
    expect(circles.services).toHaveBeenCalledTimes(2);
    await act(async () => answer(1, { sharing: [shared], offered: [] }));
    expect(result.current.sharing).toEqual([shared]);
  });
});
