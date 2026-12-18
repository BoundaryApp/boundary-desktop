import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNetwork, fixtureConductor, fixtureTester } from '../../__tests__/fixtureHost';
import { parseTestPackage, type BundledPackage } from '../../core';
import { FIXTURE_VOCABULARY } from '../../core/__tests__/fixtureVocabulary';
import type { RunKeeps } from '../conductor';

const CHANNEL = 'room';

async function done(state: () => { status: string } | null): Promise<void> {
  for (let i = 0; i < 4_000 && state()?.status !== 'done'; i++) await vi.advanceTimersByTimeAsync(250);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A developer-only package that deletes something and keeps one scope. */
function keepingPackage(): BundledPackage {
  const parsed = parseTestPackage(
    {
      format: 'fixture-package/1',
      id: 'keeping',
      title: 'Keeping',
      roles: { lead: { who: 'developer', destroys: ['Drafts'], keeps: ['store:drafts'] } },
      logs: [],
      steps: [{ id: 'lead-do', role: 'lead', action: 'app.do', args: { thing: 'y' } }],
    },
    { ...FIXTURE_VOCABULARY, keepScopes: ['store:drafts'] },
  );
  if (parsed.ok === false) throw new Error(parsed.errors.join('; '));
  return { pkg: parsed.pkg, hash: 'k'.repeat(64), text: '' };
}

function fakeKeeps(covers: RunKeeps['copies']): RunKeeps {
  return {
    copies: covers,
    take: async () => ({ ok: true }),
    restore: async () => ({ restored: true, failed: [] }),
    pending: () => false,
    report: () => undefined,
    forget: () => undefined,
  };
}

describe('a conductor and a tester host on one transport', () => {
  it.each(['everything', 'only'] as const)('says on the warning card that the backup copies %s, as the host’s keeps say', async (covers) => {
    const net = createMemoryNetwork(CHANNEL);
    const { conductor, cards } = fixtureConductor(net.transportFor('lead'), { packages: [keepingPackage()], keeps: fakeKeeps(covers) });
    const ask = vi.spyOn(cards, 'ask');
    await conductor.start({ packageId: 'keeping', channel: CHANNEL, assignments: {} });
    await done(() => conductor.state());
    expect(ask.mock.calls[0][0]).toMatchObject({ kind: 'destructive', backup: covers });
  });

  it('runs a two-role package to a passed report', async () => {
    const net = createMemoryNetwork(CHANNEL);
    const { conductor, writeReport } = fixtureConductor(net.transportFor('lead'));
    const { recordRun } = fixtureTester(net.transportFor('peer'));
    await expect(conductor.start({ packageId: 'echo', channel: CHANNEL, assignments: { peer: 'peer' } })).resolves.toMatchObject({ ok: true });
    await done(() => conductor.state());
    const report = writeReport.mock.calls[0][0];
    expect(report.format).toBe('fixture-report/1');
    expect(report.status).toBe('passed');
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['peer-do', 'passed'],
      ['lead-do', 'passed'],
    ]);
    expect(recordRun).toHaveBeenCalledWith(expect.objectContaining({ channel: CHANNEL, developer: 'Dana', endedBy: 'developer' }));
  });

  it('words a refusal with the default machine text', async () => {
    const net = createMemoryNetwork(CHANNEL);
    const { conductor } = fixtureConductor(net.transportFor('lead'));
    fixtureTester(net.transportFor('peer'), { allowed: false });
    await expect(conductor.start({ packageId: 'echo', channel: CHANNEL, assignments: { peer: 'peer' } })).resolves.toEqual({
      ok: false,
      error: 'Test runs aren’t allowed from this channel on Sam’s machine.',
    });
  });

  it('refuses the start with the host’s leftovers counts and wording, then clears them', async () => {
    const net = createMemoryNetwork(CHANNEL);
    const { conductor } = fixtureConductor(net.transportFor('lead'));
    fixtureTester(net.transportFor('peer'), { left: { things: 2 } });
    const input = { packageId: 'echo', channel: CHANNEL, assignments: { peer: 'peer' } };
    await expect(conductor.start(input)).resolves.toEqual({
      ok: false,
      error: 'Left behind: Sam 2.',
      code: 'leftovers',
      leftovers: { lead: { things: 0 }, peer: { things: 2 } },
    });
    await done(() => conductor.state());
    await expect(conductor.start({ ...input, clearLeftovers: true })).resolves.toMatchObject({ ok: true });
  });

  it('ends a run whose tester leaves the transport as stopped, with the machine wording', async () => {
    const net = createMemoryNetwork(CHANNEL);
    const { conductor, writeReport } = fixtureConductor(net.transportFor('lead'));
    fixtureTester(net.transportFor('peer'));
    await conductor.start({ packageId: 'echo', channel: CHANNEL, assignments: { peer: 'peer' } });
    net.drop('peer');
    await done(() => conductor.state());
    expect(conductor.state()).toMatchObject({ status: 'done' });
    expect(writeReport.mock.calls[0][0].status).toBe('stopped');
    expect(conductor.state()?.steps[0]).toMatchObject({ id: 'peer-do', status: 'failed', error: 'Sam’s machine went offline.' });
  });

  it('drops a call from a second conductor in the same channel', async () => {
    const net = createMemoryNetwork(CHANNEL);
    const { conductor } = fixtureConductor(net.transportFor('lead'));
    const { driver } = fixtureTester(net.transportFor('peer'));
    const intruder = net.transportFor('intruder');
    let replies = 0;
    intruder.subscribe(() => (replies += 1));
    await conductor.start({ packageId: 'echo', channel: CHANNEL, assignments: { peer: 'peer' } });
    const run = conductor.state()!.run;
    intruder.send({ channel: CHANNEL, peer: 'peer' }, { t: 'call', run, id: 'f'.repeat(16), op: 'call', name: 'app.do', args: { thing: 'z' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toBe(0);
    expect(driver.observe(run, 0).events).toEqual([]);
    await done(() => conductor.state());
  });
});
