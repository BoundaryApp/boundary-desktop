import Store from 'electron-store';
import { persistDebugLog } from '../../../persistDebugLog';
import { broadcast } from '../../windows';
import { LoginSaves, type LoginSavesState } from './loginSaves';

// The login saves on the live stack, kept in their own file. The Bitwarden service is imported when
// it is needed: it reaches the stack's lifecycle, which this module's callers are part of.

const bitwarden = async () => (await import('../../addons/bitwardenRuntime')).getBitwardenService();

let shared: LoginSaves | null = null;

export function getLoginSaves(): LoginSaves {
  if (!shared) {
    const store = new Store<LoginSavesState>({ name: 'login-saves', defaults: { records: [], items: [], last: null } });
    shared = new LoginSaves({
      load: () => ({ records: store.get('records'), items: store.get('items'), last: store.get('last') }),
      save: (state) => store.set(state),
      bitwarden: {
        accounts: async () => (await bitwarden()).saveAccounts(),
        saveLogin: async (input) => (await bitwarden()).saveLogin(input),
        refresh: async () => (await bitwarden()).refresh(),
      },
      onChange: (notes) => broadcast('hermes-chat:login-saves-changed', notes),
      log: (message, data) => persistDebugLog('login-saves', message, data),
    });
  }
  return shared;
}
