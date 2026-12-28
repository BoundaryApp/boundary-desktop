import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { CdpMux, type CdpClient } from '../cdpMux';
import type { SitePolicy } from '../cdpPolicy';

type Json = Record<string, any>;

/** Enough of Chrome for routing tests: replies, and announces attaches before replying. */
class FakeChrome {
  received: Json[] = [];
  targets: Json[] = [{ targetId: 'T1', type: 'page', url: 'https://example.com/' }];
  /** Targets whose next attach fails, as when the page closes first. */
  failAttach = new Set<string>();
  /** While set, commands go unanswered. */
  silent = false;
  private nextSession = 1;
  mux!: CdpMux;

  send = (message: Json) => {
    this.received.push(message);
    if (this.silent) return;
    const reply = (result: Json = {}) => this.mux.handleChromeMessage({ id: message.id, result, ...(message.sessionId ? { sessionId: message.sessionId } : {}) });
    switch (message.method) {
      case 'Target.getTargets':
        return reply({ targetInfos: this.targets });
      case 'Target.attachToTarget': {
        if (this.failAttach.delete(message.params.targetId)) {
          return this.mux.handleChromeMessage({ id: message.id, error: { code: -32602, message: 'No target with given id found' } });
        }
        const sessionId = `S${this.nextSession++}`;
        const targetInfo = this.targets.find((t) => t.targetId === message.params.targetId);
        this.mux.handleChromeMessage({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo, waitingForDebugger: false } });
        return reply({ sessionId });
      }
      default:
        return reply();
    }
  };

  sent(method: string): Json[] {
    return this.received.filter((m) => m.method === method);
  }
}

