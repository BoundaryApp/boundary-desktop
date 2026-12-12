import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'hypercore-crypto';
import createTestnet from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  parseServiceKeys,
  parseServiceKeysAck,
  parseServiceKeysWithdrawn,
  SERVICE_KEYS_ACK_TOPIC,
  SERVICE_KEYS_TOPIC,
  SERVICE_KEYS_WITHDRAWN_TOPIC,
  type ServiceKeysAck,
} from '../../shared/serviceHandout';
import type { ShareLevel } from '../../shared/serviceOffers';
import type { CirclesSnapshot } from '../../shared/types';
import { CircleNetwork } from '../circleNetwork';
import type { CircleSignal } from '../circleSignals';
import { createSharedServices, type ServiceGrantsState, type StoredServiceGrantsState } from '../sharedServices';
import { createUsedServices, type HandedOutKeys, type ServiceRegistry, type UsedService } from '../usedServices';

/**
 * **Works while I'm offline** over a HyperDHT testnet (ADR 0072 §7): Ada's shared services hand
 * Bo his keys on `service-keys`, Bo's used services register with them and answer on
 * `service-keys-ack`, and a withdrawal goes the same way. The stack, Twenty and the gateway are
 * stand-ins; the signals between the two networks are real. Waits on signals, never a timer.
 */

const SERVICE = 'twenty.acme';
const URL = 'https://crm.example.com/mcp';
const SLUG = 'ada-family';

interface Person {
  net: CircleNetwork;
  identity: string;
  /** Resolves with the next signal on `topic`. */
  next(topic: string): Promise<CircleSignal>;
  /** Calls `handler` for every signal on `topic`. */
  on(topic: string, handler: (signal: CircleSignal) => void): void;
  until(test: (snapshot: CirclesSnapshot) => boolean): Promise<void>;
}

let testnet: Awaited<ReturnType<typeof createTestnet>>;
let dir: string;
const nets: CircleNetwork[] = [];

async function person(name: string): Promise<Person> {
  const waiters = new Set<() => void>();
  const handlers = new Map<string, Array<(signal: CircleSignal) => void>>();
  const net = new CircleNetwork({
    storageDir: path.join(dir, name),
    identitySeed: crypto.randomBytes(32),
    deviceSeed: crypto.randomBytes(32),
    name,
    bootstrap: testnet.bootstrap.map((node: { host: string; port: number }) => `${node.host}:${node.port}`),
    onChange: () => waiters.forEach((wake) => wake()),
    onSignal: (signal) => {
      const list = handlers.get(signal.topic) ?? [];
      handlers.set(signal.topic, []);
      list.forEach((handler) => handler(signal));
    },
  });
  await net.ready();
  net.setSignalTopics([SERVICE_KEYS_TOPIC, SERVICE_KEYS_ACK_TOPIC, SERVICE_KEYS_WITHDRAWN_TOPIC]);
  nets.push(net);
  const on = (topic: string, handler: (signal: CircleSignal) => void) => handlers.set(topic, [...(handlers.get(topic) ?? []), handler]);
  return {
    net,
    identity: net.identity.publicKey.toString('hex'),
    on,
    next: (topic) => new Promise((resolve) => on(topic, resolve)),
    until: (test) =>
      new Promise((resolve) => {
        const check = () => {
          if (!test(net.snapshot())) return;
          waiters.delete(check);
          resolve();
        };
        waiters.add(check);
        check();
      }),
  };
}

beforeAll(async () => {
  testnet = await createTestnet(4);
  dir = await mkdtemp(path.join(tmpdir(), 'boundary-handout-'));
});

afterAll(async () => {
  for (const net of nets) await net.close();
  await testnet.destroy();
  await rm(dir, { recursive: true, force: true });
});

