import { shell } from 'electron';
import { handleResult } from './ipc';
import { errorName, errorText } from '../shared/utils/errorText';
import { persistDebugLog } from './persistDebugLog';
import type { IpcResult } from '../shared/ipc/result';

/** Open `url` in the system browser. Anything but an http(s) URL is refused. */
export async function openHttpUrlExternally(
  url: unknown
): Promise<IpcResult> {
  let protocol: string | undefined;
  try {
    protocol = typeof url === 'string' ? new URL(url).protocol : undefined;
  } catch {
    protocol = undefined;
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { success: false, error: 'Only http and https links can be opened.' };
  }
  try {
    await shell.openExternal(url as string);
    return { success: true };
  } catch (error) {
    // Class only: the message can quote the URL, which can carry a sign-in token.
    persistDebugLog('ipc', 'open url failed', { error: errorName(error) });
    return { success: false, error: errorText(error) };
  }
}

export function registerUrlHandlers(): void {
  handleResult('urls:open-url', (_event, url: unknown) => openHttpUrlExternally(url));
}
