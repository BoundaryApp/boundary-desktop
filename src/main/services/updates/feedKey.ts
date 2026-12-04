import Store from 'electron-store';
import { persistDebugLog, serializeError } from '../../persistDebugLog';
import { decryptFromBase64, encryptToBase64 } from '../secrets/osEncryption';
import type { FeedKey, UpdateStore, UpdateStoreShape } from './UpdateService';

/** The personal key for a gated update feed, kept encrypted in the updater's settings file. */
export function storedFeedKey(store: UpdateStore): FeedKey {
  return {
    stored: () => Boolean(store.get('feedKey')),
    read: async () => {
      const encrypted = store.get('feedKey');
      if (!encrypted) return null;
      try {
        return await decryptFromBase64(encrypted, (next) => store.set('feedKey', next));
      } catch (error) {
        persistDebugLog('updates', 'update key unreadable', serializeError(error));
        return null;
      }
    },
    write: async (key) => store.set('feedKey', await encryptToBase64(key)),
  };
}

/** The stored update key, read from the updater's settings file. For masking only. */
export function readStoredFeedKey(): Promise<string | null> {
  return storedFeedKey(new Store<UpdateStoreShape>({ name: 'updates' })).read();
}
