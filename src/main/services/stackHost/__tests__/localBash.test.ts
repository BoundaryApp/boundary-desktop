import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLocalScript, SCRIPT_NOT_STARTED } from '../localScript';
import { stackBashCommand, WINDOWS_BASH_MISSING } from '../localBash';

const realPlatform = process.platform;

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
});

describe('stackBashCommand', () => {
  it('uses bash from PATH on macOS and Linux', () => {
    expect(stackBashCommand({}, 'darwin', () => false)).toBe('bash');
    expect(stackBashCommand({}, 'linux', () => false)).toBe('bash');
  });

  it('finds Git Bash on Windows and skips the WSL launcher in System32', () => {
    const present = new Set([
      'C:\\Windows\\System32\\bash.exe',
      'C:\\Program Files\\Git\\bin\\bash.exe',
    ]);
    expect(
      stackBashCommand(
        { Path: 'C:\\Windows\\System32;C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps' },
        'win32',
        (file) => present.has(file)
      )
    ).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
  });

  it('prefers a bash on Path, such as Git\'s usr\\bin', () => {
    const present = new Set(['D:\\Git\\usr\\bin\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe']);
    expect(stackBashCommand({ PATH: 'D:\\Git\\usr\\bin' }, 'win32', (file) => present.has(file))).toBe(
      'D:\\Git\\usr\\bin\\bash.exe'
    );
  });

  it('returns null on Windows without Git Bash', () => {
    expect(stackBashCommand({ Path: 'C:\\Windows\\System32' }, 'win32', () => false)).toBeNull();
  });
});

describe('runLocalScript on Windows without Git Bash', () => {
  it('says what to install and does not start anything', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const spawnImpl = vi.fn();
    const stderr: string[] = [];
    const code = await runLocalScript(
      'C:\\stack',
      'scripts/addon.sh',
      ['install', 'x'],
      {
        // Runners have Git Bash under the real Program Files.
        env: { Path: 'Z:\\nowhere', ProgramW6432: 'Z:\\nowhere' },
        timeoutMs: 1_000,
        timeoutLine: 'timed out',
        onStdout: () => undefined,
        onStderr: (line) => stderr.push(line),
      },
      spawnImpl as never
    );
    expect(code).toBe(SCRIPT_NOT_STARTED);
    expect(stderr).toEqual([WINDOWS_BASH_MISSING]);
    expect(spawnImpl).not.toHaveBeenCalled();
  });
});
