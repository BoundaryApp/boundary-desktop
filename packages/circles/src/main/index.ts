/**
 * Circles' main-process entry. Other areas import Circles' main code only from here
 * (`check:imports` enforces it). Add a name only when another area needs it.
 */
export {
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
  onCircleMessage,
  onCircleMessageChange,
  onCircleRecord,
  onCircleSignal,
  onCirclesReady,
  onCirclesSnapshot,
  postCircleMessage,
  removeCircleMember,
  revokeCircleInvite,
  sendCircleSignal,
  setCircleRecord,
  setCircleRole,
  sharedModelFacts,
  sharedProviderNames,
  startCirclesIfMember,
  stopCircles,
} from './circlesService';
export { circlesKeptByWipe, getProviderSettings } from './circlesStore';
export { circlesDiagnosticsPath, diag } from './circlesDiagnostics';
export { MAX_RECORD_VALUE_BYTES } from './circleOps';
export { registerCirclesHandlers } from './ipcHandlers';
export { startCirclesNetworkSpike, stopCirclesNetworkSpike } from './networkSpike';
export { getUsedServices, startUsedServices } from './usedServicesRuntime';
export { localServiceUpstream } from './sharedServices';
export type { ServiceUpstream } from './serviceGateway';
export { configureCircles, type CirclesSharing } from './circlesHost';
export type { CircleMessageChange } from './circleNotifier';
export type { CircleRecordEntry } from './networkMessages';
export type { WorkspaceStore } from './usedServices';
