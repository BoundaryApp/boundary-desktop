import { afterEach, describe, expect, it, vi } from 'vitest';
import { allowCommand, STACK_LISTENER_COMMAND } from '../stackListenerCommand';

describe('allowCommand', () => {
  it('quotes the computer name for a POSIX shell', () => {
    const key = 'ab'.repeat(32);
    expect(allowCommand(key, `Kei's "PC"`)).toBe(
      `${STACK_LISTENER_COMMAND} allow ${key} --name 'Boundary on Kei'\\''s "PC"'`
    );
    expect(allowCommand(key, '$(rm -rf ~)')).toBe(
      `${STACK_LISTENER_COMMAND} allow ${key} --name 'Boundary on $(rm -rf ~)'`
    );
    expect(allowCommand(key, 'a`b')).toBe(`${STACK_LISTENER_COMMAND} allow ${key} --name 'Boundary on a\`b'`);
  });

  describe('in a renamed build', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    it('names the listener with the build’s own name', async () => {
      vi.stubGlobal('__BOUNDARY_APP_NAME__', 'Example App');
      vi.resetModules();
      const renamed = await import('../stackListenerCommand');
      expect(renamed.allowCommand('ab'.repeat(32), 'Mac')).toContain(`--name 'Example App on Mac'`);
    });
  });
});
