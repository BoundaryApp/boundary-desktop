import { type AddonStepId, isAddonScriptFailure, removalStepIds } from '../../../shared/types/addons';
import { BITWARDEN_ENTRY } from './addonCatalog';
import { StepFailed } from './addonRunState';
import { ADDON_LOCK_WAIT_MS } from './addonScript';
import type { AddonGetInput, AddonRemovalFacts } from './addonRuns';
import { readBitwardenEnabled, type BitwardenService } from './bitwardenAddon';
import {
  SCRIPT_STEP_OF,
  createScriptAddonOps,
  scriptAddonInstallerOf,
  type ScriptAddonDeps,
  type ScriptAddonOps,
  type ScriptAddonRuns,
} from './scriptAddonInstaller';
import { stackFilesAt } from '../stackHost/activeStack';

// Get, Turn off and Remove and delete data for Bitwarden (spec decisions 26 and 32), through
// `addon.sh`. Get only turns the broker on; the person connects an account in the sheet that
// opens next. Nothing restarts the assistant: `enable` and `disable` run the bootstraps and
// `vault.sh reload-plugins`, and chats started afterwards get the tools.

/** Bitwarden's own `error.step` names, on top of the shared ones. */
const STEP_OF: Record<string, AddonStepId> = { ...SCRIPT_STEP_OF, check: 'disconnect', register: 'disconnect' };

export type BitwardenInstallerDeps = ScriptAddonDeps<BitwardenService>;

export interface BitwardenInstaller extends ScriptAddonRuns {
  install(input?: AddonGetInput): Promise<void>;
  /** Disconnects every account Boundary can, then `disable` and `remove --delete-data`. */
  remove(): Promise<void>;
}

/** The removal's journaled facts: the accounts to disconnect and how many stay, as planned. */
function plannedSlugs(facts: AddonRemovalFacts): string[] {
  return Array.isArray(facts.disconnect) ? facts.disconnect : [];
}

function stayedDetail(facts: AddonRemovalFacts): string | undefined {
  const left = typeof facts.left === 'number' ? facts.left : 0;
  return left ? `${left === 1 ? 'One account' : `${left} accounts`} added at the terminal stayed. Remove them there.` : undefined;
}

export function createBitwardenInstaller(deps: BitwardenInstallerDeps): BitwardenInstaller {
  const { service } = deps;
  // The closures reach `ops`, which is assigned before any run can call them.
  const ops: ScriptAddonOps = createScriptAddonOps({
    id: 'bitwarden',
    name: BITWARDEN_ENTRY.name,
    stepOf: STEP_OF,
    deps,
    isOn: () => readBitwardenEnabled(stackFilesAt(deps.paths().root)),
    installWork: async (signal) => {
      ops.check(await service.enable({ onLine: ops.onLine, signal, lockWaitMs: ADDON_LOCK_WAIT_MS }), 'start');
    },
    removal: {
      // The accounts as the stack has them when the removal starts, journaled, so a resumed run
      // disconnects these and not ones connected since.
      plan: async () => {
        const overview = await service.refresh();
        const ours = overview.accounts.flatMap((a) => (a.slug && a.canDisconnect ? [a.slug] : []));
        return {
          steps: removalStepIds('bitwarden', { disconnect: ours.length > 0 }),
          facts: { disconnect: ours, left: overview.accounts.filter((a) => !a.canDisconnect).length },
        };
      },
      step: async (step, facts) => {
        if (step === 'disconnect') {
          for (const slug of plannedSlugs(facts)) {
            const result = await service.disconnectUnlocked(slug);
            // A slug already gone is done: an earlier run may have disconnected it.
            if (isAddonScriptFailure(result) && result.error !== 'not_found') {
              throw new StepFailed('disconnect', `Couldn’t disconnect ${slug}: ${result.error}: ${result.message}`, []);
            }
          }
        } else if (step === 'stop') {
          if (await readBitwardenEnabled(stackFilesAt(deps.paths().root))) await ops.disable('stop');
        } else if (step === 'delete-data') {
          ops.check(await deps.run('addon.sh', ['remove', 'bitwarden', '--delete-data', '--json'], { lockWaitMs: ADDON_LOCK_WAIT_MS }), 'delete-data');
          return stayedDetail(facts);
        }
      },
    },
  });

  return scriptAddonInstallerOf(ops);
}
