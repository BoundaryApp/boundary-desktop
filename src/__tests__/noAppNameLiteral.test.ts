import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { createRule } from '../../scripts/eslint/no-app-name-literal.mjs';

const rule = createRule({
  allow: { 'src/two.ts': 2 },
  keep: { 'src/marker.ts': [{ text: '[Boundary writing voice]', reason: 'Matched later.' }] },
});

const tester = new RuleTester({
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
});

const copy = { messageId: 'copy' };

tester.run('no-app-name-literal', rule, {
  valid: [
    { name: 'APP_NAME', filename: 'src/a.ts', code: 'const t = `Quit ${APP_NAME}?`;' },
    { name: 'a comment', filename: 'src/a.ts', code: '// Boundary keeps it\nconst t = 1;' },
    { name: 'an identifier', filename: 'src/a.tsx', code: 'const t = <ErrorBoundary><Boundary /></ErrorBoundary>;' },
    { name: 'a longer word', filename: 'src/a.ts', code: "const t = 'ErrorBoundary Boundary_x Boundarys';" },
    { name: 'a path', filename: 'src/a.ts', code: "const t = '/Applications/Boundary.app';" },
    { name: 'an import', filename: 'src/a.ts', code: "import x from 'Boundary';" },
    { name: 'the lowercase name', filename: 'src/a.ts', code: "const t = 'boundary';" },
    { name: 'a kept marker', filename: 'src/marker.ts', code: "const t = '[Boundary writing voice] Write so.';" },
    { name: 'copies up to the allowance', filename: 'src/two.ts', code: "const t = ['Boundary a', 'Boundary b'];" },
  ],
  invalid: [
    { name: 'a string', filename: 'src/a.ts', code: "const t = 'Quit Boundary?';", errors: [copy] },
    { name: 'a possessive', filename: 'src/a.ts', code: "const t = 'Boundary’s log';", errors: [copy] },
    { name: 'a template, once per part', filename: 'src/a.ts', code: 'const t = `Boundary ${x} Boundary`;', errors: [copy, copy] },
    { name: 'JSX text and an attribute', filename: 'src/a.tsx', code: 'const t = <p title="Boundary">\n  Boundary keeps it\n</p>;', errors: [copy, copy] },
    { name: 'package code', filename: 'packages/circles/src/main/a.ts', code: "const t = 'a newer Boundary.';", errors: [copy] },
    { name: 'a marker in another file', filename: 'src/a.ts', code: "const t = '[Boundary writing voice]';", errors: [copy] },
    {
      name: 'the name beside a kept marker',
      filename: 'src/marker.ts',
      code: "const t = '[Boundary writing voice] Boundary wrote this.';",
      errors: [copy],
    },
    { name: 'a keep entry nothing uses', filename: 'src/marker.ts', code: 'const t = 1;', errors: [{ messageId: 'stale' }] },
    {
      name: 'more copies than allowed',
      filename: 'src/two.ts',
      code: "const t = ['Boundary a', 'Boundary b', 'Boundary c'];",
      errors: [{ messageId: 'over' }, { messageId: 'over' }, { messageId: 'over' }],
    },
    {
      name: 'fewer copies than allowed',
      filename: 'src/two.ts',
      code: "const t = 'Boundary a';",
      errors: [{ messageId: 'lower', data: { allowed: 2, count: 1 } }],
    },
  ],
});
