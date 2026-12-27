import { handle, handleResult } from '../../../ipc';
import type { HermesCompletePathPayload } from '../../../../shared/types/hermesChat';
import type {
  HermesProjectChangeFolderPayload,
  HermesProjectFileOpenPayload,
  HermesProjectFileReadPayload,
  HermesProjectFileSearchPayload,
  HermesProjectFolderPayload,
  HermesProjectCreateEmptyPayload,
  HermesProjectCreateHostPayload,
  HermesProjectPatchPayload,
  HermesProjectRemovePayload,
  HermesProjectSelectPayload,
  HermesProjectSourcesAddPayload,
  HermesProjectSourcesInspectPayload,
  HermesProjectSourcesRemovePayload,
  HermesProjectSourcesRevealPayload,
} from '../../../../shared/types/hermesProjectTypes';
import {
  changeHermesProjectFolder,
  completeHermesPath,
  createEmptyHermesProject,
  createHostFolderHermesProject,
  getProjectCreateRuns,
  listHermesProjects,
  patchHermesProject,
  pickHermesProjectFolder,
  revealHermesProjectInFinder,
  selectHermesProject,
} from './hermesProjects';
import {
  listHermesProjectFolder,
  openHermesProjectFile,
  readHermesProjectFile,
  searchHermesProjectFiles,
} from './hermesProjectFiles';
import { inspectHermesProjectForRemove, removeHermesProject } from './hermesProjectRemove';
import {
  addHermesProjectSourceFolder,
  countHermesProjectExtraSources,
  inspectHermesProjectSources,
  refreshHermesProjectIndex,
  removeHermesProjectSource,
  revealHermesProjectSource,
} from './hermesProjectSources';

/** Projects and their source folders. */
export function registerProjectHandlers(): void {
  handleResult('hermes-projects:list', async () => listHermesProjects());

  handleResult('hermes-projects:pick-folder', async () => pickHermesProjectFolder());

  handleResult('hermes-projects:create-host', async (_event, payload: HermesProjectCreateHostPayload) =>
    createHostFolderHermesProject(payload)
  );

  handleResult('hermes-projects:create-running', async () => ({
    success: true,
    running: getProjectCreateRuns().running(),
  }));

  handleResult('hermes-projects:create-give-up', async (_event, payload: { runId: string }) =>
    (await getProjectCreateRuns().giveUp(payload.runId))
      ? { success: true }
      : { success: false, error: 'The project can’t be given up now.' }
  );

  handleResult('hermes-projects:create-dismiss', async (_event, payload: { runId: string }) => {
    getProjectCreateRuns().dismiss(payload.runId);
    return { success: true };
  });

  handleResult('hermes-projects:create-empty', async (_event, payload: HermesProjectCreateEmptyPayload) =>
    createEmptyHermesProject(payload)
  );

  handleResult('hermes-projects:select', async (_event, payload: HermesProjectSelectPayload) =>
    selectHermesProject(payload)
  );

  handleResult(
    'hermes-projects:change-folder',
    async (_event, payload: HermesProjectChangeFolderPayload) => changeHermesProjectFolder(payload)
  );

  handleResult('hermes-projects:remove-inspect', async (_event, payload: { projectId: string }) =>
    inspectHermesProjectForRemove(payload.projectId)
  );

  handleResult('hermes-projects:remove', async (_event, payload: HermesProjectRemovePayload) =>
    removeHermesProject(payload)
  );

  handleResult('hermes-projects:patch', async (_event, payload: HermesProjectPatchPayload) =>
    patchHermesProject(payload)
  );

  handleResult('hermes-projects:reveal', async (_event, payload: { projectId: string }) =>
    revealHermesProjectInFinder(payload.projectId)
  );

  handleResult('hermes-projects:complete-path', async (_event, payload: HermesCompletePathPayload) =>
    completeHermesPath(payload)
  );

  handle('hermes-projects:source-count', async (_event, payload: { projectId: string }) =>
    countHermesProjectExtraSources(payload.projectId)
  );

  handleResult(
    'hermes-projects:sources-inspect',
    async (_event, payload: HermesProjectSourcesInspectPayload) =>
      inspectHermesProjectSources(payload.projectId)
  );

  handleResult('hermes-projects:sources-add', async (_event, payload: HermesProjectSourcesAddPayload) =>
    addHermesProjectSourceFolder(payload.projectId, payload.hostPath)
  );

  handleResult(
    'hermes-projects:sources-remove',
    async (_event, payload: HermesProjectSourcesRemovePayload) =>
      removeHermesProjectSource(payload.projectId, payload.sourceId)
  );

  handleResult(
    'hermes-projects:sources-reveal',
    async (_event, payload: HermesProjectSourcesRevealPayload) =>
      revealHermesProjectSource(payload.projectId, payload.sourceId)
  );

  handleResult(
    'hermes-projects:sources-refresh',
    async (_event, payload: HermesProjectSourcesInspectPayload) =>
      refreshHermesProjectIndex(payload.projectId)
  );

  handleResult('hermes-projects:folder-list', async (_event, payload: HermesProjectFolderPayload) =>
    listHermesProjectFolder(payload)
  );

  handleResult('hermes-projects:file-open', async (_event, payload: HermesProjectFileOpenPayload) =>
    openHermesProjectFile(payload)
  );

  handleResult('hermes-projects:file-read', async (_event, payload: HermesProjectFileReadPayload) =>
    readHermesProjectFile(payload)
  );

  handleResult('hermes-projects:file-search', async (_event, payload: HermesProjectFileSearchPayload) =>
    searchHermesProjectFiles(payload)
  );
}
