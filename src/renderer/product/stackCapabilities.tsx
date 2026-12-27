import {
  ALL_STACK_CAPABILITIES,
  STACK_CAPABILITY_MISSING_TEXT,
  type StackCapability,
  type StackHostCapabilities,
} from '../../shared/stackCapabilities';
import { Callout } from '../components/ui/alert';
import { createIpcStore, followMain, useIpcStore } from '../lib/ipcStore';

/**
 * What the stack host can do (ADR 0062 §4), asked of main once and then kept from main's change
 * events (callbacks from an SSH host turn on after a probe). Until main answers, and when the
 * bridge has no such call (tests that stub only part of it), every capability counts as present,
 * as on the local host.
 */
const capabilitiesStore = createIpcStore<StackHostCapabilities>({
  initial: ALL_STACK_CAPABILITIES,
  start: (store) =>
    followMain(store, {
      read: () => window.electronAPI?.assistantStack?.getCapabilities?.(),
      // A missing call answers nothing.
      accept: Boolean,
      onChange: (apply) => window.electronAPI?.assistantStack?.onCapabilitiesChanged?.(apply),
    }),
});

export function useStackCapability(capability: StackCapability): boolean {
  return useIpcStore(capabilitiesStore)[capability];
}

/** @internal Vitest only: capabilities as if main had sent them. */
export function setStackCapabilitiesForTests(capabilities: Partial<StackHostCapabilities>): void {
  capabilitiesStore.setForTests({ ...ALL_STACK_CAPABILITIES, ...capabilities });
}

/** Why a feature isn't here, shown where the feature would be. */
export function StackCapabilityNote({
  capability,
  size,
  className,
}: {
  capability: StackCapability;
  size?: 'default' | 'sm';
  className?: string;
}) {
  return (
    <Callout variant="info" size={size} className={className}>
      {STACK_CAPABILITY_MISSING_TEXT[capability]}
    </Callout>
  );
}
