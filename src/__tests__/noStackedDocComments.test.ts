import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from '../../scripts/eslint/no-stacked-doc-comments.mjs';

const tester = new RuleTester({
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
});

const stacked = { messageId: 'stacked' };

tester.run('no-stacked-doc-comments', rule, {
  valid: [
    { name: 'one doc per declaration', code: '/** A. */\nconst a = 1;\n/** B. */\nconst b = 2;' },
    { name: 'a file header set off by a blank line', code: '/** The file. */\n\n/** A. */\nconst a = 1;' },
    { name: 'a doc under a line comment', code: '// Section\n/** A. */\nconst a = 1;' },
    { name: 'a plain block under a doc', code: '/** A. */\n/* note */\nconst a = 1;' },
    { name: 'a doc under an ESLint directive', code: '/* eslint-disable no-var */\n/** A. */\nvar a = 1;' },
    { name: 'a doc under a comment that trails code', code: 'const a = 1; /** About a. */\n/** B. */\nconst b = 2;' },
    { name: 'comments in JSX', code: 'const a = <p>{/** One */}\n{/** Two */}</p>;' },
  ],
  invalid: [
    { name: 'two docs in a row', code: '/** Old. */\n/** A. */\nconst a = 1;', errors: [{ ...stacked, line: 2 }] },
    {
      name: 'multi-line docs',
      code: '/**\n * Old,\n * and gone.\n */\n/**\n * A.\n */\nfunction a() {}',
      errors: [{ ...stacked, line: 5 }],
    },
    { name: 'a doc under a plain block', code: '/* Old. */\n/** A. */\nconst a = 1;', errors: [stacked] },
    { name: 'three in a row, once for each after the first', code: '/** 1 */\n/** 2 */\n/** 3 */\nconst a = 1;', errors: [stacked, stacked] },
    { name: 'members of a type', code: 'interface A {\n  /** Old. */\n  /** B. */\n  b: string;\n}', errors: [stacked] },
    { name: 'inside a function', code: 'function f() {\n  let a;\n  /** Old. */\n  /** B. */\n  let b;\n}', errors: [stacked] },
  ],
});
