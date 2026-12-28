import { persistDebugLog } from '../../persistDebugLog';
import { bitwardenSecretsDir } from '../addons/bitwardenFolders';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import {
  credentialClientUrl,
  CredentialTokens,
  removeCredentialClientFiles,
  writeCredentialClientFiles,
} from './credentialClient';
import { errorName } from '../../../shared/utils/errorText';
import { createSerialQueue } from '../../../shared/utils/serialQueue';

/**
 * The relay's credential client (ADR 0065): its token for this run of the bridge, the port its
 * endpoint names, and its two files in the Bitwarden add-on's `secrets` folder. Writes run one
 * after another, so a removal never lands after a later write.
 */
let credentialTokens: CredentialTokens | null = null;
let credentialPort: number | null = null;
const credentialWrites = createSerialQueue();

/** Where the Bitwarden broker mounts `/secrets`, or null with no stack. */
async function credentialFolder(): Promise<string | null> {
  const { root } = tryResolveAssistantRoot();
  return root ? bitwardenSecretsDir(root) : null;
}

/**
 * Bring the two files in line with the bridge: its endpoint and current token while it runs,
 * nothing while it doesn't. Nothing is written when the add-on's folder doesn't exist. The log
 * names the outcome and the port, never a value. Never throws.
 */
function syncCredentialFiles(reason: string): Promise<void> {
  const token = credentialTokens?.current ?? null;
  const port = credentialPort;
  return credentialWrites(async () => {
    try {
      const dir = await credentialFolder();
      if (!dir) return;
      if (!token || port === null) {
        await removeCredentialClientFiles(dir);
        persistDebugLog('host-bridge', 'credential client files removed', { reason });
        return;
      }
      const result = await writeCredentialClientFiles(dir, { url: credentialClientUrl(port), token });
      persistDebugLog('host-bridge', 'credential client files', { reason, result, port });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      persistDebugLog('host-bridge', 'credential client files not written', {
        reason,
        error: code ?? (errorName(err)),
      });
    }
  });
}

/** Write the files again, as after the add-on's folders are made or the stack is applied. */
export function refreshCredentialClientFiles(): Promise<void> {
  return syncCredentialFiles('refresh');
}

/** The credential tokens the running bridge accepts, for masking a report. */
export async function currentCredentialClientTokens(): Promise<string[]> {
  return credentialTokens?.accepted ?? [];
}

/**
 * A new bridge process: its own credential tokens, replacing the last bridge's. `onAccepted` gets
 * the accepted list after each rotation or end of a grace period; a rotation also rewrites the files.
 */
export function beginCredentialClient(onAccepted: (accepted: string[]) => void): CredentialTokens {
  credentialTokens?.stop();
  const credentials = new CredentialTokens({
    onChange: (accepted, current) => {
      onAccepted(accepted);
      // The end of a grace period changes only what the bridge accepts, not the file.
      if (current !== lastWritten) {
        lastWritten = current;
        persistDebugLog('host-bridge', 'credential token rotated', {});
        void syncCredentialFiles('rotated');
      }
    },
  });
  let lastWritten = credentials.current;
  credentialTokens = credentials;
  return credentials;
}

/** The bridge that owns `credentials` is listening on `port`: start rotating and write the files. */
export function credentialClientReady(credentials: CredentialTokens, port: number): void {
  if (credentialTokens !== credentials) return;
  credentialPort = port;
  credentials.start();
  void syncCredentialFiles('bridge ready');
}

/**
 * The bridge is gone: its credential token stops being accepted, so its files go too. With
 * `credentials`, only when they are still the current bridge's.
 */
export function endCredentialClient(reason: string, credentials?: CredentialTokens): Promise<void> {
  if (credentials && credentialTokens !== credentials) return Promise.resolve();
  credentialTokens?.stop();
  credentialTokens = null;
  credentialPort = null;
  return syncCredentialFiles(reason);
}
