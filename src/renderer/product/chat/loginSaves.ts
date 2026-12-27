import type { LoginSaveNote } from '../../../shared/types/loginSaves';
import { createIpcStore, followMain, useIpcStore } from '../../lib/ipcStore';

/** The notes for logins being saved to Bitwarden, in every chat. Main keeps them across a restart. */
const notes = createIpcStore<LoginSaveNote[]>({
  initial: [],
  start: (store) =>
    followMain(store, {
      read: () => window.electronAPI.hermesChat.listLoginSaves(),
      onChange: (apply) => window.electronAPI.hermesChat.onLoginSavesChanged(apply),
    }),
});

export const useLoginSaveNotes = (): LoginSaveNote[] => useIpcStore(notes);
