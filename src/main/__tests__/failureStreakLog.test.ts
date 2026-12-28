import { describe, expect, it } from 'vitest';
import { createFailureStreakLog } from '../failureStreakLog';
import { recordDebugLog } from './recordDebugLog';

describe('createFailureStreakLog', () => {
  it('writes the first failure of a streak, and again after a success', () => {
    const lines = recordDebugLog();
    const streaks = createFailureStreakLog('kanban');
    streaks.failed('board', 'board read failed', { errorName: 'TypeError' });
    streaks.failed('board', 'board read failed', { errorName: 'TypeError' });
    expect(lines).toEqual([{ area: 'kanban', message: 'board read failed', data: { errorName: 'TypeError' } }]);

    streaks.succeeded('board');
    streaks.failed('board', 'board read failed');
    expect(lines).toHaveLength(2);
  });

  it('keeps the streaks of different keys apart', () => {
    const lines = recordDebugLog();
    const streaks = createFailureStreakLog('kanban');
    streaks.failed('board', 'board read failed');
    streaks.failed('feed', 'feed connect failed');
    streaks.succeeded('feed');
    streaks.failed('board', 'board read failed');
    expect(lines.map((line) => line.message)).toEqual(['board read failed', 'feed connect failed']);
  });
});
