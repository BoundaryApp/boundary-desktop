import { describe, expect, it } from 'vitest';
// quit.ts loads most of Circles through the entry; loading it first is the order the app uses.
// Both are static imports because a cold load can take over 30s on a busy machine, and time
// spent in an `await import()` inside a test counts against that test's timeout.
import '../../../../../src/main/quit';
import * as circles from '..';

/** Every value name other areas may import from Circles' main-process entry. */
const NAMES = [
  'DIRECT_TOPICS',
  'addSharedFolder',
  'checkFolderToShare',
  'conflictPath',
  'defaultSharedFolderRoot',
  'listSharedFolders',
  'removeSharedFolder',
  'pauseSharedFolder',
  'resumeSharedFolder',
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
  'readOnlySharedFolderRoots',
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
  'startUsedServices',
  'stopCircles',
  'stopSharingService',
  'stopUsingService',
  'useService',
  'usedServiceInstances',
  'usedServiceKinds',
];

describe("Circles' main-process entry", () => {
  it('loads after the app code that imports it, with every name defined', () => {
    const entry: Record<string, unknown> = circles;
    for (const name of NAMES) expect(entry[name], name).toBeDefined();
  });

  it('exports only the names other areas use', () => {
    expect(Object.keys(circles).sort()).toEqual([...NAMES].sort());
  });
});
