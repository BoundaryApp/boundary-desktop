import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  besideStyle,
  DEFAULT_SPOT,
  isBottomRight,
  nearestSpot,
  resetAgentButtonSpotForTests,
  saveAgentButtonSpot,
  sheetSide,
  sheetStyle,
  spotStyle,
  useAgentButtonSpot,
} from '../agentButtonSpot';

describe('the agent button’s spot', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetAgentButtonSpotForTests();
  });
  afterEach(() => resetAgentButtonSpotForTests());

  it('snaps to the nearest edge, at the matching place along it', () => {
    // A 1000×700 area: the centre near the left, a third of the way down.
    const spot = nearestSpot(30, 300, 1000, 700);
    expect(spot.edge).toBe('left');
    expect(spot.along).toBeCloseTo((300 - 52 - 30) / (700 - 52 - 16 - 60));
    expect(nearestSpot(500, 680, 1000, 700)).toEqual({ edge: 'bottom', along: expect.closeTo(0.5, 2) });
  });

  it('counts a drop close to an end as the corner', () => {
    expect(nearestSpot(960, 690, 1000, 700)).toEqual({ edge: 'bottom', along: 1 });
    expect(nearestSpot(80, 60, 1000, 700)).toEqual({ edge: 'top', along: 0 });
    expect(isBottomRight(nearestSpot(960, 690, 1000, 700))).toBe(true);
    expect(isBottomRight({ edge: 'right', along: 1 })).toBe(true);
    expect(isBottomRight({ edge: 'bottom', along: 0.5 })).toBe(false);
  });

  it('places the button by proportion, so it keeps its place at any size', () => {
    expect(spotStyle(DEFAULT_SPOT)).toEqual({ bottom: '16px', left: 'calc(16px + 1 * (100% - 92px))' });
    expect(spotStyle({ edge: 'left', along: 0 })).toEqual({ left: '16px', top: 'calc(52px + 0 * (100% - 128px))' });
  });

  it('remembers where it was dropped, and ignores a stored value it can’t read', () => {
    saveAgentButtonSpot({ edge: 'top', along: 1.4 });
    expect(window.localStorage.getItem('boundary:agent-button')).toBe('{"edge":"top","along":1}');
    resetAgentButtonSpotForTests();
    expect(renderHook(() => useAgentButtonSpot()).result.current).toEqual({ edge: 'top', along: 1 });
    window.localStorage.setItem('boundary:agent-button', '{"edge":"middle","along":2}');
    resetAgentButtonSpotForTests();
    expect(renderHook(() => useAgentButtonSpot()).result.current).toEqual(DEFAULT_SPOT);
  });

  it('places the agent window beside the button, toward the middle, flipping past the middle of an edge', () => {
    // Bottom left: above the button, its left side lined up with the button's.
    expect(besideStyle({ edge: 'bottom', along: 0 })).toEqual({
      bottom: 'calc(16px + 68px)',
      left: 'calc(16px + 0 * (100% - 92px))',
    });
    // Bottom right: above it, lined up with its right side.
    expect(besideStyle({ edge: 'bottom', along: 1 })).toMatchObject({
      bottom: 'calc(16px + 68px)',
      transform: 'translateX(calc(-100% + 60px))',
    });
    // On a side edge, beside it, and past the middle its bottom lines up with the button's.
    expect(besideStyle({ edge: 'right', along: 0.2 })).toEqual({
      right: 'calc(16px + 68px)',
      top: 'calc(52px + 0.2 * (100% - 128px))',
    });
    expect(besideStyle({ edge: 'left', along: 0.8 }).transform).toBe('translateY(calc(-100% + 60px))');
  });

  it('opens the narrow-window sheet from the button’s side, or the nearer end of a top or bottom edge', () => {
    expect(sheetSide({ edge: 'left', along: 0.9 })).toBe('left');
    expect(sheetSide({ edge: 'right', along: 0 })).toBe('right');
    expect(sheetSide({ edge: 'bottom', along: 1 })).toBe('right');
    expect(sheetSide({ edge: 'top', along: 0.7 })).toBe('right');
    // The middle goes left, as besideStyle lines the window up with the button's left side there.
    expect(sheetSide({ edge: 'bottom', along: 0.5 })).toBe('left');
    expect(sheetSide({ edge: 'top', along: 0 })).toBe('left');
    expect(sheetStyle({ edge: 'bottom', along: 1 })).toEqual({ right: '0px' });
    expect(sheetStyle({ edge: 'top', along: 0 })).toEqual({ left: '0px' });
  });
});
