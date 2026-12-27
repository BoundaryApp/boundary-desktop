import { EMAIL_ALIAS_ENTRY } from './addonCatalog';
import { enableAddon, type AddonScriptLine, type AddonScriptOutcome } from './addonScript';
import { readEmailAliasEnabled } from './emailAliasAddon';
import { SCRIPT_STEP_OF, createEnableRemoveInstaller, type EnableRemoveInstaller, type ScriptAddonDeps } from './scriptAddonInstaller';
import { stackFilesAt } from '../stackHost/activeStack';

// Turn on, Turn off and Remove and delete data for Email aliases, through `addon.sh`. The first
// connect turns it on itself (emailAliases.ts). `remove --delete-data` deletes the stored accounts
// and keys; aliases stay on the service.

export interface EmailAliasService {
  /** `addon.sh enable email-alias --json`, under the caller's lock. */
  enable(options?: { onLine?: (l: AddonScriptLine) => void }): Promise<AddonScriptOutcome>;
  refresh(): Promise<{ enabled: boolean }>;
}

export function createEmailAliasService(deps: Pick<ScriptAddonDeps<unknown>, 'paths' | 'run' | 'log'>): EmailAliasService {
  return {
    enable: (options = {}) => enableAddon(deps, 'email-alias', { onLine: options.onLine }),
    refresh: async () => ({ enabled: await readEmailAliasEnabled(stackFilesAt(deps.paths().root)) }),
  };
}

export type EmailAliasInstaller = EnableRemoveInstaller;

export function createEmailAliasInstaller(deps: ScriptAddonDeps<EmailAliasService>): EmailAliasInstaller {
  return createEnableRemoveInstaller({
    id: 'email-alias',
    name: EMAIL_ALIAS_ENTRY.name,
    stepOf: SCRIPT_STEP_OF,
    deps,
    isEnabled: () => readEmailAliasEnabled(stackFilesAt(deps.paths().root)),
    afterEnable: async () => {},
    afterDisable: async () => {},
  });
}
