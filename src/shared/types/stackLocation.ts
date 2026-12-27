import { MAC_CALENDARS_FEATURE, STACK_CAPABILITY_FEATURES, type StackCapability } from '../stackCapabilities';
import type { ListenerVia, SshKeyRef, SshStackHostLocation, StackHostLocation } from './stackHostLocation';
import { joinNames } from '../utils/format';
import type { IpcOutcome } from '../ipc/result';

/**
 * What the stack location form holds before a check (remote stack plan, phase 5). The host key
 * fingerprint travels apart from it: the form keeps the one the user confirmed, and main picks
 * the stored one only for the stored host and port.
 */
export interface SshLocationDraft {
  host: string;
  port: number;
  /** Reach the host through its HyperDHT listener; `port` is then unused. */
  via?: ListenerVia;
  user: string;
  key: SshKeyRef;
  /** Absolute, on that computer. */
  stackFolder: string;
}

/**
 * What **Check connection** found. Results that reached the stack folder carry the location with
 * its confirmed fingerprint, which the page passes back unchanged to install, upgrade or switch.
 */
export type StackLocationCheck =
  /** Connected at the pin, and Hermes's health answers. */
  | { kind: 'ready'; label: string; host: string; version: string; location: SshStackHostLocation }
  /**
   * Connected at the pin with the engine up, but Hermes's health didn't answer within the check's
   * wait: the stack is stopped or still starting. An engine that's down fails to open instead
   * (`host_failed` with `engine_down`).
   */
  | { kind: 'not_answering'; label: string; host: string; location: SshStackHostLocation }
  | { kind: 'host_key_unconfirmed'; label: string; host: string; fingerprint: string }
  | { kind: 'host_key_changed'; label: string; host: string; confirmed: string; fingerprint: string }
  | { kind: 'needs_install'; label: string; host: string; folder: string; version: string; location: SshStackHostLocation }
  | {
      kind: 'needs_upgrade';
      label: string;
      host: string;
      /** The version there, or an empty string when unknown. */
      found: string;
      version: string;
      /** A git checkout, updated with git rather than by Boundary. */
      checkout: boolean;
      message: string;
      location: SshStackHostLocation;
    }
  | {
      kind: 'failed';
      reason: 'invalid' | 'key_unavailable' | 'connect_failed' | 'auth_failed' | 'not_a_stack' | 'host_failed' | 'listener_not_found' | 'listener_unreachable' | 'listener_refused';
      label: string;
      message: string;
    };

export interface StackInstallJobStep {
  id: string;
  label: string;
  status: 'waiting' | 'running' | 'done';
  /** A running step's live detail line, such as a step `install.sh` names that the plan doesn't. */
  detail?: string;
}

/** The install or upgrade running, or last run, on another computer. */
export interface StackInstallJobState {
  /** The location it runs against, as stored (`JSON.stringify`). */
  key: string;
  host: string;
  kind: 'install' | 'upgrade';
  version: string;
  phase: 'running' | 'done' | 'failed';
  /**
   * Set while the run waits on something: `connection` (Give up is offered) or `answer`, when it
   * couldn't tell whether the install started on the host (Try again and Give up are offered).
   */
  waiting?: 'connection' | 'answer';
  steps: StackInstallJobStep[];
  /** True once no new step came for the no-progress time, when **Stop** appears. */
  stoppable: boolean;
  /** Set while the connection that followed `install.sh` is down and Boundary reconnects. */
  reconnecting?: { since: number; attempts: number };
  result?: {
    version: string;
    needsUser: { message: string; version: string }[];
    notices: { message: string; version: string }[];
    /** A remark on how the run ended, such as that its report was gone. */
    note?: string;
  };
  error?: {
    code: string;
    message: string;
    step: string | null;
    logTail: string[];
    rolledBack: boolean;
    backup: string | null;
    runFolder: string | null;
  };
}

/** What the location page reads when it opens. */
export interface StackLocationState {
  /** The stored location; null when it doesn't parse or `fixedByEnv` is set. */
  location: StackHostLocation | null;
  /** Why the stored location couldn't be read. */
  storedError: string | null;
  /** `BOUNDARY_ASSISTANT_ROOT` names the stack folder, so the location can't change here. */
  fixedByEnv: boolean;
  /** The stack version this build needs. */
  version: string;
  job: StackInstallJobState | null;
}

export type StackLocationSwitchResult = IpcOutcome;

/** Starting or following a stack install: the job as it started. */
export type StackInstallStartResult = IpcOutcome<{ job: StackInstallJobState }>;

/** This install's public link key and the command that lets it in on the stack's computer. */
export type StackLinkKeyResult = IpcOutcome<{ publicKey: string; allowCommand: string }>;

const INSTALL_STEP_LABELS: Record<string, string> = {
  check: 'Check that computer',
  fetch: 'Check the download',
  verify: 'Check the download',
  files: 'Put the files in place',
  stop: 'Stop the stack',
  backup: 'Back up',
  setup: 'Set up',
  upgrade: 'Run the upgrade steps',
  start: 'Start',
  doctor: 'Check the stack',
};

/**
 * The steps a run is expected to show, waiting until they start: Boundary's `download` and
 * `copy`, then the steps `install.sh` (v0.3.16 and v0.3.17) reports when given `--tarball`. A
 * fresh install copies the files, sets up and starts; an upgrade stops, backs up, copies, sets
 * up and runs `upgrade.sh`, which starts the stack. Both end with `doctor`.
 */
export const INSTALL_STEP_PLAN: Record<'install' | 'upgrade', readonly string[]> = {
  install: ['download', 'copy', 'check', 'verify', 'files', 'setup', 'start', 'doctor'],
  upgrade: ['download', 'copy', 'check', 'verify', 'stop', 'backup', 'files', 'setup', 'upgrade', 'doctor'],
};

/**
 * A step's name in the progress list. `download` and `copy` are Boundary's own steps before
 * `install.sh` runs; the rest are `install.sh`'s step ids at v0.3.17.
 */
export function installStepLabel(id: string, hostLabel: string, version: string): string {
  if (id === 'download') return `Download and check ${version}`;
  if (id === 'copy') return `Copy to ${hostLabel}`;
  return INSTALL_STEP_LABELS[id] ?? id;
}

/**
 * The features a stack on another computer can't offer yet, from the features of every
 * capability a remote host lacks (`STACK_CAPABILITY_FEATURES`), as one phrase for the page's note.
 * Off macOS there are no Mac calendars to miss, so `hasMacCalendars` false leaves them out.
 */
export function remoteStackMissingFeatures(hasMacCalendars: boolean): string {
  const features = (Object.keys(STACK_CAPABILITY_FEATURES) as StackCapability[])
    .flatMap((capability) => STACK_CAPABILITY_FEATURES[capability])
    .filter((feature) => hasMacCalendars || feature !== MAC_CALENDARS_FEATURE);
  const phrase = joinNames(features);
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

/** The model a stack's own `.env` names (`LLM_MODEL`, `LLM_BINDING_HOST`), each null when unset. */
export interface StackOwnModel {
  modelId: string | null;
  endpointUrl: string | null;
}
