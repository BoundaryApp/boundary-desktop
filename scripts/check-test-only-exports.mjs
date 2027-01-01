/**
 * Exports only tests use. knip counts a test import as a use, so code whose last caller in the app
 * goes away would stay, with tests that pass against something the app no longer runs. Fails on
 * an exported function, constant or class whose name appears nowhere in non-test source but its
 * declaration, and also in a test, unless `keep` below lists it. Also fails on a `keep` entry
 * that matches nothing. See scripts/test-only-exports.mjs for what counts as a use.
 *
 *   node scripts/check-test-only-exports.mjs
 *   node scripts/check-test-only-exports.mjs --without-experiments   check as if there were no experiments
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyKeep, testOnlyExports } from './test-only-exports.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const experiments = join(root, 'src', 'experiments');
const hasExperiments = existsSync(experiments) && !process.argv.includes('--without-experiments');

/** @typedef {import('./test-only-exports.mjs').Keep} Keep */

/**
 * Exports kept on purpose. This list may only shrink: remove an entry when its code goes, and
 * delete a new finding with its tests instead of adding an entry. A reset or switch that only
 * tests need takes a name ending in `ForTests`, which passes without one.
 * @type {Keep[]}
 */
const keep = [
  { file: 'src/main/persistDebugLog.ts', symbol: 'resetDebugLogPathCache', reason: 'Reset between tests: the log path is worked out once per run.' },
  { file: 'src/main/services/assistant/AssistantStackStore.ts', symbol: 'clearLastAppliedLlm', reason: 'Reset between tests of what was last applied; the app only overwrites the record.' },
  { file: 'src/main/services/assistant/hermes/hermesSkillWrites.ts', symbol: 'clearStagedSkillWrites', reason: 'Reset between tests: staged writes are held in the module.' },
  { file: 'src/main/services/assistant/hermesCronFence.ts', symbol: 'cronFenceTestHooks', reason: 'Reads and resets the owed fences between tests.' },
  { file: 'src/main/services/assistant/resolveAssistantRoot.ts', symbol: 'forgetAssistantRootChecks', reason: 'Reset between tests: compose files found on disk are remembered.' },
  { file: 'src/main/services/containerRuntime/PodmanMachineService.ts', symbol: 'resetApplehvFallbackGate', reason: 'Reset between tests: the machine switch is allowed once per run.' },
  { file: 'src/main/services/containerRuntime/systemDocker.ts', symbol: 'resetLoginShellPathCache', reason: 'Reset between tests: the login shell PATH is read once per run.' },
  { file: 'src/main/services/dialogFolders.ts', symbol: '__testing', reason: 'Forgets the last dialog folder between tests.' },
  { file: 'src/main/services/hostBridge/hostRunLinuxProbe.ts', symbol: 'resetLinuxSandboxProbe', reason: 'Reset between tests: the probe result is held in the module.' },
  { file: 'src/main/services/hostBridge/volumes.ts', symbol: 'resetVolumeCache', reason: 'Reset between tests: the mount table is cached.' },
  { file: 'src/main/services/inference/confidential/fakeAdapter.ts', symbol: 'FAKE_ADAPTER_ASSUMPTIONS', reason: 'Data the live provider test checks real providers against (ADR 0047).' },
  { file: 'src/main/services/inference/confidential/near/nearCrypto.ts', symbol: 'responseFrame', reason: 'Builds the provider side of an exchange for the tests’ responder, beside the reader it must match.' },
  { file: 'src/main/services/onboarding/OpenAiOnboardingStore.ts', symbol: 'clearOpenAiConfig', reason: 'Reset between tests: empties the provider store.' },
  { file: 'src/main/services/onboarding/OpenAiOnboardingStore.ts', symbol: 'writeV1DocumentForTesting', reason: 'Writes the old store format for the migration tests.' },
  { file: 'src/main/services/onboarding/openrouterAaBenchmarks.ts', symbol: 'clearOpenRouterAaCache', reason: 'Reset between tests: benchmark listings are cached per origin.' },
  { file: 'src/main/services/stackHost/fakeStackHost.ts', symbol: 'createFakeStackHost', reason: 'Fake stack host shared by tests in several folders.' },
  { file: 'src/main/services/stackHost/fakeStackHost.ts', symbol: 'fakeCapabilitiesModule', reason: 'Fake module shared by tests in several folders.' },
  { file: 'src/main/services/stackHost/sshStackInstall.ts', symbol: 'installStackOverSsh', reason: 'Joins the launch and follow steps the app runs separately, for the install tests and the live SSH test.' },
  { file: 'src/renderer/product/addons/addonNavigation.ts', symbol: 'resetAddonPageRequests', reason: 'Reset between tests: page requests are held in the module.' },
  { file: 'src/renderer/product/addons/storeNavigation.ts', symbol: 'resetStoreRequests', reason: 'Reset between tests: page requests are held in the module.' },
  { file: 'src/renderer/product/chat/chatScreenCache.ts', symbol: 'clearChatScreenSnapshot', reason: 'Reset between tests: the snapshot outlives the screen.' },
  { file: 'src/renderer/product/chat/usePacedText.ts', symbol: 'setStreamPacingEnabled', reason: 'Switch for tests that check what a reply says and not how it appears.' },
  { file: 'src/renderer/product/inference/useListedModels.ts', symbol: 'forgetListedModels', reason: 'Reset between tests: model listings are cached.' },
  { file: 'src/shared/boundaryZones.ts', symbol: 'knownToolNames', reason: 'Lists the tool table for the tests that check every row.' },
  { file: 'src/shared/providerCatalog.ts', symbol: 'catalogProblems', reason: 'Validates the provider catalog; the test that runs it is the check.' },
  ...(hasExperiments ? [] : withoutExperiments()),
];

