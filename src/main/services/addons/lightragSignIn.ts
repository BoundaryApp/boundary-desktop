import { readStackEnv } from '../assistant/stackEnv';
import type { StackFiles } from '../stackHost/types';
import { copyThenClear, type SecretClipboard } from './secretClipboard';

/** Values `setup.sh`'s `set_env_if_placeholder` treats as unset. */
const PLACEHOLDER = /^(change-me|change_me)/;

/**
 * LightRAG's WebUI sign-in (stack v0.3.22, LightRAG v1.5.8). The WebUI no longer takes the API key;
 * compose turns `LIGHTRAG_WEBUI_PASSWORD` into `AUTH_ACCOUNTS=admin:<password>`. `setup.sh`
 * generates it with `set_env_if_placeholder`, which Boundary's pin move runs, so the value in the
 * stack's `.env` is the one LightRAG uses. An empty or placeholder value means no account: the
 * WebUI shows its setup page. The user name is always `admin`.
 */
export async function readLightragWebuiPassword(files: StackFiles): Promise<string | null> {
  const value = (await readStackEnv(files, 'stack', '.env')).LIGHTRAG_WEBUI_PASSWORD ?? '';
  return value === '' || PLACEHOLDER.test(value) ? null : value;
}

/** Copies the WebUI password, cleared after 60 s. False when the stack has none. */
export async function copyLightragWebuiPassword(deps: {
  files: StackFiles;
  clipboard: SecretClipboard;
  setTimer?: (fn: () => void, ms: number) => unknown;
}): Promise<boolean> {
  const password = await readLightragWebuiPassword(deps.files);
  if (!password) return false;
  await copyThenClear(deps.clipboard, password, deps.setTimer);
  return true;
}
