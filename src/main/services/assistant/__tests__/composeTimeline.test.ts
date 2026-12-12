import { describe, expect, it } from 'vitest';
import { ComposeTimeline, composeTimeoutMessage } from '../composeTimeline';

describe('ComposeTimeline', () => {
  it('keeps the first time of each status and the latest one per container', () => {
    const timeline = new ComposeTimeline(1_000);
    timeline.record({ id: 'Container boundary-hermes', status: 'Working', text: 'Creating' }, 2_000);
    timeline.record({ id: 'Container boundary-hermes', status: 'Working', text: 'Starting' }, 5_000);
    timeline.record({ id: 'Container boundary-hermes', status: 'Working', text: 'Waiting' }, 6_000);
    timeline.record({ id: 'Container boundary-hermes', status: 'Working', text: 'Starting' }, 9_000);

    expect(timeline.summary()).toEqual({
      'boundary-hermes': {
        steps: { Creating: 1_000, Starting: 4_000, Waiting: 5_000 },
        last: 'Starting',
        lastMs: 8_000,
      },
    });
  });

  it('ignores events it cannot tie to a container or that carry no text', () => {
    const timeline = new ComposeTimeline(0);
    timeline.record({ id: 'Network boundary_default', status: 'Done', text: 'Created' }, 10);
    timeline.record({ id: 'Container boundary-hermes', status: 'Working' }, 20);
    expect(timeline.summary()).toEqual({});
  });

  it('lists containers whose latest status is still in progress, longest-stuck first', () => {
    const timeline = new ComposeTimeline(0);
    timeline.record({ id: 'Container boundary-hermes', status: 'Working', text: 'Starting' }, 1_000);
    timeline.record({ id: 'Container boundary-vikunja', status: 'Working', text: 'Starting' }, 1_500);
    timeline.record({ id: 'Container boundary-hermes', status: 'Working', text: 'Waiting' }, 2_000);
    timeline.record({ id: 'Container boundary-searxng', status: 'Working', text: 'Waiting' }, 3_000);
    timeline.record({ id: 'Container boundary-vikunja', status: 'Done', text: 'Healthy' }, 4_000);
    timeline.record({ id: 'Container boundary-opencode-mcp', status: 'Done', text: 'Started' }, 5_000);
    timeline.record({ id: 'Container boundary-hermes-webui', status: 'Done', text: 'Created' }, 6_000);

    expect(timeline.unfinished()).toEqual([
      { container: 'boundary-hermes', last: 'Waiting', lastMs: 2_000 },
      { container: 'boundary-searxng', last: 'Waiting', lastMs: 3_000 },
    ]);
  });
});

describe('composeTimeoutMessage', () => {
  it('names the containers it was still waiting on and appends their log tails', () => {
    const message = composeTimeoutMessage({
      minutes: 10,
      unfinished: [{ container: 'boundary-hermes', last: 'Waiting', lastMs: 70_000 }],
      logs: { 'boundary-hermes': 'line one\nline two' },
      composeOutput: '{"id":"Container boundary-hermes","status":"Working","text":"Waiting"}\n{"error":true}',
    });

    expect(message).toMatch(/^Compose timed out after 10 minutes\. Still waiting on: Hermes API \(/);
    expect(message).toContain('last status "Waiting"');
    expect(message).toContain('--- hermes logs, last lines ---\nline one\nline two');
    expect(message).not.toContain('{"error":true}');
  });

  it('falls back to the Compose output when no container is still in progress', () => {
    expect(
      composeTimeoutMessage({ minutes: 20, unfinished: [], logs: {}, composeOutput: 'TLS handshake timeout' })
    ).toBe('Compose timed out after 20 minutes: TLS handshake timeout');
  });

  it('says so when a container\'s logs could not be read', () => {
    const message = composeTimeoutMessage({
      minutes: 10,
      unfinished: [{ container: 'boundary-hermes', last: 'Waiting', lastMs: 1_000 }],
      logs: {},
      composeOutput: '',
    });
    expect(message).toContain('--- hermes logs, last lines ---\n(could not read its logs)');
  });
});