describe('Works while I’m offline between two networks', () => {
  let ada: Person;
  let bo: Person;
  let circle: string;
  let grants: StoredServiceGrantsState = { grants: [], revoke: [] };
  let minted = 0;
  const registered: Array<{ endpoint: string; ro: string }> = [];
  let used: UsedService[] = [];
  let handouts: HandedOutKeys[] = [];

  const shared = () =>
    createSharedServices({
      load: async () => structuredClone(grants),
      save: async (next: ServiceGrantsState) => {
        grants = structuredClone(next);
      },
      mintsMemberKeys: () => true,
      mintKeys: async (_service, _name, level: ShareLevel) => {
        const key = () => ({ id: `key-${++minted}`, token: `token-${minted}` });
        const read = key();
        return level === 'write' ? { read, write: key() } : { read };
      },
      revokeKeys: async () => undefined,
      upstreamFor: async () => null,
      instanceKeys: async () => null,
      setOffer: async () => undefined,
      deleteOffer: async () => undefined,
      push: async () => undefined,
      handout: async () => ({ url: URL }),
      send: (key, identity, topic, payload) => ada.net.sendSignal(key, topic, payload, identity) > 0,
      log: () => undefined,
    });

  const registry: ServiceRegistry = {
    list: async () => [{ slug: SLUG, endpoint: true, access: 'read', trust: 'untrusted' }],
    register: async (_slug, endpoint, values) => void registered.push({ endpoint, ro: values.ro }),
    unregister: async () => undefined,
    setTrust: async () => undefined,
    reload: async () => undefined,
  };

  const usedServices = () =>
    createUsedServices({
      load: async () => used.map((entry) => ({ ...entry })),
      save: async (list) => {
        used = list;
      },
      registry: () => registry,
      trusted: () => false,
      listen: async (_entry, port) => ({ port: port || 41000, close: async () => undefined }),
      exclusive: (work) => work(),
      loadHandouts: async () => handouts.map((handout) => ({ ...handout })),
      saveHandouts: async (list) => {
        handouts = list;
      },
      checkKey: async () => 'ok',
      probe: async (): Promise<number> => 200,
      log: () => undefined,
    });

  beforeAll(async () => {
    ada = await person('Ada');
    bo = await person('Bo');
    circle = (await ada.net.createCircle('Family')).key!;
    await bo.net.joinCircle((await ada.net.createInvite(circle, Date.now() + 60_000)).code);
    const both = (snapshot: CirclesSnapshot) =>
      (snapshot.circles.find((c) => c.key === circle)?.members.filter((member) => member.online).length ?? 0) === 2;
    await Promise.all([ada.until(both), bo.until(both)]);
    used = [{ circle, provider: ada.identity, service: SERVICE, slug: SLUG, port: 41000, tokens: { read: 'l-ro', write: 'l-rw' }, access: 'read' }];
  });

  /** Bo answers what arrives as main would: takes it, then acks to the sender. */
  async function boAnswers(signal: CircleSignal, work: () => Promise<ServiceKeysAck>): Promise<void> {
    expect(signal.from).toBe(ada.identity);
    expect(bo.net.sendSignal(signal.circle, SERVICE_KEYS_ACK_TOPIC, await work(), signal.from)).toBe(1);
  }

  it('hands Bo his keys, sends them again after one is lost, and stops once he answers', async () => {
    const provider = shared();
    const member = usedServices();
    await provider.grant({ circle, service: SERVICE, identity: bo.identity, memberName: 'Bo', circleName: 'Family', level: 'read' });

    // The first hand-out is lost: Bo's side doesn't take it.
    const lost = bo.next(SERVICE_KEYS_TOPIC);
    await provider.setOffline({ circle, service: SERVICE, identity: bo.identity, memberName: 'Bo', circleName: 'Family', offline: true });
    expect(parseServiceKeys((await lost).payload)).toMatchObject({ service: SERVICE, url: URL, read: { id: 'key-1' } });

    // Circles start again, or Bo comes online: it goes again, and this time he answers.
    const arriving = bo.next(SERVICE_KEYS_TOPIC);
    const answered = ada.next(SERVICE_KEYS_ACK_TOPIC);
    expect(await provider.handOut((key, identity) => key === circle && identity === bo.identity)).toBe(1);
    const signal = await arriving;
    await boAnswers(signal, () => member.receiveKeys(signal.circle, signal.from, parseServiceKeys(signal.payload)!));
    const ack = await answered;
    expect(ack.from).toBe(bo.identity);
    await provider.acknowledged(ack.circle, ack.from, parseServiceKeysAck(ack.payload)!);

    expect(registered.at(-1)).toEqual({ endpoint: URL, ro: 'token-1' });
    expect(used[0]).toMatchObject({ direct: true });
    expect(await provider.handOut(() => true)).toBe(0);
  });

  it('withdraws the keys, and Bo goes back through Ada’s Mac and answers', async () => {
    const provider = shared();
    const member = usedServices();
    const arriving = bo.next(SERVICE_KEYS_WITHDRAWN_TOPIC);
    const answered = ada.next(SERVICE_KEYS_ACK_TOPIC);
    await provider.setOffline({ circle, service: SERVICE, identity: bo.identity, memberName: 'Bo', circleName: 'Family', offline: false });

    const signal = await arriving;
    await boAnswers(signal, () => member.receiveWithdrawn(signal.circle, signal.from, parseServiceKeysWithdrawn(signal.payload)!.service));
    const ack = await answered;
    await provider.acknowledged(ack.circle, ack.from, parseServiceKeysAck(ack.payload)!);

    expect(registered.at(-1)).toEqual({ endpoint: 'http://host.docker.internal:41000', ro: 'l-ro' });
    expect(used[0]!.direct).toBeUndefined();
    expect(handouts).toEqual([]);
    expect(grants.withdrawn).toEqual([]);
    expect(await provider.handOut(() => true)).toBe(0);
  });
});
