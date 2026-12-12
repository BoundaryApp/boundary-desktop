import fs from 'node:fs';
import { shell } from 'electron';
import { circlesDiagnosticsPath, diag } from './circlesDiagnostics';
import {
  callCheckEnabled,
  callTunnelRequest,
  listenForCalls,
  logCallEvent,
  sendCallSignal,
  listenForCallSignals,
  logCallCheckSample,
  recordCallCheckResult,
  sendCallCheckSignal,
} from './callSignals';
import { resolveNotifyLevel } from '../shared';
import { getNotifyGlobal, getNotifyPrefs, setNotifyGlobal, setNotifyPrefs } from './circlesStore';
import { exportCallCheckReport } from './callCheckReport';
import {
  addSharedFolder,
  checkFolderToShare,
  compareSharedFolderConflict,
  defaultSharedFolderRoot,
  listenForSharedFolders,
  listSharedFolders,
  removeSharedFolder,
  resolveSharedFolderConflict,
  restoreSharedFolderVersion,
  revealSharedFolder,
  scanFolderToShare,
  setSharedFolderRole,
  sharedFolderFiles,
  sharedFolderHistory,
  sharedFoldersOnMac,
  shareFolder,
} from './sharedFoldersService';
import { listenForChatSignals, sendRead, sendTyping } from './chatSignals';
import {
  listenForServices,
  readServicesView,
  setProviderSettingsForServices,
  setUsedServiceAccess,
  setServiceOwnerLogin,
  shareService,
  stopSharingService,
  stopUsingService,
  useService,
} from './servicesView';
import {
  deleteDirectMessage,
  editDirectMessage,
  getDirectMessages,
  markDirectRead,
  listDirectConversations,
  listenForDirectMessages,
  onDirectEvent,
  sendDirectMessage,
  sendDirectTyping,
} from './directService';
import {
  createCircle,
  cancelJoin,
  createCircleInvite,
  deleteCircleMessage,
  reactCircleMessage,
  editCircleMessage,
  ensureCirclesStarted,
  getCircleMessage,
  getCircleMessages,
  getCircleInviteCode,
  getCircleInviteHints,
  getCirclesState,
  circlesResult,
  getPublicAddress,
  joinCircle,
  addCircleChannel,
  listCircleChannels,
  listenForChannelChanges,
  removeCircleChannel,
  renameCircleChannel,
  markCircleChannelRead,
  circlePeople,
  setCircleViewing,
  postCircleMessage,
  deleteCircle,
  leaveCircle,
  removeCircleMember,
  revokeCircleInvite,
  setCircleRole,
  setCircleSharingSettings,
  setDisplayName,
} from './circlesService';
import { circlesHost } from './circlesHost';
import { errorText } from './errorKind';

