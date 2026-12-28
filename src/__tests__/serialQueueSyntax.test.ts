import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import config from '../../eslint.config.js';

// A block that sets `no-restricted-syntax` replaces the lists of the blocks before it, so each one
// is checked by itself.
const blocks = (config as Linter.Config[]).flatMap((block) => {
  const entry = block.rules?.['no-restricted-syntax'];
  return entry ? [{ files: String(block.files), entry }] : [];
});

/** How many hand-written queue seeds the block's own options report in `code`. */
function reported(entry: Linter.RuleEntry, code: string): number {
  const messages = new Linter().verify(code, {
    files: ['**/*.ts'],
    languageOptions: { parser: tseslint.parser as Linter.Parser },
    rules: { 'no-restricted-syntax': entry },
  }, 'a.ts');
  expect(messages.filter((message) => message.fatal)).toEqual([]);
  return messages.filter((message) => message.message.includes('createSerialQueue')).length;
}

it('finds the blocks that restrict syntax', () => {
  expect(blocks.length).toBeGreaterThan(1);
});

describe.each(blocks)('a hand-written promise queue in $files', ({ entry }) => {
  it.each([
    ['a variable', 'let queue: Promise<unknown> = Promise.resolve();'],
    ['a variable inside a function', 'function f() { let tail = Promise.resolve(); return tail; }'],
    ['a class field', 'class A { private chain: Promise<void> = Promise.resolve(); }'],
  ])('reports %s', (_name, code) => {
    expect(reported(entry, code)).toBe(1);
  });

  it.each([
    ['the shared queue', 'const serial = createSerialQueue();'],
    ['a field holding the shared queue', 'class A { private readonly serial = createSerialQueue(); }'],
    ['an early return', 'function f(): Promise<void> { return Promise.resolve(); }'],
    ['a resolved value', 'const answer = Promise.resolve(4);'],
  ])('allows %s', (_name, code) => {
    expect(reported(entry, code)).toBe(0);
  });
});
