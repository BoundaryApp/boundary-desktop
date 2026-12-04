import { describe, expect, it } from 'vitest';

/** Every value name other areas may import from Circles' main-process entry. */
const NAMES = [
  'circlesDiagnosticsPath',
  'circlesKeptByWipe',
  'configureCircles',
  'createCircle',
  'cancelJoin',
  'createCircleInvite',
  'deleteCircle',
  'deleteCircleMessage',
  'deleteCircleRecord',
  'diag',
  'editCircleMessage',
  'ensureCirclesStarted',
  'fetchSharedModel',
  'getCircleMessages',
  'getCircleRecords',
  'getCirclesState',
  'getProviderSettings',
  'getUsedServices',
  'joinCircle',
  'leaveCircle',
  'localServiceUpstream',
  'MAX_RECORD_VALUE_BYTES',
  'onCircleMessage',
  'onCircleMessageChange',
  'onCircleRecord',
  'onCircleSignal',
  'onCirclesReady',
  'onCirclesSnapshot',
  'postCircleMessage',
  'registerCirclesHandlers',
  'removeCircleMember',
  'revokeCircleInvite',
  'sendCircleSignal',
  'setCircleRecord',
  'setCircleRole',
  'sharedModelFacts',
  'sharedProviderNames',
  'startCirclesIfMember',
  'startCirclesNetworkSpike',
  'startUsedServices',
  'stopCircles',
  'stopCirclesNetworkSpike',
];

// The first test loads quit.ts and most of Circles cold: about 1.5s alone, but past the
// default 5s when the full suite has the machine busy.
describe("Circles' main-process entry", { timeout: 30_000 }, () => {
  it('loads after the app code that imports it, with every name defined', async () => {
    // quit.ts loads most of Circles through the entry; loading it first is the order the app uses.
    await import('../../../../../src/main/quit');
    const circles: Record<string, unknown> = await import('..');
    for (const name of NAMES) expect(circles[name], name).toBeDefined();
  });

  it('exports only the names other areas use', async () => {
    const circles = await import('..');
    expect(Object.keys(circles).sort()).toEqual([...NAMES].sort());
  });
});
