import type HyperDHT from 'hyperdht';
import HyperDHTClass from 'hyperdht';
import {
  LINK_CONNECT_TIMEOUT_MS,
  type LinkPort,
  type LinkToMain,
  type MainToLink,
} from '../shared';
import { bridgeStreamToPort } from './stackLinkBridge';
import { LinkConnectError, openListenerStream, type ListenerStream } from './stackLinkConnect';

interface Entry {
  port: LinkPort;
  cancelled: boolean;
  portClosed: boolean;
  stream: ListenerStream | null;
}

/**
 * The link process's stack-link mode: one DHT for the process, one bridged stream per open.
 * Needs no Circles store; the DHT is made on the first open and destroyed on stop.
 */
export function createStackLinkMode(deps: {
  dht(): HyperDHT;
  post(message: LinkToMain): void;
  open?: typeof openListenerStream;
}): {
  handle(message: MainToLink, ports: LinkPort[]): void;
  stop(): Promise<void>;
} {
  const open = deps.open ?? openListenerStream;
  const entries = new Map<number, Entry>();
  let dht: HyperDHT | null = null;

  const closePort = (entry: Entry) => {
    if (entry.portClosed) return;
    entry.portClosed = true;
    entry.port.close();
  };

  const stop = async () => {
    for (const entry of entries.values()) {
      entry.cancelled = true;
      if (entry.stream) entry.stream.destroy();
      else closePort(entry);
    }
    const current = dht;
    dht = null;
    await current?.destroy({ force: true }).catch(() => {});
  };

  const openLink = async (id: number, listenerKey: string, seed: string, entry: Entry) => {
    const started = Date.now();
    try {
      dht ??= deps.dht();
      // The seed is local to this call; only the key pair is kept, and only until the open ends.
      const keyPair = HyperDHTClass.keyPair(Buffer.from(seed, 'hex'));
      const stream = await open(dht, Buffer.from(listenerKey, 'hex'), keyPair, LINK_CONNECT_TIMEOUT_MS);
      stream.on('error', () => {});
      if (entry.cancelled) {
        stream.destroy();
        closePort(entry);
        entries.delete(id);
        deps.post({ type: 'stack-link-failed', id, code: 'CANCELLED', ms: Date.now() - started });
        return;
      }
      entry.stream = stream;
      deps.post({ type: 'stack-link-opened', id, ms: Date.now() - started });
      const { closed } = bridgeStreamToPort(stream, entry.port);
      const { sent, received } = await closed;
      entries.delete(id);
      deps.post({ type: 'stack-link-closed', id, sent, received });
    } catch (err) {
      entries.delete(id);
      closePort(entry);
      deps.post({
        type: 'stack-link-failed',
        id,
        code: err instanceof LinkConnectError ? err.code : 'UNKNOWN',
        ms: Date.now() - started,
      });
    }
  };

  return {
    handle(message, ports) {
      switch (message.type) {
        case 'stack-link-open': {
          const port = ports[0];
          if (!port) {
            deps.post({ type: 'stack-link-failed', id: message.id, code: 'NO_PORT', ms: 0 });
            return;
          }
          const entry: Entry = { port, cancelled: false, portClosed: false, stream: null };
          entries.set(message.id, entry);
          void openLink(message.id, message.listenerKey, message.seed, entry);
          return;
        }
        case 'stack-link-close': {
          const entry = entries.get(message.id);
          if (!entry) return;
          entry.cancelled = true;
          if (entry.stream) entry.stream.destroy();
          // Still opening: the stream is destroyed when it opens; close the port now.
          else closePort(entry);
          return;
        }
        case 'stack-link-stop':
          void stop();
          return;
      }
    },

    stop,
  };
}
