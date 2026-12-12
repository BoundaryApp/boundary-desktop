/**
 * Experimental features a build can let people switch on in Settings. Each is also an environment
 * variable: set to `1` it turns the feature on, set to anything else it turns it off, and either
 * way it overrides the stored switch.
 */
export const FEATURE_FLAGS = [
  {
    name: 'BOUNDARY_STACK_CALLBACKS',
    label: 'Callbacks from a stack on another computer',
    description:
      'When the agent stack runs on another computer over SSH, checks whether its containers can reach this one.',
    /** The check runs when the SSH connection opens. */
    restart: true,
  },
  {
    name: 'BOUNDARY_INFRA_OVERVIEW',
    label: 'Infrastructure overview',
    description:
      'Lists servers and services on your connected cloud accounts, with their health and this month’s spend.',
    /** Its handlers and scheduled syncs start with the app. */
    restart: true,
  },
  {
    name: 'BOUNDARY_PROVIDER_SIGNUP',
    label: 'Agent sign-up for model providers',
    description:
      'Adds Have the agent sign me up to catalog providers on the Inference screen. The agent creates the account and hands the key to Boundary.',
    restart: false,
  },
  {
    name: 'BOUNDARY_CONFIDENTIAL_POOL',
    label: 'Confidential providers',
    description:
      'Adds Confidential providers to Inference → Model sources: NEAR AI, Prem, Tinfoil, Privatemode and Venice, with your own key at each, pooled by model and routed to the cheapest one that meets your minimum level. Chutes and Phala are test stand-ins that never contact those providers.',
    /** The router and the pool's store are set up when the app starts. */
    restart: true,
  },
  {
    name: 'BOUNDARY_HOST_RUN',
    label: 'Agent commands on this computer',
    description:
      'Adds Commands on this Mac to Settings → Computer access, where you can let the agent run commands without asking. When a command changes files, the originals are kept for 7 days so you can undo it; changes that can’t be undone aren’t made. Network access and private folders such as mail and keychains stay blocked.',
    restart: false,
  },
] as const satisfies readonly FeatureFlagInfo[];

export interface FeatureFlagInfo {
  /** The environment variable, which is also the flag's id. */
  name: string;
  label: string;
  /** One line on what turning it on does. */
  description: string;
  /** Whether a change takes effect only after the app restarts. */
  restart: boolean;
}

export type FeatureFlagName = (typeof FEATURE_FLAGS)[number]['name'];

export function isFeatureFlagName(value: unknown): value is FeatureFlagName {
  return typeof value === 'string' && FEATURE_FLAGS.some((flag) => flag.name === value);
}

/** One flag as Settings shows it. */
export interface FeatureFlagState extends FeatureFlagInfo {
  name: FeatureFlagName;
  /** Whether the feature is on now: the environment variable when set, else the stored switch. */
  on: boolean;
  /** True when the environment variable is set, so the switch has no effect. */
  fromEnv: boolean;
}

export interface FeatureFlagsView {
  flags: FeatureFlagState[];
  /** True when a flag that needs a restart is on or off differently from when the app started. */
  restartNeeded: boolean;
}
