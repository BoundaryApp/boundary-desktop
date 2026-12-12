/**
 * What Circles needs from the app it runs in: IPC, the debug log, notifications and the save
 * dialog, OS-encrypted storage, stopping a utility process, the app's name, and the pieces it
 * shares a Mac's resources with (the local model, a service's keys and upstream, the stack
 * registry used services register with, the folder rules and the guard on calls from the stack). The app
 * supplies it once at startup with `configureCircles`; Circles reads it when it needs it, never
 * at module load, and imports nothing from the app.
 */
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { BrowserWindow, IpcMainInvokeEvent, SaveDialogOptions, UtilityProcess, WebContents } from 'electron';
import type { CirclesEventChannels, CirclesInvokeChannels, OwnerSignIn } from '../shared';
import type { SharedServicesDeps } from './sharedServices';
import type { UsedServicesDeps } from './usedServices';

/** Checks a call from the stack to a used service's listener. */
export interface AgentRequestGuard {
  check(
    headers: IncomingHttpHeaders,
    opts: { port: number; tokens: Readonly<Record<string, string>> }
  ): { agent: string } | { status: number; reason: string };
  /** The body up to `maxBytes`; null (and the request dropped) when it is larger. */
  readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null>;
}

export interface CirclesSharing {
  /** Model sharing: this Mac's local model, or null when none is connected. */
  localModel(): Promise<{ endpointUrl: string; apiKey?: string } | null>;
  /** Shared services (ADR 0048). */
  services: Pick<SharedServicesDeps, 'mintKeys' | 'revokeKeys' | 'upstreamFor' | 'instanceKeys' | 'prepare' | 'afterChange'> & {
    /**
     * Where members reach a hosted workspace directly when they hold their own keys (ADR 0072
     * §7), or null when its manifest doesn't allow handing keys out or it has no member keys.
     */
    handout(service: string): Promise<{ url: string } | null>;
    /** What this Mac could share now (Twenty workspaces, Actual budgets), each with the name members see. */
    shareable(): Promise<ShareableService[]>;
    /**
     * Where a hosted workspace stands on member keys (ADR 0072 §3): null for this Mac's Twenty
     * or when they can't be offered here, `askable` before the provider gave the owner's
     * sign-in, `saved` once they have, `refused` when Twenty later refused it.
     */
    ownerSignIn(service: string): OwnerSignIn;
    /**
     * Whether the app makes keys per member for a service (ADR 0072 §3, ADR 0076): its own
     * server's instances, and others once it holds the owner's sign-in. Left out, the app makes
     * member keys for this Mac's Twenty and wherever `ownerSignIn` is `saved` or `refused`.
     */
    mintsMemberKeys?(service: string): boolean;
    /** Each shareable add-on's agent entry name with `{slug}`, such as `{ actual: 'budget-{slug}' }`. */
    entryNames?(): Promise<Record<string, string>>;
    /** What the page calls add-on `kind`, such as `Twenty` or `Todo lists`; null for one it doesn't know. */
    addonName?(kind: string): string | null;
    /** What an add-on's owner signs in with, `email` or `username`; null when the app doesn't say. */
    ownerField?(kind: string): 'email' | 'username' | null;
    /** Checks a hosted workspace owner's sign-in and keeps it. Throws with a sentence when Twenty refuses it. */
    setOwnerLogin(service: string, login: { email: string; password: string }): Promise<void>;
    /** The workspace is shared in no Circle and holds no keys: forget what was kept to share it. */
    unshared(service: string): Promise<void>;
  };
  /** Used services (ADR 0048 §5): add-on `kind`'s instances they register as; Twenty's when left out. */
  usedServiceRegistry(kind?: string): ReturnType<UsedServicesDeps['registry']>;
  /** The add-ons whose endpoint instances used services may own, for the orphan sweep. Twenty alone when left out. */
  usedServiceKinds?(): Promise<string[]>;
  exclusive: UsedServicesDeps['exclusive'];
  hasHostCallbacks(): boolean;
  /** Throws when the stack's containers can't reach this machine. */
  requireHostCallbacks(): void;
  /** Shared folders (ADR 0049). */
  folders: {
    /** Why `hostPath` can't be shared, worded for the person sharing it; null when it can. */
    refuseMessage(hostPath: string): string | null;
    facts(hostPath: string): { isDirectory: boolean; isGit: boolean };
  };
  agentGuard: AgentRequestGuard;
}

