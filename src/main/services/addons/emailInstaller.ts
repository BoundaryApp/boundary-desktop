import { isEmailSlug, missingSettingsMessage } from '../../../shared/emailAccount';
import { removalStepIds } from '../../../shared/types/addons';
import { EMAIL_ENTRY } from './addonCatalog';
import { StepFailed } from './addonRunState';
import { ADDON_LOCK_WAIT_MS } from './addonScript';
import { readEmailFlags, type EmailService } from './emailAddon';
import {
  SCRIPT_STEP_OF,
  createScriptAddonOps,
  scriptAddonInstallerOf,
  type ScriptAddonDeps,
  type ScriptAddonOps,
  type ScriptAddonRuns,
} from './scriptAddonInstaller';
import { stackFilesAt } from '../stackHost/activeStack';

// Get, Turn off, Turn on and Remove and delete data for email (stack v0.3.13), through
// `addon.sh`. The account is already saved when Get runs: the sheet saves it and its mailboxes
// first, so Get only turns the add-on on, which starts the indexer on its first pass.
// Nothing restarts the assistant: `enable` and `disable` run the bootstraps and reload the
// plugins, and chats started afterwards get the tools.

export type EmailInstallerDeps = ScriptAddonDeps<EmailService>;

export interface EmailInstaller extends ScriptAddonRuns {
  /**
   * Get: turns email on; the first pass starts in the background. `account` is only validated as
   * a slug: `enable` turns on every saved account, not just this one.
   */
  install(account: string): Promise<void>;
  /** `disable` when on, then `remove email --delete-data`. */
  remove(): Promise<void>;
}

export function createEmailInstaller(deps: EmailInstallerDeps): EmailInstaller {
  const { service } = deps;
  // The closures reach `ops`, which is assigned before any run can call them.
  const ops: ScriptAddonOps = createScriptAddonOps({
    id: 'email',
    name: EMAIL_ENTRY.name,
    stepOf: SCRIPT_STEP_OF,
    deps,
    failureText: (outcome) =>
      outcome.kind === 'error' && outcome.error === 'missing_settings' ? missingSettingsMessage(outcome.message) : null,
    isOn: async () => (await readEmailFlags(stackFilesAt(deps.paths().root))).enabled,
    installWork: async (signal) => {
      const outcome = await service.enable({ onLine: ops.onLine, signal, lockWaitMs: ADDON_LOCK_WAIT_MS });
      if (outcome.kind === 'error' && outcome.error === 'missing_settings') {
        throw new StepFailed('start', missingSettingsMessage(outcome.message), outcome.logTail);
      }
      ops.check(outcome, 'start');
    },
    removal: {
      plan: async () => ({ steps: removalStepIds('email', {}), facts: {} }),
      step: async (step) => {
        if (step === 'stop') {
          if ((await readEmailFlags(stackFilesAt(deps.paths().root))).enabled) await ops.disable('stop');
        } else if (step === 'delete-data') {
          ops.check(await deps.run('addon.sh', ['remove', 'email', '--delete-data', '--json'], { lockWaitMs: ADDON_LOCK_WAIT_MS }), 'delete-data');
        }
      },
    },
  });

  return {
    ...scriptAddonInstallerOf(ops),
    install: (account) => {
      if (!isEmailSlug(account)) return Promise.reject(new Error('Save an account before turning email on.'));
      return ops.installRun();
    },
  };
}
