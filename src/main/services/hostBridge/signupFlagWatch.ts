import { errorName } from '../../../shared/utils/errorText';
/**
 * Keeps Hermes's tool list in line with a switch that lists a tool: the provider sign-up flag, and
 * the Computer access level (with its feature flag) for `host_run`. `report_signup_step` is listed
 * only while the flag is on, and Hermes lists tools again only after `reload.mcp`, so a flag change
 * updates the bridge's listing first and then reloads when a Hermes client is connected.
 */
export interface SignupFlagWatchDeps {
  /** Whether the flag is on now; a change event for another flag leaves it as it was. */
  isOn(): boolean;
  onFlagChange(listener: () => void): () => void;
  syncListing(): void;
  hermesClients(): number;
  reload(): Promise<void>;
  log(message: string, data: Record<string, unknown>): void;
  /** Names the tool in the log line. Defaults to the sign-up tool. */
  label?: string;
}

export function watchSignupFlag(deps: SignupFlagWatchDeps): () => void {
  let listed = deps.isOn();
  return deps.onFlagChange(() => {
    const now = deps.isOn();
    if (now === listed) return;
    listed = now;
    deps.syncListing();
    if (deps.hermesClients() === 0) return;
    deps.reload().catch((err: unknown) => {
      deps.log(`${deps.label ?? 'sign-up tool'} reload failed`, { error: errorName(err) });
    });
  });
}