/**
 * Exports whose only users outside tests are experiments.
 * @returns {Keep[]}
 */
function withoutExperiments() {
  const reason = 'Used only by experiments, which this tree does not have.';
  return [
    { file: 'src/main/services/assistant/hermes/builtinAgentName.ts', symbol: 'setBuiltinAgentNameSource', reason },
    { file: 'src/main/services/assistant/hermes/hermesAgentStore.ts', symbol: 'listProjectCrossings', reason },
    { file: 'src/main/services/assistant/hermes/hermesProjectRemove.ts', symbol: 'removeHermesFolderProjects', reason },
    { file: 'src/main/services/assistant/hermes/hermesSessionDelete.ts', symbol: 'deleteHermesSession', reason },
    { file: 'src/main/services/assistant/hermes/hermesTurnWaiter.ts', symbol: 'waitForTurnOutcome', reason },
    { file: 'src/main/services/inference/confidential/appConfidentialService.ts', symbol: 'getAppConfidentialService', reason },
    { file: 'src/main/services/inference/confidential/devEcho.ts', symbol: 'answeredWithCalls', reason },
    { file: 'src/main/services/inference/confidential/devEcho.ts', symbol: 'echoRecords', reason },
    { file: 'src/main/services/inference/confidential/devEcho.ts', symbol: 'ECHO_HERE', reason },
    { file: 'src/main/services/stackHost/activeStack.ts', symbol: 'getStackLinkState', reason },
    { file: 'src/renderer/product/chat/chatOpenRequests.ts', symbol: 'requestNewChat', reason },
    { file: 'src/renderer/product/chat/newChatDraft.ts', symbol: 'startNewChatWithDraft', reason },
    { file: 'src/shared/skillWrites.ts', symbol: 'isSkillApprovalOff', reason },
    { file: 'src/shared/skillWrites.ts', symbol: 'parseSkillApproval', reason },
    { file: 'src/main/services/assistant/hermes/kanbanTestTasks.ts', symbol: 'fileTestTask', reason },
    { file: 'src/main/services/assistant/hermes/kanbanTestTasks.ts', symbol: 'removeTestTask', reason },
    { file: 'src/main/services/assistant/hermes/kanbanTestTasks.ts', symbol: 'commentOnTestTask', reason },
    { file: 'src/main/services/assistant/hermes/kanbanTestTasks.ts', symbol: 'othersThatCouldStart', reason },
    { file: 'src/main/services/assistant/stackStartActivity.ts', symbol: 'isStackStartRunning', reason },
    { file: 'src/main/services/hostBridge/hostBridgeService.ts', symbol: 'pauseHostBridge', reason },
    { file: 'src/main/services/hostBridge/hostBridgeService.ts', symbol: 'resumeHostBridge', reason },
    { file: 'src/main/services/inference/confidential/devEcho.ts', symbol: 'setEchoOtherStep', reason },
    { file: 'src/main/services/inference/confidential/devEcho.ts', symbol: 'setEchoCalendar', reason },
    { file: 'src/main/services/inference/confidential/devEchoTasks.ts', symbol: 'cueEchoTask', reason },
  ];
}

/** Experiments keep their own entries, in the same form, beside their code. */
const experimentAllowances = join(experiments, 'drift-allowances.json');
if (hasExperiments && existsSync(experimentAllowances)) {
  keep.push(...(JSON.parse(readFileSync(experimentAllowances, 'utf8')).testOnlyExports ?? []));
}

/** Files that can name an export: code, and the scripts and pages that may read one by name. */
const READ = /\.([cm]?[jt]sx?|sh|py|html)$/;
/** Lists of allowances. An export named in one isn't used by it. */
const lists = new Set([fileURLToPath(import.meta.url), join(root, 'knip.ts')]);
/** Build output, and code copied from other repositories. */
const skipFolders = new Set(['node_modules', 'vendor', 'dist']);

/** @param {string} dir @returns {string[]} */
function filesIn(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipFolders.has(entry.name) || (path === experiments && !hasExperiments)) return [];
      return filesIn(path);
    }
    return READ.test(entry.name) && !lists.has(path) ? [path] : [];
  });
}

const rootFiles = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isFile() && READ.test(entry.name))
  .map((entry) => join(root, entry.name))
  .filter((path) => !lists.has(path));
const files = [...rootFiles, ...['build', 'packages', 'scripts', 'src'].flatMap((dir) => filesIn(join(root, dir)))].map(
  (path) => ({ path: relative(root, path).split(sep).join('/'), source: readFileSync(path, 'utf8') }),
);

// packages/ui is a published interface: its exports are for other projects too.
const found = testOnlyExports(files, (path) => /^(src|packages)\//.test(path) && !path.startsWith('packages/ui/'));
const { unlisted, stale } = applyKeep(found, keep);

console.log(`${found.length} exports only tests use, ${keep.length} listed.`);
if (unlisted.length > 0) {
  console.error('Only tests use this export. Delete it with its tests, or list it with a reason.');
  for (const { file, symbol, line } of unlisted) console.error(`  ${file}:${line}  ${symbol}`);
  process.exitCode = 1;
}
if (stale.length > 0) {
  console.error(`Entries that match nothing; remove them (${stale.length}):`);
  for (const { file, symbol } of stale) console.error(`  ${file}  ${symbol}`);
  process.exitCode = 1;
}
