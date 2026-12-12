/**
 * Whether the confidential pool is available (ADR 0047). With it on, NEAR AI, Prem, Tinfoil,
 * Privatemode and Venice use their real adapters, which contact those providers, and the other catalog entries
 * (Chutes, Phala) use the scripted stand-ins from `createDevAdapter`.
 *
 * An unpackaged run has it on unless `BOUNDARY_CONFIDENTIAL_POOL` is set. Otherwise `flagOn` decides:
 * the `BOUNDARY_CONFIDENTIAL_POOL` feature flag, where the variable set to `1` turns it on, any other
 * value turns it off, and unset leaves the Settings switch as it was at launch.
 */
export function confidentialPoolEnabled(env: NodeJS.ProcessEnv, isPackaged: boolean, flagOn: () => boolean): boolean {
  if (!isPackaged && !env.BOUNDARY_CONFIDENTIAL_POOL?.trim()) return true;
  return flagOn();
}