export function registerCirclesHandlers(): void {
  circlesHost().handle('circles:get-state', () => getCirclesState());
  circlesHost().handleResult('circles:start', async () => {
    try {
      await ensureCirclesStarted();
      return { success: true, state: getCirclesState() };
    } catch (error) {
      return { success: false, error: errorText(error), state: getCirclesState() };
    }
  });
  circlesHost().handleResult('circles:set-display-name', (_event, input) => setDisplayName(input.name));
  circlesHost().handleResult('circles:create', (_event, input) => createCircle(input.name));
  circlesHost().handleResult('circles:join', (_event, input) => joinCircle(input.code));
  circlesHost().handleResult('circles:cancel-join', () => cancelJoin());
  circlesHost().handleResult('circles:create-invite', (_event, input) => createCircleInvite(input.key, input.expiresInMs, input.label));
  circlesHost().handleResult('circles:revoke-invite', (_event, input) => revokeCircleInvite(input.key, input.inviteId));
  circlesHost().handleResult('circles:invite-hints', (_event, input) => getCircleInviteHints(input.key));
  circlesHost().handleResult('circles:invite-code', (_event, input) => getCircleInviteCode(input.key, input.inviteId));
  circlesHost().handleResult('circles:set-role', (_event, input) => setCircleRole(input.key, input.identity, input.role));
  circlesHost().handleResult('circles:remove-member', (_event, input) => removeCircleMember(input.key, input.identity));
  circlesHost().handleResult('circles:leave', (_event, input) => leaveCircle(input.key));
  circlesHost().handleResult('circles:delete', (_event, input) => deleteCircle(input.key));
  circlesHost().handleResult('circles:reveal-diagnostics', () => {
    const file = circlesDiagnosticsPath();
    // Writing a line first makes sure the file exists to be shown.
    diag('main.diagnostics-revealed', {});
    if (!fs.existsSync(file)) return { success: false, error: 'There’s no diagnostics file yet.' };
    shell.showItemInFolder(file);
    return { success: true };
  });
  circlesHost().handleResult('circles:chat-channels', (_event, input) => listCircleChannels(input.key));
  circlesHost().handleResult('circles:chat-messages', (_event, input) =>
    getCircleMessages(input.key, input.channel, { before: input.before, limit: input.limit })
  );
  circlesHost().handleResult('circles:chat-post', (_event, input) =>
    postCircleMessage(input.key, input.channel, input.text, {
      ...(input.shared ? { shared: input.shared } : {}),
      picked: input.picked,
      mentionChannel: input.mentionChannel,
      ...(input.reply ? { reply: input.reply } : {}),
    })
  );
  circlesHost().handleResult('circles:chat-message', (_event, input) => getCircleMessage(input.key, input.channel, { author: input.author, id: input.id }));
  circlesHost().handleResult('circles:chat-edit', (_event, input) =>
    editCircleMessage(input.key, input.channel, input.id, input.text, {
      picked: input.picked,
      mentionChannel: input.mentionChannel,
    })
  );
  circlesHost().handleResult('circles:chat-delete', (_event, input) => deleteCircleMessage(input.key, input.channel, input.author, input.id));
  circlesHost().handleResult('circles:chat-react', (_event, input) =>
    reactCircleMessage(input.key, input.channel, { author: input.author, id: input.id }, input.emoji, input.on)
  );
  circlesHost().handleResult('circles:chat-read', (_event, input) => {
    const result = markCircleChannelRead(input.key, input.channel, input.position);
    if (result.success) sendRead(input.key, input.channel, input.position);
    return result;
  });
  circlesHost().handle('circles:chat-typing', (_event, input) => sendTyping(input.key, input.channel));
  circlesHost().handle('circles:notify-prefs', (_event, input) => {
    const prefs = getNotifyPrefs(input.key);
    const people = circlePeople(input.key);
    return { prefs, resolved: resolveNotifyLevel(prefs.level, people), people, global: getNotifyGlobal() };
  });
  circlesHost().handle('circles:set-notify-prefs', (_event, input) => setNotifyPrefs(input.key, input.prefs));
  circlesHost().handle('circles:set-notify-global', (_event, input) => setNotifyGlobal(input));
  circlesHost().handle('circles:viewing', (_event, input) => setCircleViewing(input));
  listenForChatSignals();
  listenForDirectMessages();
  onDirectEvent((event) => circlesHost().broadcast('circles:dm-event', event));
  circlesHost().handleResult('circles:dm-list', (_event, input) => listDirectConversations(input.key));
  circlesHost().handleResult('circles:dm-messages', (_event, input) =>
    getDirectMessages(input.key, input.peer, { before: input.before, limit: input.limit })
  );
  circlesHost().handleResult('circles:dm-send', (_event, input) =>
    sendDirectMessage(input.key, input.peer, input.text, input.reply ? { reply: input.reply } : {})
  );
  circlesHost().handleResult('circles:dm-edit', (_event, input) => editDirectMessage(input.key, input.peer, input.id, input.text));
  circlesHost().handleResult('circles:dm-delete', (_event, input) => deleteDirectMessage(input.key, input.peer, input.id));
  circlesHost().handle('circles:dm-typing', (_event, input) => sendDirectTyping(input.key, input.peer));
  circlesHost().handleResult('circles:dm-read', (_event, input) => markDirectRead(input.key, input.peer, input.id));
  circlesHost().handle('circles:call-check-enabled', () => callCheckEnabled());
  circlesHost().handle('circles:call-signal-send', (_event, input) => sendCallCheckSignal(input.key, input.to, input.part));
  // The address goes only to this device's renderer, and only while the check runs.
  circlesHost().handleResult('circles:public-address', async () =>
    callCheckEnabled()
      ? getPublicAddress()
      : { success: false as const, error: 'The call check is off.', state: getCirclesState() }
  );
  circlesHost().handleResult('circles:call-tunnel', (_event, input) => callTunnelRequest(input));
  circlesHost().handle('circles:call-check-result', (_event, input) => recordCallCheckResult(input));
  circlesHost().handle('circles:call-check-sample', (_event, input) => logCallCheckSample(input));
  circlesHost().handleResult('circles:call-check-export', (event, input) =>
    callCheckEnabled() ? exportCallCheckReport(event.sender, input) : { success: false as const, error: 'The call check is off.' }
  );
  listenForCallSignals();
  circlesHost().handle('circles:call-send', (_event, input) => sendCallSignal(input));
  circlesHost().handle('circles:call-log', (_event, input) => logCallEvent(input));
  listenForCalls();
  circlesHost().handleResult('circles:chat-add-channel', (_event, input) => addCircleChannel(input.key, input.name));
  circlesHost().handleResult('circles:chat-rename-channel', (_event, input) => renameCircleChannel(input.key, input.channel, input.name));
  circlesHost().handleResult('circles:chat-remove-channel', (_event, input) => removeCircleChannel(input.key, input.channel));
  listenForChannelChanges();
  circlesHost().handleResult('circles:folders-list', (_event, input) => listSharedFolders(input.key));
  circlesHost().handleResult('circles:services', () => circlesResult(async () => ({ view: await readServicesView() })));
  circlesHost().handleResult('circles:service-share', (_event, input) => circlesResult(async () => (await shareService(input), {})));
  circlesHost().handleResult('circles:service-owner-login', (_event, input) => circlesResult(async () => (await setServiceOwnerLogin(input), {})));
  circlesHost().handleResult('circles:service-stop-sharing', (_event, input) => circlesResult(async () => (await stopSharingService(input.circle, input.service), {})));
  circlesHost().handleResult('circles:service-use', (_event, input) => circlesResult(() => useService(input)));
  circlesHost().handleResult('circles:service-stop-using', (_event, input) => circlesResult(async () => (await stopUsingService(input), {})));
  circlesHost().handleResult('circles:service-access', (_event, input) => circlesResult(async () => (await setUsedServiceAccess(input), {})));
  circlesHost().handle('circles:folder-check', (_event, input) => checkFolderToShare(input.path));
  circlesHost().handle('circles:folder-default-root', (_event, input) => defaultSharedFolderRoot(input.circle, input.name));
  circlesHost().handleResult('circles:folder-share', (_event, input) => shareFolder(input));
  circlesHost().handleResult('circles:folder-add', (_event, input) => addSharedFolder(input.circle, input.key, input.root));
  circlesHost().handleResult('circles:folder-remove', (_event, input) => removeSharedFolder(input.key, { trash: input.trash }));
  circlesHost().handleResult('circles:folders-on-mac', () => sharedFoldersOnMac());
  circlesHost().handleResult('circles:folder-history', (_event, input) => sharedFolderHistory(input.key, input.path));
  circlesHost().handleResult('circles:folder-restore', (_event, input) => restoreSharedFolderVersion(input.key, input.path, input.seq));
  circlesHost().handleResult('circles:folder-compare', (_event, input) => compareSharedFolderConflict(input.key, input.copy));
  circlesHost().handleResult('circles:folder-resolve', (_event, input) => resolveSharedFolderConflict(input.key, input.copy, input.keep));
  circlesHost().handle('circles:folder-scan', (_event, input) => scanFolderToShare(input.path));
  circlesHost().handleResult('circles:folder-files', (_event, input) => sharedFolderFiles(input.key));
  circlesHost().handleResult('circles:folder-reveal', (_event, input) => revealSharedFolder(input.key));
  circlesHost().handleResult('circles:folder-set-role', (_event, input) =>
    setSharedFolderRole(input.key, input.identity, input.role, input.name)
  );
  listenForSharedFolders();
  listenForServices();
  circlesHost().handleResult('circles:set-sharing', (_event, input) => setCircleSharingSettings(input));
  circlesHost().handleResult('circles:set-provider-settings', (_event, input) =>
    setProviderSettingsForServices(input.identity, { private: input.private, trusted: input.trusted })
  );
}
