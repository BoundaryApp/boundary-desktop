import { randomBytes } from 'node:crypto';
import { utilityProcess, type UtilityProcess } from 'electron';
import { persistDebugLog } from '../../../host/log';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { HEX_KEY_PATTERN } from '@boundary/circles/shared';
import type { StackLinkSpikeRequest, StackLinkSpikeResult } from '@boundary/circles/shared';
import { LINK_ENTRY } from './linkEntry';

/**
 * Debug-only: with `BOUNDARY_STACK_LINK_SPIKE=<listener key, 64 hex>` at launch, opens one
 * stream to that HyperDHT listener from the link process, logs the result under
 * `stack-link-spike`, and the process exits. The seed is fresh per run and goes to the process
 * over the parent port only; the log carries the client key's first 8 hex so it can be matched
 * to the listener's own line.
 */

const TAG = 'stack-link-spike';

type Message = StackLinkSpikeResult | { type: 'addons'; loaded: string[]; missing: string[] };

let child: UtilityProcess | null = null;

export function startStackLinkSpike(): void {
  const setting = process.env.BOUNDARY_STACK_LINK_SPIKE;
  if (!setting || child) return;
  const listenerKey = setting.trim().toLowerCase();
  if (!HEX_KEY_PATTERN.test(listenerKey)) {
    persistDebugLog(TAG, 'BOUNDARY_STACK_LINK_SPIKE not understood', {});
    return;
  }

  const proc = utilityProcess.fork(LINK_ENTRY, [], { serviceName: `${APP_NAME} Stack Link` });
  child = proc;
  persistDebugLog(TAG, 'forked', { pid: proc.pid ?? null });

  proc.on('message', (message: Message) => {
    switch (message.type) {
      case 'addons':
        persistDebugLog(TAG, 'addons', { loaded: message.loaded, missing: message.missing });
        return;
      case 'stack-link-spike-done':
        persistDebugLog(TAG, 'client key', { first8: message.clientKey });
        if (!('code' in message)) {
          persistDebugLog(TAG, 'connected', { ms: message.ms, banner: message.banner });
          persistDebugLog(TAG, 'rss', { mb: message.rssMb });
        } else {
          persistDebugLog(TAG, 'failed', { code: message.code, ms: message.ms });
        }
        return;
    }
  });
  proc.once('exit', (code) => {
    if (child === proc) child = null;
    persistDebugLog(TAG, 'exited', { code });
  });

  const request: StackLinkSpikeRequest = { type: 'stack-link-spike', listenerKey, seed: randomBytes(32).toString('hex') };
  proc.postMessage(request);
}
