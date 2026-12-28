import { describe, expect, it } from 'vitest';
import { applyKeep, isTestFile, testOnlyExports } from '../../scripts/test-only-exports.mjs';

/** The exports of `src/a.ts` that only tests use, in a tree of `files` keyed by path. */
const found = (files: Record<string, string>) =>
  testOnlyExports(
    Object.entries(files).map(([path, source]) => ({ path, source })),
    (path) => path.startsWith('src/'),
  ).map(({ file, symbol, line }) => `${file}:${line} ${symbol}`);

const test = "import { lost } from '../a';\nlost();";

describe('testOnlyExports', () => {
  it('reports a function, constant and class only a test names, with its line', () => {
    const source = 'const own = 1;\nexport async function one() { return own; }\nexport const two = 2, three = 3;\nexport class Four {}';
    expect(found({ 'src/a.ts': source, 'src/__tests__/a.test.ts': 'one(two, three, new Four());' })).toEqual([
      'src/a.ts:2 one',
      'src/a.ts:3 two',
      'src/a.ts:3 three',
      'src/a.ts:4 Four',
    ]);
  });

  it('passes an export other source uses, or its own file does', () => {
    const files = { 'src/a.ts': 'export function lost() {}', 'src/__tests__/a.test.ts': test };
    expect(found({ ...files, 'src/b.tsx': 'export default () => <i onClick={lost} />;' })).toEqual([]);
    expect(found({ ...files, 'src/a.ts': 'export function lost() {}\nlost();' })).toEqual([]);
  });

  it('does not take a comment for a use, in source or in a test', () => {
    const declared = '/** See {@link lost}. */\nexport function lost() {}';
    const mention = '// lost() was here\n/* lost */ const url = "https://example.com"; // lost';
    expect(found({ 'src/a.ts': declared, 'src/b.ts': mention, 'src/__tests__/a.test.ts': test })).toEqual(['src/a.ts:2 lost']);
    expect(found({ 'src/a.ts': declared, 'src/__tests__/a.test.ts': '// lost' })).toEqual([]);
  });

  it('takes a name in a string or template for a use', () => {
    const files = { 'src/a.ts': 'export function lost() {}', 'src/__tests__/a.test.ts': test };
    expect(found({ ...files, 'src/b.ts': "load('lost');" })).toEqual([]);
    expect(found({ ...files, 'src/b.ts': 'run(`import { lost } from ${file}`);' })).toEqual([]);
  });

  it('takes a name a shell script reads for a use, but not one in its comments', () => {
    const files = { 'src/a.ts': 'export const TAG = 1;', 'src/__tests__/a.test.ts': 'TAG;' };
    expect(found({ ...files, 'scripts/run.sh': 'tag="$(constant TAG)"' })).toEqual([]);
    expect(found({ ...files, 'scripts/run.sh': '  # reads TAG\necho ok' })).toEqual(['src/a.ts:1 TAG']);
  });

  it('leaves alone what no test names, what is not checked, types and names ending in ForTests', () => {
    expect(
      found({
        'src/a.ts': 'export function unused() {}\nexport type Shape = 1;\nexport function resetForTests() {}',
        'scripts/b.mjs': 'export function lost() {}',
        'src/__tests__/a.test.ts': `${test}\nresetForTests(); let s: Shape;`,
      }),
    ).toEqual([]);
  });
});

it('isTestFile covers helpers in __tests__ and test files beside their code', () => {
  expect(['src/__tests__/fakes.ts', 'src/a.test.tsx', 'src/a.ts', 'src/latest.ts'].map(isTestFile)).toEqual([true, true, false, false]);
});

describe('applyKeep', () => {
  const at = (file: string, symbol: string) => ({ file, symbol, line: 1 });

  it('drops a listed finding and returns the rest', () => {
    const keep = [{ file: 'src/a.ts', symbol: 'reset', reason: 'Reset between tests.' }];
    expect(applyKeep([at('src/a.ts', 'reset'), at('src/b.ts', 'reset')], keep)).toEqual({ unlisted: [at('src/b.ts', 'reset')], stale: [] });
  });

  it('returns an entry that matches nothing, so the list can only shrink', () => {
    const keep = [{ file: 'src/a.ts', symbol: 'gone', reason: 'Reset between tests.' }];
    expect(applyKeep([], keep)).toEqual({ unlisted: [], stale: keep });
  });
});
