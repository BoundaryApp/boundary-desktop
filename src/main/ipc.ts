import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';
import type {
  IpcArgs,
  IpcChannel,
  IpcEventChannel,
  IpcEventChannels,
  IpcReturn,
} from '../shared/ipc/channels';
import { persistDebugLog } from './persistDebugLog';
import { errorText, errorName } from '../shared/utils/errorText';

export type IpcHandler<C extends IpcChannel> = (
  event: IpcMainInvokeEvent,
  ...args: IpcArgs<C>
) => IpcReturn<C> | Promise<IpcReturn<C>>;

type KeysOfUnion<T> = T extends unknown ? keyof T : never;

/** Channels whose result reports failure as `{ success: false, error }` (an IpcResult). */
export type IpcResultChannel = {
  [C in IpcChannel]: IpcReturn<C> extends { success: boolean }
    ? 'error' extends KeysOfUnion<IpcReturn<C>>
      ? C
      : never
    : never;
}[IpcChannel];

type RawHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

interface PayloadWatch {
  prefix: string;
  fn: (channel: string, json: string) => void;
}

const payloadWatches = new Set<PayloadWatch>();

/**
 * Observe what main sends the renderer on channels that start with `prefix`: the result of a
 * `handle` or `handleResult` handler, and the arguments of a `sendEvent` (as a JSON array). The observer gets the
 * channel and the payload as JSON text. An observer that throws is ignored. Returns a stop.
 */
export function watchIpcPayloads(prefix: string, fn: (channel: string, json: string) => void): () => void {
  const watch: PayloadWatch = { prefix, fn };
  payloadWatches.add(watch);
  return () => {
    payloadWatches.delete(watch);
  };
}

function notifyWatches(channel: string, payload: unknown): void {
  if (payloadWatches.size === 0) return;
  let json: string | undefined;
  for (const watch of payloadWatches) {
    if (!channel.startsWith(watch.prefix)) continue;
    try {
      json ??= JSON.stringify(payload) ?? 'undefined';
      watch.fn(channel, json);
    } catch {
      // A watch must not break the handler or the event.
    }
  }
}

function watched(channel: string, handler: RawHandler): RawHandler {
  return (event, ...args) => {
    const result = handler(event, ...args);
    // Nothing watching: hand back exactly what the handler returned.
    if (payloadWatches.size === 0) return result;
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      return (result as Promise<unknown>).then((value) => {
        notifyWatches(channel, value);
        return value;
      });
    }
    notifyWatches(channel, result);
    return result;
  };
}

/**
 * Register the main handler for an invoke channel that resolves to a bare value. Its arguments
 * and result are checked against `IpcInvokeChannels`, where the preload bridge takes its types
 * from. A throw rejects the renderer's invoke. Channels with an IpcResult use `handleResult`.
 */
export function handle<C extends Exclude<IpcChannel, IpcResultChannel>>(
  channel: C,
  handler: IpcHandler<C>
): void {
  // ipcMain.handle is read at call time so the lag probe's patch applies.
  ipcMain.handle(channel, watched(channel, handler as RawHandler));
}

/**
 * Register the main handler for a channel whose result is an IpcResult. A handler that throws
 * resolves to `{ success: false, error: <message> }`, so the renderer sees the message instead
 * of Electron's "Error invoking remote method" text. The debug log gets the channel and the
 * error's name only: some of these payloads carry passwords, and a message could repeat one.
 */
export function handleResult<C extends IpcResultChannel>(channel: C, handler: IpcHandler<C>): void {
  ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    try {
      const value = await (handler as RawHandler)(event, ...args);
      notifyWatches(channel, value);
      return value;
    } catch (error) {
      persistDebugLog('ipc', 'handler threw', {
        channel,
        errorName: errorName(error),
      });
      const failure = { success: false, error: errorText(error) };
      notifyWatches(channel, failure);
      return failure;
    }
  });
}

/** The arguments after the channel for an event: none when its payload is `void`. */
export type IpcEventArgs<C extends IpcEventChannel> = [IpcEventChannels[C]] extends [void]
  ? []
  : [payload: IpcEventChannels[C]];

/** What an event is sent to: a window's page, or something standing in for several. */
export type EventContents = Pick<WebContents, 'isDestroyed' | 'send'>;

/**
 * Several pages as one target, for code that sends to a given page but has no page of its own.
 * `sendEvent` tells the payload watches once, however many pages there are.
 */
export function fanOut(pages: () => readonly EventContents[]): EventContents {
  return {
    isDestroyed: () => false,
    send: (channel, ...args) => {
      for (const page of pages()) {
        if (!page.isDestroyed()) page.send(channel, ...args);
      }
    },
  };
}

/**
 * Send a main-to-renderer event. The channel and payload are checked against
 * `IpcEventChannels`, where preload's `listen` takes its callback type from. Skips a
 * destroyed webContents.
 */
export function sendEvent<C extends IpcEventChannel>(
  contents: EventContents,
  channel: C,
  ...args: IpcEventArgs<C>
): void {
  if (contents.isDestroyed()) return;
  notifyWatches(channel, args);
  contents.send(channel, ...args);
}
