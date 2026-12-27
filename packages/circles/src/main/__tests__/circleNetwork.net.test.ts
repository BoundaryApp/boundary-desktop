import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'hypercore-crypto';
import createTestnet from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CirclesSnapshot } from '../../shared/types';
import { CircleNetwork, type CircleNetworkOptions } from '../circleNetwork';

/**
 * Three people on a HyperDHT testnet on 127.0.0.1, each with their own store and swarm, running
 * the real Holepunch modules. Each step waits for the runtime's own change events, not a timer.
 */

interface Person {
  net: CircleNetwork;
  /** Resolves once the snapshot satisfies `test`, checked on every change. */
  until(test: (snapshot: CirclesSnapshot) => boolean): Promise<CirclesSnapshot>;
}

let testnet: Awaited<ReturnType<typeof createTestnet>>;
let dir: string;
const people: Person[] = [];
const removed = new Map<Person, string[]>();
/** Who each person's device reported leaving, as an admin. */
const departed = new Map<Person, string[]>();
/** Diagnostics events each person's device logged, in order. */
const diags = new Map<Person, Array<{ event: string; data: Record<string, unknown> }>>();

async function person(
  name: string,
  seeds = { identitySeed: crypto.randomBytes(32), deviceSeed: crypto.randomBytes(32) },
  extra: Partial<CircleNetworkOptions> = {}
): Promise<Person> {
  const waiters = new Set<() => void>();
  const logged: Array<{ event: string; data: Record<string, unknown> }> = [];
  const net = new CircleNetwork({
    storageDir: path.join(dir, name),
    ...seeds,
    name,
    bootstrap: testnet.bootstrap.map((node: { host: string; port: number }) => `${node.host}:${node.port}`),
    onChange: () => waiters.forEach((wake) => wake()),
    onRemoved: (key) => {
      removed.set(made, [...(removed.get(made) ?? []), key]);
      waiters.forEach((wake) => wake());
    },
    onMemberLeft: ({ name: left }) => {
      departed.set(made, [...(departed.get(made) ?? []), left]);
      waiters.forEach((wake) => wake());
    },
    diag: (event, data) => {
      logged.push({ event, data });
      waiters.forEach((wake) => wake());
    },
    ...extra,
  });
  await net.ready();
  const until = (test: (snapshot: CirclesSnapshot) => boolean) =>
    new Promise<CirclesSnapshot>((resolve) => {
      const check = () => {
        const snapshot = net.snapshot();
        if (!test(snapshot)) return;
        waiters.delete(check);
        resolve(snapshot);
      };
      waiters.add(check);
      check();
    });
  const made = { net, until };
  people.push(made);
  diags.set(made, logged);
  return made;
}

const circleOf = (snapshot: CirclesSnapshot, key: string) => snapshot.circles.find((circle) => circle.key === key);
const memberNamed = (snapshot: CirclesSnapshot, key: string, name: string) =>
  circleOf(snapshot, key)?.members.find((member) => member.name === name);

/** Every core in a person's store, as discovery keys. */
async function storedCores({ net }: Person): Promise<string[]> {
  const { store } = net as unknown as {
    store: { storage: { createCoreStream(): AsyncIterable<{ discoveryKey: Buffer }> } };
  };
  const cores: string[] = [];
  for await (const { discoveryKey } of store.storage.createCoreStream()) cores.push(discoveryKey.toString('hex'));
  return cores;
}

beforeAll(async () => {
  testnet = await createTestnet(4);
  dir = await mkdtemp(path.join(tmpdir(), 'boundary-circles-'));
});

afterAll(async () => {
  for (const { net } of people) await net.close();
  await testnet.destroy();
  await rm(dir, { recursive: true, force: true });
});

