import { describe, expect, it, vi } from 'vitest';
import { copyLightragWebuiPassword, readLightragWebuiPassword } from '../lightragSignIn';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import { fakeSecretClipboard } from './secretClipboardFake';

// Stack v0.3.22: setup.sh writes LIGHTRAG_WEBUI_PASSWORD with set_env_if_placeholder (16 random
// bytes, hex); .env.example ships `change-me-generate-with-openssl-rand-hex-16`.
describe('LightRAG WebUI sign-in', () => {
  const env = (lines: string) => createFakeStackFiles({ 'stack:.env': lines });

  it('reads the password setup.sh wrote', async () => {
    expect(await readLightragWebuiPassword(env('LIGHTRAG_WEBUI_PASSWORD=0a1b2c3d4e5f\n'))).toBe('0a1b2c3d4e5f'); // gitleaks:allow
  });

  it('reads no password when it is empty, a placeholder, or missing', async () => {
    expect(await readLightragWebuiPassword(env('LIGHTRAG_WEBUI_PASSWORD=\n'))).toBeNull();
    expect(
      await readLightragWebuiPassword(env('LIGHTRAG_WEBUI_PASSWORD=change-me-generate-with-openssl-rand-hex-16\n'))
    ).toBeNull();
    expect(await readLightragWebuiPassword(env('LIGHTRAG_API_KEY=k\n'))).toBeNull();
    expect(await readLightragWebuiPassword(createFakeStackFiles({}))).toBeNull();
  });

  it('copies the password, cleared after 60 s', async () => {
    const clipboard = fakeSecretClipboard();
    const setTimer = vi.fn();
    expect(await copyLightragWebuiPassword({ files: env('LIGHTRAG_WEBUI_PASSWORD=pw-from-setup\n'), clipboard, setTimer })).toBe(
      true
    );
    expect(clipboard.writeSecret).toHaveBeenCalledWith('pw-from-setup');
    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 60_000);
  });

  it('copies nothing without a password', async () => {
    const clipboard = fakeSecretClipboard();
    expect(await copyLightragWebuiPassword({ files: env(''), clipboard })).toBe(false);
    expect(clipboard.writeSecret).not.toHaveBeenCalled();
  });
});
