/**
 * Stack contract: what integration keys (ADR 0082) rely on in `hermes-worker`, where the agent's
 * commands run. Runs only under `bun run test:stack`.
 *
 * - The worker refuses forwarded environment (`AcceptEnv none`), so Boundary can't and doesn't
 *   send keys that way.
 * - The worker reads `keys.env` from Boundary's read-only bind at `/opt/boundary/keys`. Skipped
 *   with a note when the running stack wasn't started with Boundary's projects overlay.
 * - The worker reaches a listener on this machine's loopback at `host.docker.internal`, which is
 *   where the bridge's `/keys/` route listens. A stand-in bridge with no keys answers 401.
 *
 * The worker image has no curl; Python's urllib makes the request. Nothing is written to the
 * stack; the keys.env probe is a temporary file beside Boundary's own, removed afterwards.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBridgeServers, type BridgeServers } from '../../hostBridge/bridgeServer';
import { INTEGRATION_KEYS_CONTAINER_DIR } from '../../integrationKeys/integrationKeysFile';
import { execInHermes, probeStack, skipNote, type StackTarget } from './stackHarness';

const probe = await probeStack();

/** The stack's worker container and the host folder bound at /opt/boundary/keys, if any. */
function findWorker(target: StackTarget): { container: string; keysSource: string | null } | null {
  try {
    const container = execFileSync(
      target.docker,
      [
        'ps',
        '--filter',
        'label=com.docker.compose.service=hermes-worker',
        '--filter',
        `label=com.docker.compose.project.working_dir=${target.root}`,
        '--format',
        '{{.Names}}',
      ],
      { encoding: 'utf8', timeout: 15_000 }
    )
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean);
    if (!container) return null;
    const mounts = JSON.parse(
      execFileSync(target.docker, ['inspect', '-f', '{{json .Mounts}}', container], { encoding: 'utf8', timeout: 15_000 })
    ) as Array<{ Destination: string; Source: string }>;
    const keys = mounts.find((mount) => mount.Destination === INTEGRATION_KEYS_CONTAINER_DIR);
    return { container, keysSource: keys?.Source ?? null };
  } catch {
    return null;
  }
}

const target = (probe.ok ? probe.target : null) as StackTarget;
const worker = probe.ok ? findWorker(target) : null;
const inWorker = (command: string[], env?: Record<string, string>) =>
  execInHermes({ ...target, container: worker?.container ?? '' }, command, { env, timeoutMs: 30_000 });

/** Python in the worker: GET a URL and print the HTTP status, with the Host the bridge expects. */
const STATUS_PROGRAM = `
import sys, urllib.request, urllib.error
try:
    print(urllib.request.urlopen(sys.argv[1], timeout=10).status)
except urllib.error.HTTPError as e:
    print(e.code)
`;

describe.skipIf(!probe.ok || !worker)(
  `integration keys in hermes-worker${probe.ok ? (worker ? '' : ' (skipped: no hermes-worker container)') : skipNote(probe)}`,
  () => {
    it('the worker refuses forwarded environment', async () => {
      const out = await execInHermes(
        target,
        [
          'ssh',
          '-i',
          '/var/lib/hermes-worker-key/id_ed25519',
          '-o',
          'BatchMode=yes',
          '-o',
          'SendEnv=BOUNDARY_PROBE',
          '-o',
          'StrictHostKeyChecking=no',
          '-o',
          'UserKnownHostsFile=/dev/null',
          '-o',
          'LogLevel=ERROR',
          'hermes@hermes-worker',
          'echo "[$BOUNDARY_PROBE]"',
        ],
        { env: { BOUNDARY_PROBE: 'sent-from-hermes' }, timeoutMs: 30_000 }
      );
      expect(out.code, out.stderr).toBe(0);
      expect(out.stdout.trim()).toBe('[]');
    });

    describe('with a stand-in bridge', () => {
      let bridge: BridgeServers | null = null;

      beforeAll(async () => {
        bridge = await startBridgeServers({
          mcpToken: `contract-${randomBytes(8).toString('hex')}`,
          browserToken: `contract-${randomBytes(8).toString('hex')}`,
          callTool: async () => ({ content: [{ type: 'text', text: 'not used' }], isError: true }),
          keys: { bindings: () => [], onRequest: () => undefined },
        });
      });
      afterAll(async () => {
        await bridge?.close();
      });

      it('the worker reaches the bridge', async () => {
        const url = `http://host.docker.internal:${bridge!.mcpPort}/keys/PROBE/`;
        const out = await inWorker(['python3', '-c', STATUS_PROGRAM, url]);
        expect(out.stdout.trim(), out.stderr).toBe('401');
      });

      it.skipIf(!worker?.keysSource)(
        `the worker reads keys.env${worker?.keysSource ? '' : ' (skipped: the overlay has not mounted /opt/boundary/keys; start the stack from Boundary)'}`,
        async () => {
          const name = `keys.probe-${randomBytes(6).toString('hex')}.env`;
          const file = path.join(worker!.keysSource!, name);
          const url = `http://host.docker.internal:${bridge!.mcpPort}/keys`;
          fs.writeFileSync(file, `BOUNDARY_KEYS_URL=${url}\nPROBE_KEY=bdk_probe\n`, { mode: 0o644 });
          try {
            const inside = `${INTEGRATION_KEYS_CONTAINER_DIR}/${name}`;
            const out = await inWorker([
              'su',
              'hermes',
              '-s',
              '/bin/sh',
              '-c',
              `set -a; . ${inside}; set +a; echo "$BOUNDARY_KEYS_URL"; python3 -c '${STATUS_PROGRAM.replace(/'/g, "'\\''")}' "$BOUNDARY_KEYS_URL/PROBE_KEY/"`,
            ]);
            const [readUrl, status] = out.stdout.trim().split('\n');
            expect(readUrl, out.stderr).toBe(url);
            expect(status).toBe('401');
          } finally {
            fs.rmSync(file, { force: true });
          }
        }
      );
    });
  }
);
