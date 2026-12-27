import { describe, expect, it } from 'vitest';
import { parseTurnTimes, turnTimesKey } from '../TranscriptMarks';
import { chatFilesKeyOf, chatFilesOf } from '../chatFiles';
import { projectContainerPaths } from '../../../../shared/hermesToolPaths';

// The string keys WorkbenchThread selects in place of the message array (BD-0540).

describe('turnTimesKey', () => {
  it('lists each timed message’s role and time, oldest first, and skips untimed ones', () => {
    const key = turnTimesKey([
      { id: 'u1', role: 'user', createdAt: new Date(1_000) },
      { id: 'a1', role: 'assistant', metadata: { custom: { ts: 2 } } },
      { id: 'a2', role: 'assistant', metadata: { custom: { ts: null } } },
      { id: 'u2', role: 'user', createdAt: new Date(3_000) },
    ]);
    expect(parseTurnTimes(key)).toEqual([
      { role: 'user', ms: 1_000 },
      { role: 'assistant', ms: 2_000 },
      { role: 'user', ms: 3_000 },
    ]);
    expect(parseTurnTimes(turnTimesKey([]))).toEqual([]);
  });
});

describe('chatFilesKeyOf', () => {
  it('is chatFilesOf joined, so the selector stays equal while text streams', () => {
    const messages = [
      { role: 'assistant', metadata: { custom: { files: ['/work/notes/a.md', '/work/notes/b.md'] } } },
      { role: 'assistant', metadata: { custom: { files: ['/work/notes/a.md'] } } },
    ] as never[];
    const paths = projectContainerPaths({ containerPath: '/work/notes' });
    expect(chatFilesKeyOf(messages, paths)).toBe(chatFilesOf(messages, paths).join('\n'));
    expect(chatFilesKeyOf(messages, paths)).not.toBe('');
  });
});
