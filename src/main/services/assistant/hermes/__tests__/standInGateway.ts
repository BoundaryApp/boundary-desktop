/**
 * A throwaway Hermes gateway for stack cases that need a turn to go a set way: the pinned image
 * started with the stack's own overlays and cont-init scripts, over an empty Hermes home inside the
 * container, with a stand-in model on this machine. Boundary's endpoints and dashboard
 * credentials point at it until `close`. Needs the stack's checkout, Docker and the image, not a
 * running stack, and leaves a running stack alone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getStoredAssistantPorts, setStoredAssistantPorts } from '../../AssistantStackStore';
import { hermesImage, hermesImageReady, stackRoot } from '../../__tests__/sessionsStackKit';

const MODEL = 'contract-model';
/** The image starts in about 25 s on an idle machine. */
const START_TIMEOUT_MS = 120_000;
const LINE_INTERVAL_MS = 100;

export const standInReady = hermesImageReady;
export const standInSkipReason = stackRoot ? `${hermesImage ?? 'the Hermes image'} not present` : 'no stack folder';

/** Read-only mounts the stack's `hermes` service adds under /bootstrap and /etc: its overlays. */
function overlayMounts(root: string): string[] {
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  const service = /^ {2}hermes:\n((?: {3,}.*\n|\s*\n)+)/m.exec(compose)?.[1] ?? '';
  const mounts = [...service.matchAll(/^\s+- \.\/([^:\s]+):(\/(?:bootstrap|etc)\/[^:\s]+):ro\s*$/gm)];
  if (mounts.length === 0) throw new Error(`no overlay mounts found for hermes in ${root}/docker-compose.yml`);
  return mounts.flatMap(([, from, to]) => ['-v', `${path.join(root, from)}:${to}:ro`]);
}

function chunk(delta: Record<string, unknown>, finish: string | null): string {
  const body = { id: 'x', object: 'chat.completion.chunk', created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] };
  return `data: ${JSON.stringify(body)}\n\n`;
}

/**
 * A model that answers an agent turn (a request with tools) with one line of text at a time and
 * never finishes, and anything else, such as a title, at once.
 */
async function startEndlessModel(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const json = (body: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET') {
      json({ object: 'list', data: [{ id: MODEL, object: 'model', context_length: 128000 }] });
      return;
    }
    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString()));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { stream?: boolean; tools?: unknown[] };
      if (!body.stream) {
        json({ id: 'x', object: 'chat.completion', created: 1, model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: 'Title' }, finish_reason: 'stop' }] });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (!body.tools?.length) {
        res.end(chunk({ role: 'assistant', content: 'Title' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
        return;
      }
      let line = 0;
      const timer = setInterval(() => res.write(chunk({ role: 'assistant', content: `Line ${(line += 1)}\n` }, null)), LINE_INTERVAL_MS);
      res.on('close', () => clearInterval(timer));
    });
  });
  // Docker Desktop forwards host.docker.internal to the Mac's loopback.
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const docker = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Starts the gateway on a model that never stops writing, and points Boundary's clients at it. */
export async function startStandInGateway(): Promise<{ container: string; close: () => Promise<void> }> {
  if (!stackRoot || !hermesImage) throw new Error(standInSkipReason);
  const ports = getStoredAssistantPorts();
  const root = process.env.BOUNDARY_ASSISTANT_ROOT;
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-standin-')));
  const model = await startEndlessModel();
  let container = '';

  const close = async () => {
    if (root === undefined) delete process.env.BOUNDARY_ASSISTANT_ROOT;
    else process.env.BOUNDARY_ASSISTANT_ROOT = root;
    setStoredAssistantPorts(ports, 'default-ports');
    try {
      if (container) docker(['rm', '-f', '-v', container]);
    } finally {
      await model.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  try {
    const password = 'synthetic-dashboard-password';
    const env = {
      HERMES_DASHBOARD: '1',
      HERMES_DASHBOARD_BASIC_AUTH_USERNAME: 'admin',
      HERMES_DASHBOARD_BASIC_AUTH_PASSWORD: password,
      HERMES_DASHBOARD_BASIC_AUTH_SECRET: 'synthetic-dashboard-secret-0123456789',
      HERMES_CONTROL_SOCKET_IN_TMP: '1',
      TMPDIR: '/tmp',
    };
    container = docker([
      'create', '-p', '127.0.0.1::9119', ...overlayMounts(stackRoot),
      ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      hermesImage, 'gateway', 'run',
    ]).trim();
    const config = path.join(tmp, 'config.yaml');
    fs.writeFileSync(
      config,
      `model:\n  default: ${MODEL}\n  provider: custom\n  base_url: http://host.docker.internal:${model.port}/v1\n  api_key: x\n  context_length: 128000\n`
    );
    docker(['cp', config, `${container}:/opt/data/config.yaml`]);
    docker(['start', container]);

    // A stack folder for Boundary's own resolvers, which read the dashboard password from `.env`.
    fs.copyFileSync(path.join(stackRoot, 'docker-compose.yml'), path.join(tmp, 'docker-compose.yml'));
    fs.writeFileSync(path.join(tmp, '.env'), `HERMES_DASHBOARD_PASSWORD=${password}\n`);
    process.env.BOUNDARY_ASSISTANT_ROOT = tmp;
    const dashboard = Number(docker(['port', container, '9119/tcp']).trim().split(':').at(-1));
    setStoredAssistantPorts({ ...ports, dashboard }, 'default-ports');

    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      const up = await fetch(`http://127.0.0.1:${dashboard}/`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
      if (up) break;
      if (Date.now() > deadline) {
        throw new Error(`the stand-in dashboard didn't answer within ${START_TIMEOUT_MS} ms:\n${docker(['logs', '--tail', '20', container])}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return { container, close };
  } catch (error) {
    await close();
    throw error;
  }
}
