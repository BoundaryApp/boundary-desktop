import { describe, expect, it } from 'vitest';
import { canShareWorker, isPlainLogic } from './unitTestGroups';

describe('canShareWorker', () => {
  it('accepts a test that only imports and asserts', () => {
    expect(canShareWorker(`import { it, vi } from 'vitest';\nconst onDone = vi.fn();`)).toBe(true);
  });

  it.each([
    ['a module mock', `${'vi'}.mock('../store');`],
    ['a module reload', `${'vi'}.resetModules();`],
    ['fake timers', `${'vi'}.useFakeTimers();`],
    ['an environment change', `${'process'}.env.HOME = '/tmp';`],
    ['a spy on a Node module', `${'vi'}.spyOn(fs.promises, 'rename');`],
    ['a stubbed global', `${'vi'}.stubGlobal('fetch', fetchMock);`],
    ['the mocked electron', `import { app } from ${"'electron'"};`],
    ['the mocked electron-store', `import Store from ${"'electron-store'"};`],
    ['the opt-out comment', `// ${'@own'}-worker: starts the entry once per process`],
  ])('refuses one with %s', (_what, source) => {
    expect(canShareWorker(source)).toBe(false);
  });
});

it('lets a test that spies on its own object share a worker', () => {
  expect(canShareWorker(`${'vi'}.spyOn(deps, 'send');`)).toBe(true);
});

describe('isPlainLogic', () => {
  it('accepts a .ts test that names nothing from the DOM', () => {
    expect(isPlainLogic('a.test.ts', `import { sum } from '../sum';`)).toBe(true);
  });

  it.each([
    ['a .tsx file', 'a.test.tsx', ''],
    ['one that uses window', 'a.test.ts', 'window.innerWidth;'],
    ['one that fakes the preload bridge', 'a.test.ts', `import { stub } from '../../__tests__/electronApiFake';`],
    ['one that fakes a Mac', 'a.test.ts', `import '../../__tests__/asMac';`],
    ['one that needs its own worker', 'a.test.ts', `${'vi'}.mock('../store');`],
  ])('refuses %s', (_what, file, source) => {
    expect(isPlainLogic(file, source)).toBe(false);
  });
});
