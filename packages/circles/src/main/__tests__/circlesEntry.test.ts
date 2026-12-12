import { describe, expect, it } from 'vitest';

/** Every value name other areas may import from Circles' main-process entry. */
const NAMES = [
  'DIRECT_TOPICS',
  'addSharedFolder',
  'checkFolderToShare',
  'conflictPath',
  'defaultSharedFolderRoot',
  'listSharedFolders',
  'removeSharedFolder',
  'resolveSharedFolderConflict',
  'setSharedFolderRole',
  'shareFolder',
  'sharedFolderFiles',
  'sharedFolderHistory',
  'sharedFoldersOnMac',
  'MAX_RECORD_VALUE_BYTES',
  'addCircleChannel',
  'cancelJoin',
  'checkUsedService',
  'circlesDiagnosticsPath',
  'circlesKeptByWipe',
  'configureCircles',
  'createCircle',
  'createCircleInvite',
  'deleteCircle',
  'deleteCircleMessage',
  'deleteCircleRecord',
  'deleteDirectMessage',
  'diag',
  'disconnectServiceInstance',
  'editCircleMessage',
  'editDirectMessage',
  'ensureCirclesStarted',
  'fetchSharedModel',
  'getCircleMessages',
  'getCircleRecords',
  'getCirclesState',
  'getDirectMessages',
  'getNotifyGlobal',
  'getNotifyPrefs',
  'getProviderSettings',
  'getUsedServices',
  'hasDirectFile',
  'joinCircle',
  'leaveCircle',
  'listCircleChannels',
  'listDirectConversations',
  'markCircleChannelRead',
  'onCircleMessage',
  'onCircleMessageChange',
  'onCircleRecord',
  'onCircleSignal',
  'onCirclesReady',
  'onCirclesSnapshot',
  'onDirectEvent',
  'postCircleMessage',
  'presentCircleKeys',
  'reactCircleMessage',
  'registerCirclesHandlers',
  'removeCircleChannel',
  'removeCircleMember',
  'renameCircleChannel',
  'revokeCircleInvite',
  'sendCircleSignal',
  'sendDirectMessage',
  'sendDirectTyping',
  'sendTyping',
  'servicesView',
  'setCircleRecord',
  'setCircleRole',
  'setCircleSharingSettings',
  'setNotifyGlobal',
  'setNotifyPrefs',
  'setProviderSettingsForServices',
  'shareService',
  'sharedModelFacts',
  'sharedProviderNames',
  'sharedServiceGrants',
  'startCirclesIfMember',
  'startCirclesNetworkSpike',
  'startUsedServices',
  'stopCircles',
  'stopCirclesNetworkSpike',
  'stopSharingService',
  'stopUsingService',
  'useService',
  'usedServiceInstances',
  'usedServiceKinds',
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
