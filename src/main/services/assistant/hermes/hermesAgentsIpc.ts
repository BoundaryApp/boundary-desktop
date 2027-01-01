import { handleResult } from '../../../ipc';
import type {
  HermesAgentCreatePayload,
  HermesAgentDeletePayload,
  HermesProjectAgentAddPayload,
  HermesProjectAgentPayload,
  HermesAgentSaveSoulPayload,
  HermesAgentSoulPayload,
  HermesAgentUpdatePayload,
} from '../../../../shared/types/hermesAgentTypes';
import {
  createHermesAgent,
  getHermesAgentSoul,
  listHermesAgents,
  readAgentSoulText,
  revealHermesAgentSoul,
  saveAgentSoul,
  updateHermesAgent,
} from './hermesAgents';
import { deleteHermesAgent } from './hermesAgentDelete';
import { addAgentToProject, removeAgentFromProject } from './hermesProjectAgents';
import { ensureOrchestratorAgent, retryOrchestratorOnGatewayOpen } from './hermesOrchestrator';
import type { AgentWritingVoices } from '../../../../shared/types/writingVoices';
import { setAgentWritingVoices } from '../writingVoices/agentWritingVoices';

export function registerAgentHandlers(): void {
  retryOrchestratorOnGatewayOpen();

  handleResult('hermes-agents:list', async () => {
    void ensureOrchestratorAgent();
    return listHermesAgents();
  });

  handleResult('hermes-agents:create', async (_event, payload: HermesAgentCreatePayload) =>
    createHermesAgent(payload)
  );

  handleResult('hermes-agents:update', async (_event, payload: HermesAgentUpdatePayload) =>
    updateHermesAgent(payload)
  );

  handleResult('hermes-agents:delete', async (_event, payload: HermesAgentDeletePayload) =>
    deleteHermesAgent(payload)
  );

  handleResult('hermes-agents:soul', async (_event, payload: HermesAgentSoulPayload) =>
    getHermesAgentSoul(payload)
  );

  handleResult('hermes-agents:set-writing-voices', async (_event, slug: string, voices: AgentWritingVoices) =>
    setAgentWritingVoices(slug, voices)
  );
  handleResult('hermes-agents:add-to-project', async (_event, payload: HermesProjectAgentAddPayload) =>
    addAgentToProject(payload)
  );
  handleResult('hermes-agents:remove-from-project', async (_event, payload: HermesProjectAgentPayload) =>
    removeAgentFromProject(payload)
  );
  handleResult('hermes-agents:soul-text', async (_event, payload: HermesAgentSoulPayload) =>
    readAgentSoulText(payload)
  );
  handleResult('hermes-agents:save-soul', async (_event, payload: HermesAgentSaveSoulPayload) =>
    saveAgentSoul(payload)
  );
  handleResult('hermes-agents:reveal-soul', async (_event, payload: HermesAgentSoulPayload) =>
    revealHermesAgentSoul(payload)
  );
}