type InvokeChannel = keyof CirclesInvokeChannels;
type InvokeArgs<C extends InvokeChannel> = Parameters<CirclesInvokeChannels[C]>;
type InvokeReturn<C extends InvokeChannel> = ReturnType<CirclesInvokeChannels[C]>;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;

/** Channels whose result reports failure as `{ success: false, error }`. */
type ResultChannel = {
  [C in InvokeChannel]: InvokeReturn<C> extends { success: boolean }
    ? 'error' extends KeysOfUnion<InvokeReturn<C>>
      ? C
      : never
    : never;
}[InvokeChannel];

/** The main-process handler for one of Circles' invoke channels. */
export type CirclesHandler<C extends InvokeChannel> = (
  event: IpcMainInvokeEvent,
  ...args: InvokeArgs<C>
) => InvokeReturn<C> | Promise<InvokeReturn<C>>;

type EventChannel = keyof CirclesEventChannels;
/** The arguments after the channel for an event: none when its payload is `void`. */
type EventArgs<C extends EventChannel> = [CirclesEventChannels[C]] extends [void]
  ? []
  : [payload: CirclesEventChannels[C]];

/** The app Circles runs in. Each function has the app's own signature, on Circles' channels. */
/** A workspace this Mac can share with a Circle. */
export interface ShareableService {
  service: string;
  /** What members see, such as `Twenty` or `Twenty (acme)`. */
  name: string;
  /** The add-on's manifest lets members hold keys minted for them (`share.handout`). */
  handout?: boolean;
}

export interface CirclesHost {
  /** The app's name as people see it. */
  appName: string;
  /** Registers the handler for an invoke channel that resolves to a bare value. */
  handle<C extends Exclude<InvokeChannel, ResultChannel>>(channel: C, handler: CirclesHandler<C>): void;
  /** Registers the handler for a channel whose result reports failure; a throw becomes one. */
  handleResult<C extends ResultChannel>(channel: C, handler: CirclesHandler<C>): void;
  sendEvent<C extends EventChannel>(contents: WebContents, channel: C, ...args: EventArgs<C>): void;
  /** Sends an event to every app window. */
  broadcast<C extends EventChannel>(channel: C, ...args: EventArgs<C>): void;
  persistDebugLog(area: string, message: string, data?: Record<string, unknown>): void;
  getDebugLogPath(): string;
  showWindowNotification(notice: { title: string; body: string }, onClick?: (win: BrowserWindow) => void): void;
  /** The path picked in a save dialog over `sender`'s window, or null when cancelled. */
  pickSavePath(sender: WebContents, options: SaveDialogOptions): Promise<string | null>;
  isOsEncryptionAvailable(): Promise<boolean>;
  encryptToBase64(value: string): Promise<string>;
  /** Null when the value can't be decrypted on this Mac. */
  tryDecryptFromBase64(encrypted: string, onReEncrypted?: (reEncrypted: string) => void): Promise<string | null>;
  /** Asks `proc` to stop with `sendStop`, and kills it after `timeoutMs`. */
  stopUtilityProcess(proc: UtilityProcess, sendStop: () => void, timeoutMs: number): Promise<void>;
  sharing: CirclesSharing;
}

let configured: CirclesHost | null = null;

export function configureCircles(host: CirclesHost): void {
  configured = host;
}

export function circlesHost(): CirclesHost {
  if (!configured) throw new Error('Circles host is not configured');
  return configured;
}

export function circlesSharing(): CirclesSharing {
  return circlesHost().sharing;
}
