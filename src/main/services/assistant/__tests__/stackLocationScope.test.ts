import { beforeEach, describe, expect, it, vi } from 'vitest';

const read = vi.fn();
const root = vi.fn();
vi.mock('../../stackHost/stackHostLocation', () => ({ readStackHostLocation: () => read() }));
vi.mock('../resolveAssistantRoot', () => ({ resolveActiveAssistantRoot: () => root() }));

const { stackLocationScope } = await import('../stackLocationScope');

describe('stackLocationScope', () => {
  beforeEach(() => {
    read.mockReset();
    root.mockReset();
  });

  it('is none when the location can’t be read', () => {
    read.mockReturnValue({ error: 'bad' });
    expect(stackLocationScope()).toBe('none');
  });

  it('names an SSH location by its JSON', () => {
    const location = { kind: 'ssh', host: 'box.example.com' };
    read.mockReturnValue({ location });
    expect(stackLocationScope()).toBe(`ssh:${JSON.stringify(location)}`);
  });

  it('names the local stack by its root, or none when the root can’t be resolved', () => {
    read.mockReturnValue({ location: { kind: 'local' } });
    root.mockReturnValue('/stack');
    expect(stackLocationScope()).toBe('local:/stack');
    root.mockImplementation(() => {
      throw new Error('no root');
    });
    expect(stackLocationScope()).toBe('none');
  });
});
