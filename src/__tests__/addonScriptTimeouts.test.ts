import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from '../../scripts/eslint/addon-script-timeouts.mjs';

const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });

const literal = { messageId: 'literal' };
const copy = { messageId: 'copy' };

tester.run('addon-script-timeouts', rule, {
  valid: [
    { name: 'the shared table', code: "run('addon.sh', ['connect'], { timeoutMs: ADDON_SCRIPT_TIMEOUT_MS.connect });" },
    { name: 'no timeout, for the default', code: "run('addon.sh', ['disable'], { onLine });" },
    { name: 'a one-off named beside its call', code: 'const VOLUME_INSPECT_TIMEOUT_MS = 15_000; run({ timeoutMs: VOLUME_INSPECT_TIMEOUT_MS });' },
    { name: 'a timeout of another script’s command', code: 'const STATUS_TIMEOUT_MS = 600_000; const PS_TIMEOUT_MS = 30_000;' },
    { name: 'a type', code: 'interface Options { timeoutMs?: number }' },
    { name: 'a passed-on timeout', code: 'run({ timeoutMs }); run({ timeoutMs: options.timeoutMs });' },
    { name: 'another key', code: 'run({ limit: 600_000 });' },
  ],
  invalid: [
    { name: 'a number', code: 'run({ timeoutMs: 600_000 });', errors: [literal] },
    { name: 'a quoted key', code: "run({ 'timeoutMs': 600_000 });", errors: [literal] },
    { name: 'a product', code: 'run({ timeoutMs: 5 * 60_000 });', errors: [literal] },
    { name: 'a number in one branch', code: 'run({ timeoutMs: hosted ? LONG : 600_000 });', errors: [literal] },
    { name: 'a fallback number', code: 'run({ timeoutMs: given ?? 600_000 });', errors: [literal] },
    ...['CONNECT', 'DISCONNECT', 'CONFIGURE', 'LIST', 'ENABLE', 'DISABLE'].map((command) => ({
      name: `its own ${command} timeout`,
      code: `const ${command}_TIMEOUT_MS = 300_000;`,
      errors: [copy],
    })),
    { name: 'its own, with a prefix', code: 'export const VIKUNJA_CONNECT_TIMEOUT_MS = 300_000;', errors: [copy] },
  ],
});
