/** Host API: what the agent is doing, its button, window and desktop panel, and what is typed but unsent. Re-exports only. */
export { useRunningTurns } from '../product/chat/runningTurns';
export { alongEdge, centreFor, rereadAgentButtonSpot, type AgentButtonEdge } from '../product/agentButton/agentButtonSpot';
export { rereadPanelChat, setPanelChat } from '../product/agentPanel/agentPanelChat';
export {
  desktopAgentDocuments,
  rereadDesktopPanel,
  setDesktopPanelOpen,
  setDesktopPanelTab,
  setPanelCircle,
  type DesktopPanelTab,
} from '../product/desktopAgent/desktopPanel';
export { noteDesktopAgentShortcut } from '../product/desktopAgent/useDesktopAgentSwitch';
export { shortcutLabel } from '../product/desktopAgent/PanelShortcutField';
export { chatDraftCount } from '../product/chat/chatDrafts';
export { circleDraftCount, directPeer, rememberChannel, rereadCirclesOpen } from '../product/circles';
