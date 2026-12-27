/**
 * Circles' main-process entry. Other areas import Circles' main code only from here
 * (`check:imports` enforces it). Add a name only when another area needs it.
 */
export {
  addCircleChannel,
  cancelJoin,
  createCircle,
  createCircleInvite,
  deleteCircle,
  deleteCircleMessage,
  deleteCircleRecord,
  editCircleMessage,
  ensureCirclesStarted,
  fetchSharedModel,
  getCircleMessages,
  getCircleRecords,
  getCirclesState,
  joinCircle,
  leaveCircle,
  listCircleChannels,
  markCircleChannelRead,
  onCircleMessage,
  onCircleMessageChange,
  onCircleRecord,
  onCircleSignal,
  onCirclesReady,
  onCirclesSnapshot,
  postCircleMessage,
  reactCircleMessage,
  removeCircleChannel,
  removeCircleMember,
  renameCircleChannel,
  revokeCircleInvite,
  sendCircleSignal,
  setCircleRecord,
  // Test runs share a model through this.
  setCircleSharingSettings,
  setCircleRole,
  sharedModelFacts,
  sharedProviderNames,
  sharedServiceGrants,
  presentCircleKeys,
  startCirclesIfMember,
  stopCircles,
} from './circlesService';
export { circlesKeptByWipe, getNotifyGlobal, getNotifyPrefs, getProviderSettings, setNotifyGlobal, setNotifyPrefs } from './circlesStore';
// Test runs drive typing marks through this.
export { sendTyping } from './chatSignals';
export { circlesDiagnosticsPath, diag } from './circlesDiagnostics';
export { MAX_RECORD_VALUE_BYTES } from './circleOps';
// Test runs drive direct messages through these.
export {
  deleteDirectMessage,
  editDirectMessage,
  getDirectMessages,
  hasDirectFile,
  listDirectConversations,
  onDirectEvent,
  sendDirectMessage,
  sendDirectTyping,
} from './directService';
export { DIRECT_TOPICS } from './directMessages';
export { registerCirclesHandlers } from './ipcHandlers';
export { startCirclesNetworkSpike, stopCirclesNetworkSpike } from './networkSpike';
export { getUsedServices, startUsedServices } from './usedServicesRuntime';
export type { MemberKeys } from './sharedServices';
export type { ServiceUpstream } from './serviceGateway';
export { configureCircles, type CirclesSharing } from './circlesHost';
export type { CircleMessageChange } from './circleNotifier';
export type { CircleRecordEntry } from './networkMessages';
export type { RegisteredInstance, ServiceRegistry, ServiceTrust, UsedServiceCheck } from './usedServices';
// Test runs drive shared services through these.
export {
  checkUsedService,
  disconnectServiceInstance,
  servicesView,
  setProviderSettingsForServices,
  shareService,
  stopSharingService,
  stopUsingService,
  usedServiceInstances,
  usedServiceKinds,
  useService,
} from './servicesView';
// `readOnlySharedFolderRoots` keeps readers' copies off Hermes's write roots; test runs drive
// shared folders through the rest.
export {
  addSharedFolder,
  checkFolderToShare,
  defaultSharedFolderRoot,
  listSharedFolders,
  readOnlySharedFolderRoots,
  removeSharedFolder,
  pauseSharedFolder,
  resumeSharedFolder,
  resolveSharedFolderConflict,
  setSharedFolderRole,
  shareFolder,
  sharedFolderFiles,
  sharedFolderHistory,
  sharedFoldersOnMac,
} from './sharedFoldersService';
export { conflictPath } from '../shared';
