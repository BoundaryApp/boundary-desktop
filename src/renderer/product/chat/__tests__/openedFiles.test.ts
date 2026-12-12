import { beforeEach, describe, expect, it } from 'vitest';
import {
  noteOpenedFile,
  OPENED_FILES_KEPT,
  OPENED_FILES_STORAGE_KEY,
  resetOpenedFilesForTests,
  useOpenedFiles,
} from '../openedFiles';
import { renderHook } from '@testing-library/react';

const listOf = (projectId: string) => renderHook(() => useOpenedFiles(projectId)).result.current;

beforeEach(() => {
  window.localStorage.removeItem(OPENED_FILES_STORAGE_KEY);
  resetOpenedFilesForTests();
});

describe('You opened (ADR 0078 §3)', () => {
  it('keeps the newest five per project, each file once', () => {
    for (let i = 0; i < 7; i += 1) noteOpenedFile('p1', 'project', `f-${i}.md`, i);
    noteOpenedFile('p1', 'project', 'f-4.md', 10);
    noteOpenedFile('p2', 'project', 'other.md', 11);
    expect(listOf('p1').map((row) => row.relPath)).toEqual(['f-4.md', 'f-6.md', 'f-5.md', 'f-3.md', 'f-2.md']);
    expect(listOf('p1')).toHaveLength(OPENED_FILES_KEPT);
    expect(listOf('p2')).toEqual([{ sourceId: 'project', relPath: 'other.md', at: 11 }]);
  });

  it('tells the same path in two folders apart', () => {
    noteOpenedFile('p1', 'project', 'a.md', 1);
    noteOpenedFile('p1', 'reading', 'a.md', 2);
    expect(listOf('p1').map((row) => row.sourceId)).toEqual(['reading', 'project']);
  });

  it('reads stored rows back and ignores junk', () => {
    window.localStorage.setItem(
      OPENED_FILES_STORAGE_KEY,
      JSON.stringify({ p1: [{ sourceId: 'project', relPath: 'a.md', at: 1 }] })
    );
    expect(listOf('p1')).toHaveLength(1);
    window.localStorage.setItem(OPENED_FILES_STORAGE_KEY, JSON.stringify({ p1: [{ relPath: 3 }] }));
    resetOpenedFilesForTests();
    expect(listOf('p1')).toEqual([]);
  });
});
