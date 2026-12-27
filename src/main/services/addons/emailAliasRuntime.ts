import { persistDebugLog } from '../../persistDebugLog';
import { isLocalAssistantStackMode } from '../assistant/localStackMode';
import { getStackFiles } from '../stackHost/activeStack';
import { EMAIL_ALIAS_ENTRY } from './addonCatalog';
import { checkAddonFit } from './addonFitCheck';
import { runExclusive } from './addonLock';
import { getAddonRuns } from './addonRuns';
import { createEmailAliasService, type EmailAliasService } from './emailAliasInstaller';
import type { AliasDeps } from './emailAliases';
import type { ScriptAddonDeps } from './scriptAddonInstaller';
import { runOnStack, stackPaths } from './stackScripts';

// Email aliases on the live stack (stackScripts.ts runs the scripts).

/** Account names, codes and counts only: no key, alias or site. */
const log = (message: string, data: Record<string, unknown>) => persistDebugLog('addons', `email-alias ${message}`, data);

const service: EmailAliasService = createEmailAliasService({ paths: stackPaths, run: runOnStack, log });

export function createDefaultEmailAliasInstallerDeps(): ScriptAddonDeps<EmailAliasService> {
  return {
    service,
    run: runOnStack,
    paths: stackPaths,
    checkFit: async () => (await checkAddonFit(EMAIL_ALIAS_ENTRY)).fit,
    isLocalStack: isLocalAssistantStackMode,
    exclusive: runExclusive,
    runs: getAddonRuns(),
    log,
  };
}

export function getAliasDeps(): AliasDeps {
  return { run: runOnStack, files: getStackFiles, enable: () => service.enable(), exclusive: runExclusive, log };
}
