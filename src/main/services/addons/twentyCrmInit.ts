import type { TwentyWorkspace } from '../../../shared/types/addons';
import { getAssistantStackAccess, reloadHermesForAddons } from '../assistant/AssistantStackService';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { persistDebugLog } from '../../persistDebugLog';
import { stackFilesAt } from '../stackHost/activeStack';
import type { StackCommands } from '../stackHost/types';
import { runAddonScript, type AddonScriptOutcome } from './addonScript';
import { listTwentyWorkspaces } from './twentyWorkspaces';
import type { IpcResult } from '../../../shared/ipc/result';
import { THIS_HOST_TITLE } from '../../thisHost';

/**
 * The stack's v0.3.18 upgrade hook reports `needs_user` `twenty-crm-init` after Twenty moves to
 * v2.60.3: `crm init --rotate` re-applies the read-only role's per-object permissions and mints
 * the stack's own Hermes keys again, then Hermes reloads to read them. The stack's hint says
 * `make crm-init ROTATE=1` and `make hermes-reload`, whose plain `docker compose` doesn't reach
 * Boundary's compose project, so Boundary runs `crm.sh init` with its script environment and
 * reloads Hermes itself.
 *
 * Without `--rotate`, init on a workspace that has both keys stops before the roles step, so the
 * permissions wouldn't change. Rotation revokes only keys named for the two roles (the stack's
 * `revoke_keys_named`); keys minted for Circle members carry the member's name and stay valid.
 */

export type TwentyRekeyResult =
  | { ok: true; slugs: string[] }
  | {
      ok: false;
      /**
       * `no-twenty`: no local workspace is stored. `twenty-off`: the local instance is off
       * (TWENTY_LOCAL_ENABLED). `failed`: crm.sh failed. `reload-failed`: the keys changed but
       * Hermes didn't reload, so it still holds the revoked ones.
       */
      reason: 'no-twenty' | 'twenty-off' | 'failed' | 'reload-failed';
      message: string;
    };

export interface TwentyRekeyDeps {
  root(): string | null;
  listWorkspaces(root: string): Promise<TwentyWorkspace[]>;
  /** The stack's script environment with the `crm` profile. */
  scriptEnv(): Promise<NodeJS.ProcessEnv>;
  runScript: StackCommands['runScript'];
  run?: typeof runAddonScript;
  reloadHermes(): Promise<IpcResult>;
  /** Metadata only: no key or password reaches it. */
  log(message: string, details: Record<string, unknown>): void;
}

/** crm.sh's done line when TWENTY_LOCAL_ENABLED is off: init does nothing. */
const LOCAL_OFF = 'local instance off';

function failureText(outcome: Exclude<AddonScriptOutcome, { kind: 'done' }>): string {
  if (outcome.kind === 'error') return outcome.message || outcome.error;
  const tail = outcome.logTail.at(-1);
  return `crm.sh init exited with code ${outcome.code}${tail ? `: ${tail}` : ''}`;
}

/** Runs `crm.sh init --slug S --rotate --json` for each local workspace, then reloads Hermes. */
export async function rekeyLocalTwenty(deps: TwentyRekeyDeps): Promise<TwentyRekeyResult> {
  const root = deps.root();
  const slugs = root ? (await deps.listWorkspaces(root)).filter((w) => w.local).map((w) => w.slug) : [];
  if (slugs.length === 0) {
    deps.log('twenty rekey skipped', { reason: 'no-twenty' });
    return { ok: false, reason: 'no-twenty', message: `${THIS_HOST_TITLE} has no Twenty workspace of its own, so there’s nothing to update.` };
  }
  const run = deps.run ?? runAddonScript;
  const env = await deps.scriptEnv();
  for (const slug of slugs) {
    const startedAt = Date.now();
    const outcome = await run({
      runScript: deps.runScript,
      script: 'crm.sh',
      args: ['init', '--slug', slug, '--rotate', '--json'],
      env,
    });
    if (outcome.kind === 'done' && outcome.done.message === LOCAL_OFF) {
      deps.log('twenty rekey skipped', { reason: 'twenty-off', slug });
      return { ok: false, reason: 'twenty-off', message: 'Twenty is turned off. Turn it on in Services, then try again.' };
    }
    if (outcome.kind !== 'done') {
      deps.log('twenty rekey failed', {
        slug,
        ms: Date.now() - startedAt,
        outcome: outcome.kind,
        ...(outcome.kind === 'error' ? { error: outcome.error } : { code: outcome.code }),
      });
      return { ok: false, reason: 'failed', message: failureText(outcome) };
    }
    deps.log('twenty rekey init done', { slug, ms: Date.now() - startedAt });
  }
  const reload = await deps.reloadHermes();
  if (!reload.success) {
    deps.log('twenty rekey reload failed', { slugs });
    return {
      ok: false,
      reason: 'reload-failed',
      message: `Twenty’s keys were replaced, but the agent didn’t restart to use them: ${reload.error ?? 'unknown error'}`,
    };
  }
  deps.log('twenty rekey done', { slugs });
  return { ok: true, slugs };
}

/** `rekeyLocalTwenty` on the active stack. */
export function rekeyLocalTwentyOnStack(): Promise<TwentyRekeyResult> {
  return rekeyLocalTwenty({
    root: () => tryResolveAssistantRoot().root ?? null,
    listWorkspaces: (root) => listTwentyWorkspaces(stackFilesAt(root)),
    scriptEnv: () => getAssistantStackAccess().scriptEnv(['crm']),
    runScript: (script, args, options) => getAssistantStackAccess().runScript(script, args, options),
    reloadHermes: reloadHermesForAddons,
    log: (message, details) => persistDebugLog('addons', message, details),
  });
}