class FakeClient implements CdpClient {
  inbox: Json[] = [];
  closed = false;
  send = (message: Json) => this.inbox.push(message);
  close = () => {
    this.closed = true;
  };
  replyTo(id: number | string): Json | undefined {
    return this.inbox.find((m) => m.id === id);
  }
  events(method: string): Json[] {
    return this.inbox.filter((m) => m.method === method);
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

let chrome: FakeChrome;
let mux: CdpMux;
let policy: SitePolicy;
let log: Mock<ConstructorParameters<typeof CdpMux>[0]['log']>;

beforeEach(async () => {
  chrome = new FakeChrome();
  policy = { blocked: ['mail.google.com'], allowed: [] };
  log = vi.fn();
  mux = new CdpMux({ sendToChrome: chrome.send, policy: () => policy, log });
  chrome.mux = mux;
  await mux.start();
});

function connect(role: 'agent' | 'credentials' = 'agent'): FakeClient {
  const client = new FakeClient();
  mux.addClient(client, role);
  return client;
}

const cmd = (client: FakeClient, id: number, method: string, params: Json = {}, sessionId?: string) =>
  mux.handleClientMessage(client, JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));

describe('CdpMux', () => {
  it('gives each client its own id space', async () => {
    const a = connect();
    const b = connect();
    cmd(a, 1, 'Browser.getVersion');
    cmd(b, 1, 'Browser.getVersion');
    const forwarded = chrome.sent('Browser.getVersion').map((m) => m.id);
    expect(new Set(forwarded).size).toBe(2);
    expect(a.replyTo(1)).toMatchObject({ id: 1, result: {} });
    expect(b.replyTo(1)).toMatchObject({ id: 1, result: {} });
  });

  it('refuses blocked methods without forwarding them', () => {
    const a = connect();
    cmd(a, 7, 'Network.getAllCookies');
    expect(a.replyTo(7)?.error?.message).toMatch(/doesn't allow Network.getAllCookies/);
    expect(chrome.sent('Network.getAllCookies')).toHaveLength(0);
  });

  it('keeps a call that opens a local file from reaching Chrome on a page session', () => {
    const a = connect();
    cmd(a, 1, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    const session = a.replyTo(1)?.result.sessionId;
    cmd(a, 2, 'DOM.setFileInputFiles', { files: ['/tmp/made-up.txt'], nodeId: 1 }, session);
    expect(a.replyTo(2)).toMatchObject({
      sessionId: session,
      error: { message: expect.stringMatching(/can't open files on this computer/) },
    });
    expect(chrome.sent('DOM.setFileInputFiles')).toHaveLength(0);
  });

  it("keeps downloads in Chrome's own download folder, whatever folder the client names", () => {
    const a = connect();
    cmd(a, 1, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    const session = a.replyTo(1)?.result.sessionId;
    // What Playwright sends when it connects; it fails to connect if this is refused.
    cmd(a, 2, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: '/tmp/made-up', eventsEnabled: true });
    cmd(a, 3, 'Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/made-up' }, session);
    cmd(a, 4, 'Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/made-up' }, session);
    cmd(a, 5, 'Browser.setDownloadBehavior', { behavior: 'deny', downloadPath: '/tmp/made-up' });
    for (const id of [2, 3, 4, 5]) expect(a.replyTo(id)).toMatchObject({ result: {} });
    expect(chrome.sent('Browser.setDownloadBehavior').map((m) => m.params)).toEqual([
      { behavior: 'default', eventsEnabled: true },
      { behavior: 'default' },
      { behavior: 'deny' },
    ]);
    expect(chrome.sent('Page.setDownloadBehavior').map((m) => m.params)).toEqual([{ behavior: 'default' }]);
  });

  it('refuses non-flat sessions, so no call reaches Chrome inside Target.sendMessageToTarget', async () => {
    const a = connect();
    // CDP's flatten defaults to false: a client that leaves it out would get a non-flat session.
    cmd(a, 1, 'Target.attachToTarget', { targetId: 'T1' });
    cmd(a, 2, 'Target.attachToTarget', { targetId: 'T1', flatten: false });
    cmd(a, 3, 'Target.setAutoAttach', { autoAttach: true });
    expect(a.replyTo(1)?.error?.message).toMatch(/flattened sessions/);
    expect(a.replyTo(2)?.error?.message).toMatch(/flattened sessions/);
    expect(a.replyTo(3)?.error?.message).toMatch(/flattened sessions/);
    expect(chrome.received.filter((m) => m.method === 'Target.attachToTarget' && m.id < 2_000_000_000)).toHaveLength(0);
    expect(a.events('Target.attachedToTarget')).toHaveLength(0);

    // A refused call wrapped in a string, with or without a session, never leaves the relay.
    cmd(a, 4, 'Target.sendMessageToTarget', {
      sessionId: 'S1',
      message: JSON.stringify({ id: 1, method: 'Network.getAllCookies' }),
    });
    expect(a.replyTo(4)?.error?.message).toMatch(/doesn't allow Target.sendMessageToTarget/);
    cmd(a, 5, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    const session = a.replyTo(5)?.result?.sessionId;
    cmd(a, 6, 'Target.sendMessageToTarget', { message: JSON.stringify({ id: 1, method: 'IO.read', params: { handle: 'h' } }) }, session);
    expect(a.replyTo(6)?.error?.message).toMatch(/doesn't allow Target.sendMessageToTarget/);
    expect(chrome.sent('Target.sendMessageToTarget')).toHaveLength(0);

    // Child auto-attach on a page session must be flat too; turning auto-attach off needs no flatten.
    cmd(a, 7, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false }, session);
    expect(a.replyTo(7)?.error?.message).toMatch(/flattened sessions/);
    cmd(a, 8, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session);
    cmd(a, 9, 'Target.setAutoAttach', { autoAttach: false }, session);
    expect(a.replyTo(8)?.error).toBeUndefined();
    expect(a.replyTo(9)?.error).toBeUndefined();
    expect(chrome.sent('Target.setAutoAttach').map((m) => m.params.flatten)).toEqual([true, undefined]);
  });

  it('refuses a browser-wide session, on the browser and on a page session', () => {
    const a = connect();
    cmd(a, 1, 'Target.attachToBrowserTarget');
    cmd(a, 2, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    const session = a.replyTo(2)?.result?.sessionId;
    cmd(a, 3, 'Target.attachToBrowserTarget', {}, session);
    expect(a.replyTo(1)?.error?.message).toMatch(/browser-wide session/);
    expect(a.replyTo(3)?.error?.message).toMatch(/browser-wide session/);
    expect(chrome.sent('Target.attachToBrowserTarget')).toHaveLength(0);
  });

  it('emulates auto-attach per client, announcing pages before the reply', async () => {
    const a = connect();
    const b = connect();
    cmd(a, 1, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    cmd(b, 1, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await flush();
    const aAttach = a.events('Target.attachedToTarget');
    const bAttach = b.events('Target.attachedToTarget');
    expect(aAttach).toHaveLength(1);
    expect(bAttach).toHaveLength(1);
    expect(aAttach[0].params.sessionId).not.toBe(bAttach[0].params.sessionId);
    expect(a.inbox.indexOf(aAttach[0])).toBeLessThan(a.inbox.findIndex((m) => m.id === 1));
    // Chrome never sees a browser-wide auto-attach, so clients can't override each other.
    expect(chrome.received.filter((m) => m.method === 'Target.setAutoAttach' && !m.sessionId)).toHaveLength(0);
  });

  it('attaches auto-attach clients to new pages', async () => {
    const a = connect();
    cmd(a, 1, 'Target.setAutoAttach', { autoAttach: true, flatten: true });
    await flush();
    chrome.targets.push({ targetId: 'T2', type: 'page', url: 'about:blank' });
    mux.handleChromeMessage({ method: 'Target.targetCreated', params: { targetInfo: chrome.targets[1] } });
    await flush();
    expect(a.events('Target.attachedToTarget').map((m) => m.params.targetInfo.targetId)).toEqual(['T1', 'T2']);
  });

  it('keeps sessions private to the client that owns them', async () => {
    const a = connect();
    const b = connect();
    cmd(a, 1, 'Target.setAutoAttach', { autoAttach: true, flatten: true });
    await flush();
    const session = a.events('Target.attachedToTarget')[0].params.sessionId;

    cmd(b, 2, 'Runtime.evaluate', { expression: 'document.cookie' }, session);
    expect(b.replyTo(2)?.error?.message).toMatch(/No session/);

    mux.handleChromeMessage({ method: 'Page.loadEventFired', sessionId: session, params: {} });
    expect(a.events('Page.loadEventFired')).toHaveLength(1);
    expect(b.events('Page.loadEventFired')).toHaveLength(0);
  });

  it('routes an explicit attach to the client that asked', () => {
    const a = connect();
    cmd(a, 3, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    const sessionId = a.replyTo(3)?.result?.sessionId;
    expect(sessionId).toBe('S1');
    expect(a.events('Target.attachedToTarget')[0].params.sessionId).toBe(sessionId);
    cmd(a, 4, 'Page.enable', {}, sessionId);
    expect(a.replyTo(4)).toMatchObject({ result: {} });
  });

  it('gives a later attach to the client that asked, after an earlier attach failed', () => {
    const a = connect();
    const b = connect();
    chrome.failAttach.add('T1');
    cmd(a, 1, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    expect(a.replyTo(1)?.error).toEqual({ code: -32602, message: 'No target with given id found' });
    cmd(b, 1, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    const sessionId = b.replyTo(1)?.result?.sessionId;
    expect(b.events('Target.attachedToTarget').map((m) => m.params.sessionId)).toEqual([sessionId]);
    expect(a.events('Target.attachedToTarget')).toHaveLength(0);
    cmd(b, 2, 'Page.enable', {}, sessionId);
    expect(b.replyTo(2)).toMatchObject({ result: {} });
  });

  it('forgets a queued attach when its client leaves or its page goes', () => {
    const a = connect();
    const b = connect();
    // Chrome doesn't answer these attaches, so they stay queued.
    chrome.silent = true;
    cmd(a, 1, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    mux.removeClient(a);
    chrome.targets.push({ targetId: 'T2', type: 'page', url: 'https://example.org/' });
    cmd(b, 1, 'Target.attachToTarget', { targetId: 'T2', flatten: true });
    mux.handleChromeMessage({ method: 'Target.targetDestroyed', params: { targetId: 'T2' } });
    chrome.silent = false;

    const c = connect();
    cmd(c, 1, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    expect(c.events('Target.attachedToTarget').map((m) => m.params.sessionId)).toEqual([c.replyTo(1)?.result?.sessionId]);
    mux.handleChromeMessage({ method: 'Target.targetCreated', params: { targetInfo: chrome.targets.at(-1) } });
    cmd(c, 2, 'Target.attachToTarget', { targetId: 'T2', flatten: true });
    expect(c.events('Target.attachedToTarget').at(-1)?.params.sessionId).toBe(c.replyTo(2)?.result?.sessionId);
    expect(b.events('Target.attachedToTarget')).toHaveLength(0);
  });

  it('leaves pages on blocked sites out of Target.getTargets, as discovery does', () => {
    policy = { blocked: ['blocked.example'], allowed: [] };
    chrome.targets.push({ targetId: 'T9', type: 'page', url: 'https://blocked.example/inbox' });
    const a = connect();
    cmd(a, 1, 'Target.getTargets');
    expect(a.replyTo(1)?.result.targetInfos.map((info: Json) => info.targetId)).toEqual(['T1']);
  });

  it('refuses navigation, new tabs and attaches to blocked sites', () => {
    const a = connect();
    cmd(a, 1, 'Target.createTarget', { url: 'https://mail.google.com/' });
    expect(a.replyTo(1)?.error?.message).toMatch(/blocked-sites/);
    cmd(a, 2, 'Target.attachToTarget', { targetId: 'T1', flatten: true });
    const session = a.replyTo(2)?.result.sessionId;
    cmd(a, 3, 'Page.navigate', { url: 'file:///etc/passwd' }, session);
    expect(a.replyTo(3)?.error?.message).toMatch(/file:/);

    chrome.targets.push({ targetId: 'T9', type: 'page', url: 'https://mail.google.com/mail' });
    mux.handleChromeMessage({ method: 'Target.targetCreated', params: { targetInfo: chrome.targets.at(-1) } });
    cmd(a, 4, 'Target.attachToTarget', { targetId: 'T9', flatten: true });
    expect(a.replyTo(4)?.error?.message).toMatch(/blocked-sites/);
  });

  it('closes a page that moves to a blocked site and hides it from clients', () => {
    const a = connect();
    cmd(a, 1, 'Target.setDiscoverTargets', { discover: true });
    mux.handleChromeMessage({
      method: 'Target.targetInfoChanged',
      params: { targetInfo: { targetId: 'T1', type: 'page', url: 'https://mail.google.com/mail' } },
    });
    expect(chrome.sent('Target.closeTarget')).toEqual([expect.objectContaining({ params: { targetId: 'T1' } })]);
    expect(a.events('Target.targetInfoChanged')).toHaveLength(0);
  });

  it('announces existing targets to a client that asks for discovery', () => {
    const a = connect();
    cmd(a, 1, 'Target.setDiscoverTargets', { discover: true });
    expect(a.events('Target.targetCreated').map((m) => m.params.targetInfo.targetId)).toEqual(['T1']);
    expect(chrome.received.filter((m) => m.method === 'Target.setDiscoverTargets')).toHaveLength(1); // the relay's own
  });

  it('detaches a client’s sessions when it leaves and drops its late replies', async () => {
    const a = connect();
    cmd(a, 1, 'Target.setAutoAttach', { autoAttach: true, flatten: true });
    await flush();
    const session = a.events('Target.attachedToTarget')[0].params.sessionId;
    mux.removeClient(a);
    expect(chrome.sent('Target.detachFromTarget')).toEqual([expect.objectContaining({ params: { sessionId: session } })]);
    expect(log).toHaveBeenCalledWith('cdp client closed', expect.objectContaining({ methods: { 'Target.setAutoAttach': 1 } }));
  });

  it('answers Browser.close itself and disconnects only that client', async () => {
    const a = connect();
    cmd(a, 1, 'Browser.close');
    expect(a.replyTo(1)).toMatchObject({ result: {} });
    expect(chrome.sent('Browser.close')).toHaveLength(0);
    await flush();
    expect(a.closed).toBe(true);
  });

  it('closes every client when Chrome goes away', () => {
    const a = connect();
    const b = connect();
    mux.chromeClosed();
    expect(a.closed && b.closed).toBe(true);
    expect(mux.clientCount).toBe(0);
  });

  it('ignores malformed client messages', () => {
    const a = connect();
    mux.handleClientMessage(a, 'not json');
    mux.handleClientMessage(a, JSON.stringify({ method: 'Page.enable' }));
    expect(a.inbox).toHaveLength(0);
  });
});

describe('CdpMux credential client (ADR 0065)', () => {
  /** What the Bitwarden broker sends for a handover (stack broker/cdp.py), up to the session. */
  function attach(client: FakeClient, targetId = 'T1'): string | undefined {
    cmd(client, 1, 'Target.getTargetInfo', { targetId });
    cmd(client, 2, 'Target.attachToTarget', { targetId, flatten: true });
    return client.replyTo(2)?.result?.sessionId;
  }

  it('runs a fill and a handover on a page the agent can reach', () => {
    const broker = connect('credentials');
    const session = attach(broker);
    expect(session).toBeTruthy();
    cmd(broker, 3, 'Runtime.evaluate', { expression: 'document' }, session);
    cmd(broker, 4, 'Runtime.callFunctionOn', { objectId: 'o1', functionDeclaration: 'function(){}' }, session);
    cmd(broker, 5, 'Network.setCookies', { cookies: [{ name: 'sid', value: 'v', domain: '.example.com' }] }, session);
    cmd(broker, 6, 'Page.reload', { ignoreCache: false }, session);
    cmd(broker, 7, 'Target.detachFromTarget', { sessionId: session });
    for (const id of [1, 2, 3, 4, 5, 6, 7]) expect(broker.replyTo(id)?.error, `reply ${id}`).toBeUndefined();
    expect(chrome.sent('Network.setCookies')).toHaveLength(1);
    expect(chrome.sent('Page.reload')).toHaveLength(1);
  });

  it('refuses the agent the cookie write the credential client may make', async () => {
    const agent = connect();
    cmd(agent, 1, 'Target.setAutoAttach', { autoAttach: true, flatten: true });
    await flush();
    const session = agent.events('Target.attachedToTarget')[0].params.sessionId;
    cmd(agent, 2, 'Network.setCookies', { cookies: [{ name: 'sid', value: 'v', domain: 'example.com' }] }, session);
    expect(agent.replyTo(2)?.error?.message).toMatch(/doesn't allow Network.setCookies/);
    cmd(agent, 3, 'Page.reload', {}, session);
    expect(agent.replyTo(3)?.error).toBeUndefined();
    expect(chrome.sent('Network.setCookies')).toHaveLength(0);
  });

  it('refuses everything outside its allowlist, and page methods without its own session', () => {
    const broker = connect('credentials');
    cmd(broker, 1, 'Page.navigate', { url: 'https://example.com/' });
    cmd(broker, 2, 'Target.setAutoAttach', { autoAttach: true, flatten: true });
    cmd(broker, 3, 'Runtime.evaluate', { expression: 'document' });
    cmd(broker, 4, 'Network.setCookies', { cookies: [] });
    expect(broker.replyTo(1)?.error?.message).toMatch(/credential client/);
    expect(broker.replyTo(2)?.error?.message).toMatch(/credential client/);
    expect(broker.replyTo(3)?.error?.message).toMatch(/needs a session/);
    expect(broker.replyTo(4)?.error?.message).toMatch(/needs a session/);
    expect(chrome.received.filter((m) => ['Page.navigate', 'Runtime.evaluate', 'Network.setCookies'].includes(m.method))).toHaveLength(0);
  });

  it("can't use the agent's session", async () => {
    const agent = connect();
    const broker = connect('credentials');
    cmd(agent, 1, 'Target.setAutoAttach', { autoAttach: true, flatten: true });
    await flush();
    const session = agent.events('Target.attachedToTarget')[0].params.sessionId;
    cmd(broker, 2, 'Runtime.evaluate', { expression: 'document' }, session);
    expect(broker.replyTo(2)?.error?.message).toMatch(/No session/);
  });

  it('attaches only flattened and never sends Target.sendMessageToTarget', () => {
    const broker = connect('credentials');
    cmd(broker, 1, 'Target.attachToTarget', { targetId: 'T1' });
    cmd(broker, 2, 'Target.sendMessageToTarget', { message: '{}' });
    expect(broker.replyTo(1)?.error?.message).toMatch(/flattened sessions/);
    expect(broker.replyTo(2)?.error?.message).toMatch(/credential client/);
    expect(chrome.received.filter((m) => m.method === 'Target.attachToTarget' && m.id < 2_000_000_000)).toHaveLength(0);
    expect(chrome.sent('Target.sendMessageToTarget')).toHaveLength(0);
  });

  it('writes cookies only for the page its session is on', () => {
    const broker = connect('credentials');
    const session = attach(broker);
    cmd(broker, 3, 'Network.setCookies', { cookies: [{ name: 'sid', value: 'v', domain: 'other.example' }] }, session);
    expect(broker.replyTo(3)?.error?.message).toMatch(/only takes cookies/);
    expect(chrome.sent('Network.setCookies')).toHaveLength(0);
  });

  it('keeps the site policy: no attach to, and no description of, a page on a blocked site', () => {
    policy = { blocked: ['bank.example'], allowed: [] };
    const broker = connect('credentials');
    const blocked = { targetId: 'T9', type: 'page', url: 'https://login.bank.example/' };
    chrome.targets.push(blocked);
    mux.handleChromeMessage({ method: 'Target.targetCreated', params: { targetInfo: blocked } });
    cmd(broker, 1, 'Target.getTargetInfo', { targetId: 'T9' });
    cmd(broker, 2, 'Target.attachToTarget', { targetId: 'T9', flatten: true });
    expect(broker.replyTo(1)?.error?.message).toMatch(/No target/);
    expect(broker.replyTo(2)?.error?.message).toMatch(/bank.example/);
    expect(chrome.sent('Target.getTargetInfo')).toHaveLength(0);
    expect(chrome.sent('Target.attachToTarget').filter((m) => m.params.targetId === 'T9' && m.id < 2_000_000_000)).toHaveLength(0);
  });

  it('labels each client by role in the mux log', () => {
    const agent = connect();
    const broker = connect('credentials');
    expect(log).toHaveBeenCalledWith('cdp client connected', { client: 'agent-1' });
    expect(log).toHaveBeenCalledWith('cdp client connected', { client: 'credentials-2' });
    cmd(broker, 1, 'Page.navigate', { url: 'https://example.com/' });
    mux.removeClient(broker);
    mux.removeClient(agent);
    expect(log).toHaveBeenCalledWith('cdp client closed', {
      client: 'credentials-2',
      methods: { 'Page.navigate': 1 },
      blocked: { 'Page.navigate': 1 },
    });
  });
});
