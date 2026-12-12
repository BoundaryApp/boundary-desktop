import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

const launch = vi.hoisted(() => vi.fn());
vi.mock('../chromePipe', () => ({ ChromePipe: { launch } }));
const applyProfilePrefs = vi.hoisted(() => vi.fn(() => 'written'));
vi.mock('../chromeProfilePrefs', () => ({ applyProfilePrefs }));

const { BrowserRelay } = await import('../browserRelay');
type BrowserRelayConfig = import('../browserRelay').BrowserRelayConfig;

describe('BrowserRelay credential client (ADR 0065)', () => {
  it("is refused while Chrome isn't open, and never starts it", async () => {
    const relay = new BrowserRelay(
      { enabled: true, chrome: { chromePath: '/nonexistent/Chrome', profileDir: '/nonexistent/profile' }, policy: { blocked: [], allowed: [] } },
      vi.fn()
    );
    await expect(relay.handleUpgrade({} as IncomingMessage, new PassThrough(), Buffer.alloc(0), 'credentials')).rejects.toThrow(
      /isn't open/
    );
    expect(launch).not.toHaveBeenCalled();
    await relay.close();
  });
});

type Exit = (code: number | null) => void;

/** A Chrome that answers every CDP call; `exits` holds each launch's exit callback. */
function fakeChrome(): { exits: Exit[] } {
  const exits: Exit[] = [];
  launch.mockReset();
  launch.mockImplementation((_config: unknown, onMessage: (m: Record<string, unknown>) => void, onExit: Exit) => {
    exits.push(onExit);
    const pipe = {
      running: true,
      send: (message: { id: number }) => queueMicrotask(() => onMessage({ id: message.id, result: { targetInfos: [] } })),
      close: vi.fn(async () => {
        pipe.running = false;
      }),
    };
    return pipe;
  });
  return { exits };
}

const CONFIG: BrowserRelayConfig = {
  enabled: true,
  chrome: { chromePath: '/nonexistent/Chrome', profileDir: '/nonexistent/profile' },
  policy: { blocked: [], allowed: [] },
};

const agentUpgrade = (relay: InstanceType<typeof BrowserRelay>) =>
  relay.handleUpgrade({} as IncomingMessage, new PassThrough(), Buffer.alloc(0), 'agent');

describe('BrowserRelay after Chrome quits on its own', () => {
  it('sets the profile preferences before each launch', async () => {
    fakeChrome();
    applyProfilePrefs.mockClear();
    const relay = new BrowserRelay(CONFIG, vi.fn());
    await relay.open();
    expect(applyProfilePrefs).toHaveBeenCalledWith('/nonexistent/profile');
    expect(applyProfilePrefs.mock.invocationCallOrder[0]).toBeLessThan(launch.mock.invocationCallOrder[0]);
    await relay.close();
  });

  it("refuses the agent's reconnects until a new message allows a launch", async () => {
    const { exits } = fakeChrome();
    const log = vi.fn();
    const relay = new BrowserRelay(CONFIG, log);
    await relay.open();
    exits[0](0);

    await expect(agentUpgrade(relay)).rejects.toThrow(/was closed\. It opens again when the person sends a message/);
    await expect(agentUpgrade(relay)).rejects.toThrow(/was closed/);
    expect(launch).toHaveBeenCalledTimes(1);

    relay.allowRelaunch();
    expect(log).toHaveBeenCalledWith('chrome relaunch allowed', {});
    await agentUpgrade(relay).catch((): void => undefined);
    expect(launch).toHaveBeenCalledTimes(2);
    await relay.close();
  });

  it('lets the person open it again from Settings', async () => {
    const { exits } = fakeChrome();
    const relay = new BrowserRelay(CONFIG, vi.fn());
    await relay.open();
    exits[0](0);
    await relay.open();
    expect(launch).toHaveBeenCalledTimes(2);
    await agentUpgrade(relay).catch((): void => undefined);
    expect(launch).toHaveBeenCalledTimes(2);
    await relay.close();
  });

  it('starts Chrome for the agent as before when nothing quit it', async () => {
    fakeChrome();
    const relay = new BrowserRelay(CONFIG, vi.fn());
    await agentUpgrade(relay).catch((): void => undefined);
    expect(launch).toHaveBeenCalledTimes(1);
    await relay.close();
  });
});
