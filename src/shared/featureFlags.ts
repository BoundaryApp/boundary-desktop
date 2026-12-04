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
