import Store from 'electron-store';
import {
  BOUNDARY_ASSISTANT_PORT_OFFSET,
  BOUNDARY_ASSISTANT_PORT_OFFSETS,
  DEFAULT_ASSISTANT_STACK_PORTS,
  portsForIsolationMode,
} from '../../../shared/assistantStackConstants';
import type {
  AssistantStackIsolationMode,
  AssistantStackPorts,
  LastAppliedLlm,
} from '../../../shared/types/assistantStack';
import { START_HISTORY_RUNS, type StartKind, type StartOffsets } from '../../../shared/startupTiming';
import type { InferenceChainSlot } from '../../../shared/types/inferenceChain';
import { isAddonId, type AddonId } from '../../../shared/types/addons';
import {
  DEFAULT_WEB_SEARCH_MODE,
  isWebSearchMode,
  type WebSearchMode,
} from '../../../shared/webSearchMode';
import type { StackHostLocation } from '../../../shared/types/stackHostLocation';
import { readStoreFromMemory } from '../storeMemoryCache';
import { sameEndpoint } from '../../../shared/utils/endpointUrl';
import { isOneOf } from '../../../shared/utils/isOneOf';

interface AssistantStackStoreShape {
  setupComplete: boolean;
  isolationMode: AssistantStackIsolationMode;
  /** Which of BOUNDARY_ASSISTANT_PORT_OFFSETS offset mode uses. Absent in older stores. */
  portOffset?: number;
  ports: AssistantStackPorts;
  assistantRootOverride: string;
  lastAppliedLlm?: LastAppliedLlm;
  /** Milestone offsets of the latest finished starts, newest last. Durations only. */
  startRuns?: Partial<Record<StartKind, StartOffsets[]>>;
  /**
   * The old Services switch for n8n. Absent means off. Read once per stack root, when it's
   * written into the stack's `.env` (`builtinSwitchesMovedRoots`); `AUTOMATION_ENABLED` decides since.
   */
  n8nEnabled?: boolean;
  /**
   * The old Services switch for LightRAG and Neo4j, read once as `n8nEnabled` is
   * (`LIGHTRAG_MCP_ENABLED`). Absent means off, on a stack that may still have their containers
   * from a Boundary that always started them.
   */
  lightragEnabled?: boolean;
  /** Stack roots whose `.env` got the two switches above. */
  builtinSwitchesMovedRoots?: string[];
  /** Stack roots whose `.env` got Twenty's two flags from the installed list (`moveTwentyFlagsToEnv`). */
  twentyFlagsMovedRoots?: string[];
  /** Who answers Hermes's web searches and page reads. Absent means private. */
  webSearchMode?: string;
  /**
   * Add-ons whose install finished, per resolved stack root, so a local checkout and the
   * managed stack keep separate lists. Compose calls carry the profiles and flags of the
   * active root's list. Ids can come from another build, so readers filter them.
   */
  installedAddonsByRoot?: Record<string, string[]>;
  /**
   * Add-on versions Boundary installed, failed to install or is installing, per resolved stack
   * root. Another build may have written it, so `addons/addonVersionStore.ts` checks it, and a
   * write there leaves out what this build doesn't know.
   */
  addonVersionsByRoot?: Record<string, unknown>;
  /** Add-on changes waiting for an assistant restart, per resolved stack root. Display text. */
  pendingAddonChangesByRoot?: Record<string, string[]>;
  /**
   * Where the stack runs (`StackHostLocation`). Absent means this computer. Kept as read, since
   * another build may have written it; `stackHost/stackHostLocation.ts` checks it.
   */
  stackHostLocation?: unknown;
  /** This install's listener-key seed, encrypted by the OS keychain (`encryptToBase64`). */
  stackLinkSeed?: string;
  /** The public key of `stackLinkSeed`, lowercase hex. A cache; the seed decides. */
  stackLinkPublicKey?: string;
  /** An install or upgrade whose `install.sh` was running on another computer; cleared when its job ends. */
  installRun?: unknown;
}

/** An `install.sh` run on another computer, kept so a restart can follow it. */
export interface StoredInstallRun {
  /** The location it runs against, as `JSON.stringify` wrote it. */
  key: string;
  /** The run folder on the host. */
  runFolder: string;
  kind: 'install' | 'upgrade';
  version: string;
  /** When following began, for the time limit (ms since the epoch). */
  startedAt: number;
}

// Read from memory: every Hermes record lookup checks the root override here.
const store = readStoreFromMemory(new Store<AssistantStackStoreShape>({
  name: 'assistant-stack',
  defaults: {
    setupComplete: false,
    isolationMode: 'default-ports',
    ports: { ...DEFAULT_ASSISTANT_STACK_PORTS },
    assistantRootOverride: '',
  },
}));

