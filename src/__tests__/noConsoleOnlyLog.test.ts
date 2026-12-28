import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from '../../scripts/eslint/no-console-only-log.mjs';

const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });

const consoleOnly = { messageId: 'consoleOnly' };
const filename = 'src/main/a.ts';

tester.run('no-console-only-log', rule, {
  valid: [
    { name: 'the debug log alone', filename, code: "try { go(); } catch { persistDebugLog('a', 'go failed'); }" },
    {
      name: 'both, in either order',
      filename,
      code: "function f() { console.warn('x'); persistDebugLog('a', 'x'); persistDebugLog('a', 'y'); console.log('y'); }",
    },
    { name: 'both at the top of the file', filename, code: "persistDebugLog('a', 'x'); console.error('x');" },
    { name: 'both in one switch case', filename, code: "switch (k) { case 1: console.warn('x'); persistDebugLog('a', 'x'); }" },
    { name: 'another object’s method', filename, code: "logger.warn('x'); window.console.table(rows);" },
    { name: 'a console method that isn’t a log line', filename, code: "console.time('x');" },
    { name: 'a local named console', filename, code: "function f(console) { console.log('x'); }" },
  ],
  invalid: [
    ...['log', 'info', 'warn', 'error'].map((method) => ({
      name: `console.${method} alone`,
      filename,
      code: `console.${method}('x');`,
      errors: [consoleOnly],
    })),
    { name: 'a computed method', filename, code: "console['warn']('x');", errors: [consoleOnly] },
    { name: 'an arrow function without a block', filename, code: "go().catch((e) => console.warn('x', e));", errors: [consoleOnly] },
    {
      name: 'an arrow function without a block beside a persisted line',
      filename,
      code: "function f() { persistDebugLog('a', 'starting'); go().catch((e) => console.warn('x', e)); }",
      errors: [consoleOnly],
    },
    {
      name: 'a persisted line in the block around it',
      filename,
      code: "function f() { persistDebugLog('a', 'starting'); if (bad) { console.warn('x'); } }",
      errors: [consoleOnly],
    },
    {
      name: 'an unbraced if beside a persisted line',
      filename,
      code: "function f() { persistDebugLog('a', 'starting'); if (bad) console.warn('x'); }",
      errors: [consoleOnly],
    },
    {
      name: 'a persisted line in a nested block',
      filename,
      code: "function f() { console.warn('x'); if (bad) { persistDebugLog('a', 'x'); } }",
      errors: [consoleOnly],
    },
    {
      name: 'another case of the switch',
      filename,
      code: "switch (k) { case 1: console.warn('x'); break; case 2: persistDebugLog('a', 'y'); }",
      errors: [consoleOnly],
    },
  ],
});