describe('Circles over a local DHT', () => {
  let ada: Person;
  let bo: Person;
  let cy: Person;
  let key: string;

  it('creates a Circle with its creator as the only admin', async () => {
    ada = await person('Ada');
    const secrets = await ada.net.createCircle('Garden club');
    key = secrets.key!;
    expect(secrets.encryptionKey).toMatch(/^[0-9a-f]{64}$/);
    const circle = circleOf(ada.net.snapshot(), key)!;
    expect(circle.name).toBe('Garden club');
    expect(circle.myRole).toBe('admin');
    expect(circle.members).toEqual([expect.objectContaining({ name: 'Ada', role: 'admin', isMe: true, online: true })]);
  });

  it('admits an invitee while an admin is online, and both see each other online', async () => {
    bo = await person('Bo');
    const invite = await ada.net.createInvite(key, Date.now() + 60 * 60_000);
    const joined = await bo.net.joinCircle(invite.code);
    expect(joined).toMatchObject({ key, name: 'Garden club' });

    const seenByBo = await bo.until((s) => circleOf(s, key)?.members.length === 2 && Boolean(memberNamed(s, key, 'Ada')?.online));
    expect(circleOf(seenByBo, key)!.myRole).toBe('member');
    expect(circleOf(seenByBo, key)!.writable).toBe(true);
    await ada.until((s) => Boolean(memberNamed(s, key, 'Bo')?.online));
    // The same identity is visible across Circles (ADR 0032 §2).
    expect(memberNamed(ada.net.snapshot(), key, 'Bo')!.identity).toBe(bo.net.snapshot().identity);
    expect(circleOf(ada.net.snapshot(), key)!.invites).toEqual([
      expect.objectContaining({ id: invite.id, used: true, revoked: false }),
    ]);
  });

  it('counts each Circle’s updates, refreshes, scans and applies for the heartbeat', async () => {
    const circles = bo.net.diagnostics().circles as Array<{ circle: string; counts: Record<string, number> }>;
    const { counts } = circles.find((circle) => key.startsWith(circle.circle))!;
    expect(Object.keys(counts).sort()).toEqual(['appliedNodes', 'applies', 'refreshes', 'scans', 'scansQueued', 'updates']);
    expect(counts.updates).toBeGreaterThan(0);
    expect(counts.refreshes).toBeGreaterThan(0);
    expect(counts.scans).toBeGreaterThan(0);
    expect(counts.applies).toBeGreaterThan(0);
    expect(counts.appliedNodes).toBeGreaterThanOrEqual(counts.applies);
    expect(counts.scansQueued).toBeGreaterThanOrEqual(0);
  });

  it('reports swarm connect counters in diagnostics', async () => {
    const swarm = ada.net.diagnostics().swarm as Record<string, unknown>;
    expect(Object.keys(swarm).sort()).toEqual([
      'attempted',
      'clientClosed',
      'clientOpened',
      'explicit',
      'serverClosed',
      'serverOpened',
      'topics',
    ]);
    for (const value of Object.values(swarm)) expect(typeof value).toBe('number');
    expect(swarm.topics).toBeGreaterThanOrEqual(1);
    expect((swarm.attempted as number) + (swarm.serverOpened as number)).toBeGreaterThanOrEqual(1);
  });

  it('stops a join waiting for an admin, and keeps nothing', async () => {
    // The only admin goes offline, so the invite can't be answered.
    const host = await person('Host');
    const quiet = (await host.net.createCircle('Quiet room')).key!;
    const invite = await host.net.createInvite(quiet, Date.now() + 60_000);
    await host.net.close();
    const guest = await person('Guest');
    const joining = guest.net.joinCircle(invite.code);
    guest.net.cancelJoin();
    await expect(joining).rejects.toThrow(/cancelled/);
    expect(guest.net.snapshot().circles).toHaveLength(0);
  });

  it('refuses a used, an expired and a revoked invite', async () => {
    cy = await person('Cy');
    const used = circleOf(ada.net.snapshot(), key)!.invites[0];
    expect(used.used).toBe(true);

    const expired = await ada.net.createInvite(key, Date.now() - 1);
    await expect(cy.net.joinCircle(expired.code)).rejects.toThrow(/expired/);

    const revoked = await ada.net.createInvite(key, Date.now() + 60 * 60_000);
    await ada.net.revokeInvite(key, revoked.id);
    await expect(cy.net.joinCircle(revoked.code)).rejects.toThrow(/refused/);
    expect(circleOf(cy.net.snapshot(), key)).toBeUndefined();
  });

  it('ignores admin operations from a member', async () => {
    await bo.net.setRole(key, bo.net.snapshot().identity, 'admin');
    await bo.net.createInvite(key, Date.now() + 60_000);
    const circle = circleOf(bo.net.snapshot(), key)!;
    expect(circle.myRole).toBe('member');
    expect(circle.invites.every((invite) => invite.used || invite.revoked || invite.expires < Date.now())).toBe(true);
  });

  it('lets an admin promote a member, who can then invite', async () => {
    await ada.net.setRole(key, bo.net.snapshot().identity, 'admin');
    await bo.until((s) => circleOf(s, key)?.myRole === 'admin');
    const invite = await bo.net.createInvite(key, Date.now() + 60 * 60_000);
    await cy.net.joinCircle(invite.code);
    await ada.until((s) => circleOf(s, key)?.members.length === 3);
  });

  it('removes a member, who stops hearing from the Circle', async () => {
    await ada.net.removeMember(key, cy.net.snapshot().identity);
    await ada.until((s) => circleOf(s, key)?.members.length === 2);
    await bo.until((s) => circleOf(s, key)?.members.length === 2);
    await ada.until((s) => !memberNamed(s, key, 'Cy'));
    // An admin tells Cy, so the Circle closes on Cy's device and main can forget it.
    await cy.until((s) => !circleOf(s, key) && removed.has(cy));
    expect(removed.get(cy)).toEqual([key]);
  });

  it('revokes the open invites of an admin who is demoted', async () => {
    await ada.net.setRole(key, bo.net.snapshot().identity, 'admin');
    await bo.until((s) => circleOf(s, key)?.myRole === 'admin');
    const invite = await bo.net.createInvite(key, Date.now() + 60 * 60_000);
    await ada.until((s) => circleOf(s, key)?.invites.some((open) => open.id === invite.id) === true);
    await ada.net.setRole(key, bo.net.snapshot().identity, 'member');
    await bo.until((s) => circleOf(s, key)?.myRole === 'member');
    const dee = await person('Dee');
    await expect(dee.net.joinCircle(invite.code)).rejects.toThrow();
    await ada.net.setRole(key, bo.net.snapshot().identity, 'admin');
    await bo.until((s) => circleOf(s, key)?.myRole === 'admin');
  });

  it('tells a member removed while offline when they come back', async () => {
    const seeds = { identitySeed: crypto.randomBytes(32), deviceSeed: crypto.randomBytes(32) };
    const eve = await person('Eve', seeds);
    const invite = await ada.net.createInvite(key, Date.now() + 60 * 60_000);
    const secrets = await eve.net.joinCircle(invite.code);
    await ada.until((s) => Boolean(memberNamed(s, key, 'Eve')?.online));
    const identity = eve.net.snapshot().identity;
    await eve.net.close();
    await ada.net.removeMember(key, identity);
    await ada.until((s) => !memberNamed(s, key, 'Eve'));

    const back = await person('Eve', seeds);
    await back.net.openCircle(secrets);
    await back.until((s) => !circleOf(s, key) && removed.has(back));
    expect(removed.get(back)).toEqual([key]);
  });

  it('lets a member who left join again and write', async () => {
    const ada = await person('ada-rejoin');
    const bo = await person('bo-rejoin');
    const { key } = await ada.net.createCircle('Workshop');
    await bo.net.joinCircle((await ada.net.createInvite(key, Date.now() + 60 * 60_000)).code);
    await ada.until((snapshot) => Boolean(memberNamed(snapshot, key, 'bo-rejoin')));
    await bo.net.leaveCircle(key);
    await ada.until((snapshot) => !memberNamed(snapshot, key, 'bo-rejoin'));
    await bo.until(() => Boolean(removed.get(bo)?.includes(key)));
    expect(departed.get(ada)).toEqual(['bo-rejoin']);

    await bo.net.joinCircle((await ada.net.createInvite(key, Date.now() + 60 * 60_000)).code);
    await bo.net.publishOffer(key, { models: [{ id: 'm', tools: true }], available: true, away: false });
    await ada.until((snapshot) => circleOf(snapshot, key)?.offers.length === 1);
  });

  it('tells a member who rejoined and left again on the same connection, even if the admin then deletes the Circle', async () => {
    const ada = await person('ada-again');
    const bo = await person('bo-again');
    const { key } = await ada.net.createCircle('Shed');
    const invite = async () => (await ada.net.createInvite(key, Date.now() + 60 * 60_000)).code;
    const notices = () =>
      (diags.get(ada) ?? []).filter(({ event, data }) => event === 'removal.notice-sent' && key.startsWith(String(data.circle)));
    // A second Circle they share keeps the connection open through both leaves.
    const kept = (await ada.net.createCircle('House')).key!;
    await bo.net.joinCircle((await ada.net.createInvite(kept, Date.now() + 60 * 60_000)).code);
    await bo.net.joinCircle(await invite());
    await ada.until((snapshot) => Boolean(memberNamed(snapshot, key, 'bo-again')?.online));
    const connects = () => (diags.get(ada) ?? []).filter(({ event }) => event === 'peer.connect').length;
    const connected = connects();
    await bo.net.leaveCircle(key);
    await ada.until((snapshot) => !memberNamed(snapshot, key, 'bo-again'));
    await bo.until(() => removed.get(bo)?.filter((left) => left === key).length === 1);

    await bo.net.joinCircle(await invite());
    await ada.until((snapshot) => Boolean(memberNamed(snapshot, key, 'bo-again')));
    await bo.net.leaveCircle(key);
    await ada.until((snapshot) => !memberNamed(snapshot, key, 'bo-again'));
    // The admin deletes at once, so a signed view that drops Bo can't reach Bo: only the notice can.
    await ada.net.deleteCircle(key);
    await bo.until(() => removed.get(bo)?.filter((left) => left === key).length === 2);
    expect(bo.net.snapshot().leaving).toBeUndefined();
    expect(notices()).toHaveLength(2);
    expect(connects()).toBe(connected);
  });

  it('finishes a leave made while the only admin was offline, after a restart, and tells the admin', async () => {
    const adaSeeds = { identitySeed: crypto.randomBytes(32), deviceSeed: crypto.randomBytes(32) };
    const boSeeds = { identitySeed: crypto.randomBytes(32), deviceSeed: crypto.randomBytes(32) };
    const ada = await person('ada-away', adaSeeds);
    const adaSecrets = await ada.net.createCircle('Allotment');
    const key = adaSecrets.key!;
    const bo = await person('bo-away', boSeeds);
    const boSecrets = await bo.net.joinCircle((await ada.net.createInvite(key, Date.now() + 60 * 60_000)).code);
    await ada.until((snapshot) => Boolean(memberNamed(snapshot, key, 'bo-away')?.online));
    await ada.net.close();

    await bo.net.leaveCircle(key);
    expect(circleOf(bo.net.snapshot(), key)).toBeUndefined();
    expect(bo.net.snapshot().leaving).toEqual([{ key, name: 'Allotment' }]);
    await expect(bo.net.postMessage(key, 'general', 'hi')).rejects.toThrow(/Not a member/);

    // Main keeps the secrets marked as leaving, so the Circle opens that way after a restart.
    await bo.net.close();
    const boBack = await person('bo-away', boSeeds);
    await boBack.net.openCircle({ ...boSecrets, leaving: true });
    expect(boBack.net.snapshot()).toMatchObject({ circles: [], leaving: [{ key }] });

    const adaBack = await person('ada-away', adaSeeds);
    await adaBack.net.openCircle(adaSecrets);
    await adaBack.until((snapshot) => circleOf(snapshot, key)?.members.length === 1);
    await boBack.until(() => Boolean(removed.get(boBack)?.includes(key)));
    expect(boBack.net.snapshot().leaving).toBeUndefined();
    expect(departed.get(adaBack)).toEqual(['bo-away']);
  });

  it('keeps the last admin from leaving, and lets a member leave', async () => {
    await ada.net.setRole(key, bo.net.snapshot().identity, 'member');
    await expect(ada.net.leaveCircle(key)).rejects.toThrow(/last admin/);
    await bo.until((s) => circleOf(s, key)?.myRole === 'member');
    await bo.net.leaveCircle(key);
    expect(circleOf(bo.net.snapshot(), key)).toBeUndefined();
    await ada.until((s) => circleOf(s, key)?.members.length === 1);
  });

  it('deletes a Circle with one member, purging its cores and leaving other Circles', async () => {
    const seeds = { identitySeed: crypto.randomBytes(32), deviceSeed: crypto.randomBytes(32) };
    const ada = await person('ada-delete', seeds);
    const bo = await person('bo-delete');
    const kept = await ada.net.createCircle('Kept');
    const coresBefore = await storedCores(ada);

    const { key } = await ada.net.createCircle('Short-lived');
    await bo.net.joinCircle((await ada.net.createInvite(key, Date.now() + 60 * 60_000)).code);
    await ada.until((snapshot) => Boolean(memberNamed(snapshot, key, 'bo-delete')));
    await expect(ada.net.deleteCircle(key)).rejects.toThrow(/last member/);
    await expect(bo.net.deleteCircle(key)).rejects.toThrow(/last member/);
    await ada.net.removeMember(key, bo.net.snapshot().identity);
    await ada.until((snapshot) => !memberNamed(snapshot, key, 'bo-delete'));
    const coresFull = await storedCores(ada);

    await ada.net.deleteCircle(key);
    expect(circleOf(ada.net.snapshot(), key)).toBeUndefined();
    const coresAfter = await storedCores(ada);
    expect(coresAfter.length).toBeLessThan(coresFull.length);
    expect(coresBefore.every((core) => coresAfter.includes(core))).toBe(true);
    expect(coresAfter).not.toContain(crypto.discoveryKey(Buffer.from(key, 'hex')).toString('hex'));

    // The other Circle's data survives a restart on the same store.
    await ada.net.close();
    const back = await person('ada-delete', seeds);
    await back.net.openCircle(kept);
    expect(circleOf(back.net.snapshot(), kept.key!)).toMatchObject({ name: 'Kept', myRole: 'admin' });
    await expect(back.net.createInvite(kept.key!, Date.now() + 60 * 60_000)).resolves.toMatchObject({ code: expect.any(String) });
  });
});