/**
 * Installed add-ons of the stack at `root` (a resolved root path), limited to ids this build
 * knows. The unkeyed `installedAddons` list earlier builds of this feature wrote is not read.
 */
export function getInstalledAddons(root: string): AddonId[] {
  return (store.get('installedAddonsByRoot')?.[root] ?? []).filter(isAddonId);
}

export function setAddonInstalled(root: string, id: AddonId, installed: boolean): void {
  // The whole record is written: conf reads dots in a key as a path, and roots contain dots.
  const byRoot = { ...store.get('installedAddonsByRoot') };
  const rest = (byRoot[root] ?? []).filter((a) => a !== id);
  byRoot[root] = installed ? [...rest, id] : rest;
  store.set('installedAddonsByRoot', byRoot);
}

/** The add-on version records of the stack at `root` as written, unchecked. Read them through `readAddonVersions`. */
export function getStoredAddonVersions(root: string): unknown {
  return store.get('addonVersionsByRoot')?.[root];
}

export function setStoredAddonVersions(root: string, records: unknown): void {
  // The whole record is written: conf reads dots in a key as a path, and roots contain dots.
  store.set('addonVersionsByRoot', { ...store.get('addonVersionsByRoot'), [root]: records });
}

export function getPendingAddonChanges(root: string): string[] {
  return store.get('pendingAddonChangesByRoot')?.[root] ?? [];
}

export function setPendingAddonChanges(root: string, list: string[]): void {
  // The whole record is written: conf reads dots in a key as a path, and roots contain dots.
  store.set('pendingAddonChangesByRoot', { ...store.get('pendingAddonChangesByRoot'), [root]: list });
}

export function getStartRuns(kind: StartKind): StartOffsets[] {
  return store.get('startRuns')?.[kind] ?? [];
}

export function recordStartRun(kind: StartKind, offsets: StartOffsets): void {
  store.set('startRuns', {
    ...store.get('startRuns'),
    [kind]: [...getStartRuns(kind), offsets].slice(-START_HISTORY_RUNS),
  });
}

export function isAssistantStackSetupComplete(): boolean {
  return Boolean(store.get('setupComplete'));
}

export function markAssistantStackSetupComplete(): void {
  store.set('setupComplete', true);
}

/**
 * The offset offset mode uses. Stores written before there was more than one offset, or holding
 * an offset Boundary no longer tries, read as the first.
 */
export function getStoredPortOffset(): number {
  const raw = store.get('portOffset');
  return isOneOf(BOUNDARY_ASSISTANT_PORT_OFFSETS, raw) ? raw : BOUNDARY_ASSISTANT_PORT_OFFSET;
}

/**
 * Always return a complete port map consistent with isolationMode. Offset mode ignores the
 * stored map and derives it from the stored offset; default mode fills ports a stored map
 * lacks from the defaults.
 */
export function getStoredAssistantPorts(): AssistantStackPorts {
  const isolationMode = getStoredIsolationMode();
  if (isolationMode === 'offset-ports') {
    return portsForIsolationMode(isolationMode, getStoredPortOffset());
  }
  const raw = store.get('ports') as Partial<AssistantStackPorts> | undefined;
  return { ...DEFAULT_ASSISTANT_STACK_PORTS, ...raw };
}

/**
 * One-time migration (src/main/migrations): older Phase‑1 store entries only had core ports
 * offset; merging defaults left Phase‑2 services on 8000/5678/etc. and broke dual-stack binds.
 * Writes the complete map back when the stored one is incomplete or mixed.
 */
export function repairStoredAssistantPorts(): void {
  const isolationMode = getStoredIsolationMode();
  const expected = portsForIsolationMode(isolationMode, getStoredPortOffset());
  const raw = store.get('ports') as Partial<AssistantStackPorts> | undefined;
  const repaired = getStoredAssistantPorts();
  const needsPersist = (Object.keys(expected) as (keyof AssistantStackPorts)[]).some(
    (key) => raw?.[key] !== repaired[key]
  );
  if (needsPersist) store.set('ports', repaired);
}

export function setStoredAssistantPorts(
  ports: AssistantStackPorts,
  isolationMode: AssistantStackIsolationMode,
  portOffset: number = BOUNDARY_ASSISTANT_PORT_OFFSET
): void {
  const offset = isolationMode === 'offset-ports' ? portOffset : 0;
  // Normalize so offset mode never stores a partial/default mix.
  const normalized =
    isolationMode === 'offset-ports' ? portsForIsolationMode('offset-ports', offset) : ports;
  store.set('ports', normalized);
  store.set('isolationMode', isolationMode);
  store.set('portOffset', offset);
}

export function getStoredIsolationMode(): AssistantStackIsolationMode {
  return store.get('isolationMode') ?? 'default-ports';
}

