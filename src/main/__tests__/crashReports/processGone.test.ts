import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { reportProcessesGone } from '../../crashReports/processGone';
import { scrubMessage } from '../../crashReports/scrub';

function setup() {
  const app = new EventEmitter();
  const capture = vi.fn();
  reportProcessesGone(app, capture);
  return { app, capture };
}

describe('reportProcessesGone', () => {
  it('reports a renderer crash by type and reason', () => {
    const { app, capture } = setup();
    app.emit('render-process-gone', {}, {}, { reason: 'crashed', exitCode: 5 });
    expect(capture.mock.calls).toEqual([
      ['renderer process gone: crashed', { level: 'fatal', tags: { 'process.type': 'renderer', 'process.reason': 'crashed' } }],
    ]);
  });

  it('reports a child process without its name, service or exit code', () => {
    const { app, capture } = setup();
    app.emit('child-process-gone', {}, {
      type: 'Utility', reason: 'oom', exitCode: 9, name: 'private name', serviceName: 'private service',
    });
    expect(capture.mock.calls).toEqual([
      ['Utility process gone: oom', { level: 'fatal', tags: { 'process.type': 'Utility', 'process.reason': 'oom' } }],
    ]);
  });

  it.each(['abnormal-exit', 'launch-failed', 'integrity-failure'])('reports %s', (reason) => {
    const { app, capture } = setup();
    app.emit('child-process-gone', {}, { type: 'GPU', reason });
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it.each(['clean-exit', 'killed', 'memory-eviction'])('ignores %s', (reason) => {
    const { app, capture } = setup();
    app.emit('render-process-gone', {}, {}, { reason });
    app.emit('child-process-gone', {}, { type: 'GPU', reason });
    expect(capture).not.toHaveBeenCalled();
  });

  it('sends a message the scrubber leaves readable', () => {
    const { app, capture } = setup();
    app.emit('child-process-gone', {}, { type: 'GPU', reason: 'launch-failed' });
    const message = capture.mock.calls[0][0] as string;
    expect(scrubMessage(message, '/Users/sam')).toBe(message);
  });
});
