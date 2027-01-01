import { describe, expect, it, vi } from 'vitest';

// runSovereignSetup checks stack capabilities, which read the stored stack location from
// electron-store; this renderer suite runs without Electron, on this computer's stack.
vi.mock('../../../../main/services/stackHost/stackHostLocation', () => ({
  isRemoteStackLocation: () => false,
  readStackHostLocation: () => ({ location: { kind: 'local' } }),
  remoteStackFolderRefusal: (): string | null => null,
}));
import { ENGINE_KEPT_NOTE, UNFINISHED_UPDATE_NOTE, describeStartupError } from '../../../../shared/startupErrors';
import { python3SetupError } from '../../../../main/services/assistant/runSovereignSetup';

describe('describeStartupError', () => {
  it.each([
    ['Compose exited with code 1: Error response from daemon: write /var/lib: no space left on device', 'disk'],
    ['Compose exited with code 1: Bind for 0.0.0.0:8642 failed: port is already allocated', 'port'],
    ['listen tcp 127.0.0.1:7474: bind: address already in use', 'port'],
    ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', 'runtime'],
    ['Error: boundary already starting or running: only one VM can be active at a time', 'runtime'],
    ['Error response from daemon: toomanyrequests: You have reached your pull rate limit.', 'rate-limit'],
    ['Failed to download agent stack archive (404 Not Found): https://example.com/a.zip', 'download'],
    ['fetch failed', 'network'],
    ['Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io: no such host', 'network'],
    ['The agent stack download didn’t match its pinned checksum (expected a, got b): https://example.com', 'checksum'],
    ['Couldn’t stop the agent stack before upgrading it: timeout', 'upgrade'],
    ['Hermes API did not become healthy at http://127.0.0.1:8642/health within 180000ms', 'health'],
    ['Compose timed out after 10 minutes: {"id":"Container boundary-hermes"}\n/opt/data/config.yaml', 'slow-start'],
    ['setup.sh exited with code 2.\nsomething', 'setup'],
    ['Compose exited with code 1: service "n8n" exited', 'compose'],
    [`${ENGINE_KEPT_NOTE}\n\npodman machine start boundary failed: krunkit exited unexpectedly`, 'engine-kept'],
    ["Compose exited with code 1: can't set healthcheck.start_interval as feature require Docker Engine v25 or later", 'docker-old'],
    ['Something nobody planned for', 'unknown'],
  ])('reads %s as %s', (raw, kind) => {
    expect(describeStartupError(raw).kind).toBe(kind);
  });

  it('keeps messages that were already written for users', () => {
    const raw = python3SetupError('missing');
    const described = describeStartupError(raw);
    expect(described.kind).toBe('python');
    expect(described.body).toBe(raw);
  });

  it('names the container a timed-out start was still waiting on', () => {
    const described = describeStartupError(
      'Compose timed out after 10 minutes. Still waiting on: SQL tools (read-only) (boundary-sql-mcp-ro, last status "Waiting" at 70 s).'
    );
    expect(described.kind).toBe('slow-start');
    expect(described.body).toMatch(/^SQL tools \(read-only\) didn’t report ready before the time limit/);
  });

  it('classifies a timeout by its summary, not by the container logs appended to it', () => {
    const raw = [
      'Compose timed out after 10 minutes. Still waiting on: Hermes API (boundary-hermes, last status "Waiting" at 70 s).',
      '--- hermes logs, last lines ---\n[Errno -2] Name or service not known: getaddrinfo failed\nport is already allocated',
    ].join('\n\n');
    expect(describeStartupError(raw).kind).toBe('slow-start');
  });

  it.each([
    ['no space left on device', 'This Mac is out of disk space', 'This computer is out of disk space', 'title'],
    ['port is already allocated', 'Something else on this Mac is', 'Something else on this computer is', 'body'],
    ['only one VM can be active', 'This Mac can run one', 'This computer can run one', 'body'],
    ['did not become healthy', 'A busy or slow Mac can', 'A busy or slow computer can', 'body'],
    ['Compose timed out. Still waiting on: Hermes API (boundary-hermes)', 'A busy Mac can', 'A busy computer can', 'body'],
  ] as const)('names the computer for %s', (raw, onMac, elsewhere, part) => {
    expect(describeStartupError(raw, 'this Mac')[part]).toContain(onMac);
    const other = describeStartupError(raw, 'this computer');
    expect(other[part]).toContain(elsewhere);
    expect(`${other.title} ${other.body}`).not.toMatch(/\bMac\b/);
  });

  it('says an offline start needs the internet once', () => {
    const { body } = describeStartupError('dial tcp: lookup registry-1.docker.io: no such host');
    expect(body).toMatch(/after an update/);
    expect(body).toMatch(/later starts work offline/);
  });

  it.each([
    ['Hermes API did not become healthy at http://127.0.0.1:8642/health within 300000ms', 'unfinished-update'],
    ['Compose exited with code 1: dependency failed to start: container boundary-opencode is unhealthy', 'unfinished-update'],
    ['Compose timed out after 10 minutes.\n\n--- opencode logs, last lines ---\nport is already allocated', 'unfinished-update'],
    ['Compose exited with code 1: port is already allocated', 'port'],
    ['dial tcp: lookup registry-1.docker.io: no such host', 'network'],
  ])('reads %s on images from before the update as %s', (raw, kind) => {
    expect(describeStartupError(`${UNFINISHED_UPDATE_NOTE}\n\n${raw}`).kind).toBe(kind);
  });

  it('handles a missing message', () => {
    expect(describeStartupError(undefined).kind).toBe('unknown');
  });
});