/** The stored stack location as written, unchecked. Read it through `readStackHostLocation`. */
export function getStoredStackHostLocation(): unknown {
  return store.get('stackHostLocation');
}

/** Stores where the stack runs. Only the location switch writes it, after a check passed. */
export function setStoredStackHostLocation(location: StackHostLocation): void {
  store.set('stackHostLocation', location);
}

/** The stored install run, or null when there is none or it doesn't read as one. */
export function getStoredInstallRun(): StoredInstallRun | null {
  const run = store.get('installRun') as Partial<StoredInstallRun> | undefined;
  if (!run || typeof run !== 'object') return null;
  const { key, runFolder, kind, version, startedAt } = run;
  if (typeof key !== 'string' || typeof runFolder !== 'string' || typeof version !== 'string') return null;
  if ((kind !== 'install' && kind !== 'upgrade') || typeof startedAt !== 'number') return null;
  return { key, runFolder, kind, version, startedAt };
}

/** Deletes the stored install run, once the install host has taken it over or found it unusable. */
export function clearStoredInstallRun(): void {
  store.delete('installRun');
}

/** This install's listener key as stored: the encrypted seed and the plain public key. */
export function getStoredStackLinkKey(): { seed?: string; publicKey?: string } {
  const seed = store.get('stackLinkSeed');
  const publicKey = store.get('stackLinkPublicKey');
  return {
    ...(typeof seed === 'string' && seed ? { seed } : {}),
    ...(typeof publicKey === 'string' && publicKey ? { publicKey } : {}),
  };
}

/** Stores this install's listener key. Only `stackHost/link/stackLinkKey` writes it. */
export function setStoredStackLinkKey(value: { seed: string; publicKey: string }): void {
  store.set('stackLinkSeed', value.seed);
  store.set('stackLinkPublicKey', value.publicKey);
}

export function getAssistantRootOverride(): string | null {
  const value = store.get('assistantRootOverride')?.trim();
  return value || null;
}

export function isN8nEnabled(): boolean {
  return store.get('n8nEnabled') === true;
}

export function isLightragEnabled(): boolean {
  return store.get('lightragEnabled') === true;
}

/** True until the LightRAG setting is first written, by the switch or by the first start. */
export function isLightragSettingUnset(): boolean {
  return store.get('lightragEnabled') === undefined;
}

export function setLightragEnabled(enabled: boolean): void {
  store.set('lightragEnabled', enabled);
}

/** Whether the n8n and LightRAG switches above were written into this stack root's `.env`. */
export function builtinSwitchesMoved(root: string): boolean {
  return (store.get('builtinSwitchesMovedRoots') ?? []).includes(root);
}

export function markBuiltinSwitchesMoved(root: string): void {
  const roots = store.get('builtinSwitchesMovedRoots') ?? [];
  if (!roots.includes(root)) store.set('builtinSwitchesMovedRoots', [...roots, root]);
}

/** Whether Twenty's flags were written into this stack root's `.env`. */
export function twentyFlagsMoved(root: string): boolean {
  return (store.get('twentyFlagsMovedRoots') ?? []).includes(root);
}

export function markTwentyFlagsMoved(root: string): void {
  const roots = store.get('twentyFlagsMovedRoots') ?? [];
  if (!roots.includes(root)) store.set('twentyFlagsMovedRoots', [...roots, root]);
}

export function getWebSearchMode(): WebSearchMode {
  const value = store.get('webSearchMode');
  return isWebSearchMode(value) ? value : DEFAULT_WEB_SEARCH_MODE;
}

export function setWebSearchMode(mode: WebSearchMode): void {
  store.set('webSearchMode', mode);
}

export function getLastAppliedLlm(): LastAppliedLlm | null {
  return store.get('lastAppliedLlm') ?? null;
}

export function setLastAppliedLlm(value: LastAppliedLlm): void {
  store.set('lastAppliedLlm', value);
}

export function clearLastAppliedLlm(): void {
  store.delete('lastAppliedLlm');
}

/**
 * Whether what Hermes and llm-proxy hold matches `next`. With `routed` given, whether llm-proxy
 * goes through the router must match too, and for a routed chain so must the context length
 * Hermes was sized for (ADR 0033 §8–9).
 */
export function llmFingerprintsMatch(
  applied: LastAppliedLlm | null,
  next: {
    slot: InferenceChainSlot;
    endpointUrl: string;
    modelId: string;
    routed?: boolean;
    contextLength?: number;
  }
): boolean {
  if (!applied) return false;
  if (next.routed !== undefined) {
    if (Boolean(applied.routed) !== next.routed) return false;
    if (next.routed && applied.contextLength !== next.contextLength) return false;
  }
  return (
    applied.slot === next.slot &&
    applied.modelId === next.modelId &&
    sameEndpoint(applied.endpointUrl, next.endpointUrl)
  );
}
