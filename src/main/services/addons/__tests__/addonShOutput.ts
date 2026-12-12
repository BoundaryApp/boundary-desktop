import type { AddonScriptLine, AddonScriptOutcome } from '../addonScript';

// The last line of the stack's `--json` scripts, as the add-on fakes return it. Checked in the
// pinned stack, v0.3.20:
// - scripts/lib/addon-events.sh `ev_done` prints addon.sh's done line as
//   {"phase":"done","id":ID,"action":ACTION,"restart":[...],"mcp":[...]} and then, when set,
//   "account", "message", "result" and "replaced":true. `restart` is always empty.
// - `ev_error` prints {"phase":"error","error":CODE,"step":STEP|null,"message":...,"logTail":[...]}
//   with "rolledBack", "target", "retryAfter" and "holder" when set.
// - scripts/lib/addon_cli.py `cmd_plan_remove` refuses `remove --delete-data` on an enabled
//   add-on with "<id> is enabled; disable it first"; addon.sh's `cli_checked` turns that into
//   a bad_input error line with "step": null.
// budget.sh and vault.sh print done and error lines of the same shape with their own helpers
// and their own fields, so their fakes use scriptDone and scriptError.
// test:stack bitwardenAddon.stack.test.ts runs the real addon.sh for the refusal and the
// disable and remove done lines.

/** Fields `ev_done` adds after `mcp` when they are set. */
export interface AddonDoneExtra {
  mcp?: string[];
  account?: string;
  message?: string;
  result?: Record<string, unknown>;
  replaced?: true;
}

/** addon.sh's done line for `action` on add-on `id`. */
export function addonDone(id: string, action: string, extra: AddonDoneExtra = {}, lines: AddonScriptLine[] = []): AddonScriptOutcome {
  const { mcp = [], ...rest } = extra;
  return { kind: 'done', done: { phase: 'done', id, action, restart: [], mcp, ...rest }, lines };
}

/** addon.sh's done line as the JSON text it prints, for fakes that feed the parser raw lines. */
export function addonDoneLine(id: string, action: string, extra: AddonDoneExtra = {}): string {
  const outcome = addonDone(id, action, extra);
  return JSON.stringify(outcome.kind === 'done' ? outcome.done : null);
}

/** A done line with only the given fields, for budget.sh and vault.sh commands. */
export function scriptDone(fields: Record<string, unknown> = {}, lines: AddonScriptLine[] = []): AddonScriptOutcome {
  return { kind: 'done', done: { phase: 'done', ...fields }, lines };
}

/** An error line. `step` is null for a failure before any step, as `ev_error` prints it. */
export function scriptError(
  error: string,
  message: string,
  extra: { step?: string | null; retryAfter?: number; logTail?: string[]; lines?: AddonScriptLine[] } = {}
): AddonScriptOutcome {
  return {
    kind: 'error',
    error,
    message,
    step: extra.step ?? null,
    logTail: extra.logTail ?? [],
    lines: extra.lines ?? [],
    ...(extra.retryAfter ? { retryAfter: extra.retryAfter } : {}),
  };
}

/** `remove <id> --delete-data` while the add-on is enabled. */
export function addonRemoveRefusal(id: string): AddonScriptOutcome {
  return scriptError('bad_input', `${id} is enabled; disable it first`);
}
