import type { StackFiles } from '../stackHost/types';
import type { PlainOutcome } from './addonScript';
import { vikunjaInstancesSupported } from './vikunjaAddon';

// From stack v0.3.21 (scripts/up.sh, scripts/todo.sh cmd_ensure/cmd_prepare/cmd_migrate) the
// stack's own start runs `todo.sh ensure` before `docker compose up`. While the `todo` profile or
// `VIKUNJA_LOCAL_ENABLED` is on, it registers Vikunja's database schema, creates
// `<data root>/addons/vikunja/proxy` (which vikunja-proxy bind-mounts read-only) and runs
// `todo.sh migrate`: that moves VIKUNJA_USERNAME, VIKUNJA_PASSWORD and both MCP tokens from `.env`
// into instance `main`, writes the proxy's login map, and only then removes the four variables.
// Until `main` is stored the Hermes bootstraps keep the old `todos` server. Boundary runs compose
// itself, so it runs `ensure` before each `up`, as `up.sh` does. `ensure` is a no-op with Todo
// lists off and safe to repeat.

export interface VikunjaPrepareDeps {
  files: () => StackFiles;
  run: (args: string[]) => Promise<PlainOutcome>;
  /** Exit codes only: no path, account or token. */
  log: (message: string, data: Record<string, unknown>) => void;
}

/**
 * Runs `todo.sh ensure` on a stack with list stores. A failure is logged and the start goes on:
 * Hermes then keeps the old `todos` server and its `.env` tokens, and Todo lists' own start shows
 * what is wrong.
 */
export async function prepareVikunjaBeforeUp(deps: VikunjaPrepareDeps): Promise<void> {
  if (!(await vikunjaInstancesSupported(deps.files()))) return;
  const started = Date.now();
  const outcome = await deps.run(['ensure']);
  deps.log('todo ensure', { code: outcome.code, ms: Date.now() - started });
}
