import {
  ALL_STACK_CAPABILITIES,
  SSH_STACK_CAPABILITIES,
  STACK_CAPABILITY_MISSING_TEXT,
  type StackCapability,
  type StackHostCapabilities,
} from '../../../shared/stackCapabilities';
import { getCallbackState } from './callbackState';
import { StackCapabilityMissing } from './capabilityMissing';
import { isRemoteStackLocation } from './stackHostLocation';

export { StackCapabilityMissing } from './capabilityMissing';

/**
 * What the stack this session talks to can do (ADR 0062 §4). It comes from the stored location,
 * not an open host, so features can ask before the stack is installed or connected. The local
 * host has every capability, an SSH host {@link SSH_STACK_CAPABILITIES} (`createSshStackHost` reports the same)
 * with `hostCallbacks` on while the last callback probe found it on (`getCallbackState`); tests
 * replace this module to turn one off.
 */
export function getStackCapabilities(): StackHostCapabilities {
  if (!isRemoteStackLocation()) return { ...ALL_STACK_CAPABILITIES };
  return { ...SSH_STACK_CAPABILITIES, hostCallbacks: getCallbackState()?.state === 'on' };
}

export function hasStackCapability(capability: StackCapability): boolean {
  return getStackCapabilities()[capability];
}

/** Throws {@link StackCapabilityMissing} when the stack host lacks `capability`. */
export function requireStackCapability(capability: StackCapability): void {
  if (!hasStackCapability(capability)) throw new StackCapabilityMissing(capability);
}

/** What a feature says when the stack host lacks `capability`, or null when it has it. */
export function stackCapabilityRefusal(capability: StackCapability): string | null {
  return hasStackCapability(capability) ? null : STACK_CAPABILITY_MISSING_TEXT[capability];
}