describe('Redialling Circle devices', () => {
  const redialMs = 1_000;
  const redials = (who: Person) => (diags.get(who) ?? []).filter(({ event }) => event === 'peer.redial');
  const swarmOf = (who: Person) => who.net.diagnostics().swarm as { explicit: number };
  const peersOf = (who: Person) =>
    (who.net as unknown as { peers: { redial(): void; redialTimer: NodeJS.Timeout } }).peers;
  const redialNow = (who: Person) => peersOf(who).redial();

  it('reconnects to a member whose network process restarted', async () => {
    const boSeeds = { identitySeed: crypto.randomBytes(32), deviceSeed: crypto.randomBytes(32) };
    const ada = await person('ada-redial', undefined, { redialMs });
    const bo = await person('bo-redial', boSeeds, { redialMs });
    const { key } = await ada.net.createCircle('Porch');
    const secrets = await bo.net.joinCircle((await ada.net.createInvite(key, Date.now() + 60 * 60_000)).code);
    await ada.until((s) => Boolean(memberNamed(s, key, 'bo-redial')?.online));

    await bo.net.close();
    await ada.until((s) => memberNamed(s, key, 'bo-redial')?.online === false);
    const back = await person('bo-redial', boSeeds, { redialMs });
    await back.net.openCircle(secrets);
    await ada.until((s) => Boolean(memberNamed(s, key, 'bo-redial')?.online));
    await back.until((s) => Boolean(memberNamed(s, key, 'ada-redial')?.online));
  });

  it('serves every Circle once started, before the first one has finished announcing', async () => {
    const boSeeds = { identitySeed: crypto.randomBytes(32), deviceSeed: crypto.randomBytes(32) };
    const ada = await person('ada-start', undefined, { redialMs });
    const bo = await person('bo-start', boSeeds, { redialMs });
    const secrets = [];
    for (const name of ['Attic', 'Cellar']) {
      const { key } = await ada.net.createCircle(name);
      secrets.push(await bo.net.joinCircle((await ada.net.createInvite(key!, Date.now() + 60 * 60_000)).code));
    }
    const [attic, cellar] = secrets.map((secret) => secret.key!);
    await bo.net.close();
    await ada.until((s) => memberNamed(s, attic, 'bo-start')?.online === false);

    // Bo's first Circle connects to Ada but its announce takes until the test lets it finish.
    const back = await person('bo-start', boSeeds, { redialMs });
    const { swarm } = back.net as unknown as { swarm: { join(...args: unknown[]): { flushed(): Promise<unknown> } } };
    const join = swarm.join.bind(swarm);
    let announced: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (announced = resolve));
    vi.spyOn(swarm, 'join').mockImplementationOnce((...args) => {
      const discovery = join(...args);
      discovery.flushed = () => held;
      return discovery;
    });
    let ready = false;
    const opening = back.net.openCircles(secrets).then(() => (ready = true));

    await ada.until((s) => Boolean(memberNamed(s, cellar, 'bo-start')?.online));
    await back.until((s) => Boolean(memberNamed(s, cellar, 'ada-start')?.online));
    // No offer, so 503; a Circle that isn't open yet would answer 403, as if Ada weren't a member.
    const answer = await ada.net.requestSharedModel(cellar, back.net.snapshot().identity, { method: 'GET', path: '/v1/models' });
    expect(answer.status).toBe(503);
    expect(back.net.snapshot().circles.map((circle) => circle.key)).toEqual([attic, cellar]);
    expect(ready).toBe(false);
    announced();
    await opening;
  });

  it('opens the other Circles when one fails to open', async () => {
    const seeds = { identitySeed: crypto.randomBytes(32), deviceSeed: crypto.randomBytes(32) };
    const ada = await person('ada-broken', seeds);
    const { key: _key, ...broken } = await ada.net.createCircle('Broken');
    const good = await ada.net.createCircle('Good');
    await ada.net.close();
    const log = vi.fn();
    const back = await person('ada-broken', seeds, { log });
    await back.net.openCircles([{ ...broken, key: 'not a key' }, good]);
    expect(back.net.snapshot().circles.map((circle) => circle.key)).toEqual([good.key]);
    expect(log).toHaveBeenCalledWith('circle failed to open', expect.objectContaining({ error: expect.any(String) }));
  });

  it('dials known devices that are not connected, and stops once they are removed', async () => {
    const ada = await person('ada-dial', undefined, { redialMs });
    const bo = await person('bo-dial', undefined, { redialMs });
    const { key } = await ada.net.createCircle('Yard');
    await bo.net.joinCircle((await ada.net.createInvite(key, Date.now() + 60 * 60_000)).code);
    await ada.until((s) => Boolean(memberNamed(s, key, 'bo-dial')?.online));
    const identity = bo.net.snapshot().identity;

    await bo.net.close();
    await ada.until(() => redials(ada).some(({ data }) => data.dialling === 1) && swarmOf(ada).explicit === 1);

    await ada.net.removeMember(key, identity);
    await ada.until((s) => !memberNamed(s, key, 'bo-dial'));
    // The interval would do this within a second; called here, since leaving logs nothing to wait on.
    const before = redials(ada).length;
    redialNow(ada);
    expect(swarmOf(ada).explicit).toBe(0);
    expect(redials(ada)).toHaveLength(before);
  });

  it('never dials its own device and stops dialling after close', async () => {
    const ada = await person('ada-alone', undefined, { redialMs });
    await ada.net.createCircle('Attic');
    redialNow(ada);
    expect(redials(ada)).toHaveLength(0);
    expect(swarmOf(ada).explicit).toBe(0);

    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const timer = peersOf(ada).redialTimer;
    expect(timer).toBeDefined();
    await ada.net.close();
    expect(cleared).toHaveBeenCalledWith(timer);
    cleared.mockRestore();
    const logged = diags.get(ada)!.length;
    redialNow(ada);
    expect(diags.get(ada)).toHaveLength(logged);
  });
});
