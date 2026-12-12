import { onTurnStopped, runningTurnStates } from '../assistant/hermes/hermesRunningTurns';
import { setHostBridgeApprovalTurns, stopHostBridgeApprovalsForTurn } from './approvals';

let unwire: (() => void) | null = null;

/**
 * Ties host-bridge approvals to the chat turns main holds, so Stop settles the cards a stopped
 * turn raised and a call from a stopped turn raises none. Once is enough; later calls do nothing.
 */
export function wireApprovalTurns(): () => void {
  if (!unwire) {
    setHostBridgeApprovalTurns(runningTurnStates);
    const off = onTurnStopped(stopHostBridgeApprovalsForTurn);
    unwire = () => {
      off();
      setHostBridgeApprovalTurns(() => []);
      unwire = null;
    };
  }
  return unwire;
}
