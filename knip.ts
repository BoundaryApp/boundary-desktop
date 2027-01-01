import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Unused files, exports and dependencies (ADR 0031 §4). `bun run check:unused` runs it; CI fails
 * on any finding that is not in `allow` below, and on any `allow` entry that no longer matches.
 */

/** Private experiments sit beside main/ and are absent from the public repository. */
const experiments = join('src', 'experiments');
const hasExperiments = existsSync(join(import.meta.dirname, experiments));

/**
 * Workspace packages copied in built form from other repositories, which check them. Only some
 * trees have them, and knip reports an ignore entry that matches nothing.
 */
const rootPackage = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8'));
const workspaces: string[] = rootPackage.workspaces ?? [];
const vendoredWorkspaces = workspaces.filter((glob) => glob.split('/').includes('vendor'));

type Allowance = { type: string; file: string; symbol?: string; reason: string };

/**
 * Findings kept on purpose: `type` is a knip issue type, `file` the path from the repository
 * root, `symbol` the export (omitted for `files`). This list may only shrink: remove an entry
 * when its code goes, and fix new findings instead of adding entries. scripts/knip-allowances.mjs
 * applies it and fails on entries that match nothing.
 */
const allow: Allowance[] = [
  ...(hasExperiments ? [] : withoutExperiments()),
];

/**
 * Code that only experiments use: extension points they register through, and components and
 * helpers they import. Unused in a tree without them, such as the public repository.
 */
function withoutExperiments(): Allowance[] {
  const reason = 'Used only by experiments, which this tree does not have.';
  return [
    { type: 'exports', file: 'src/main/services/inference/askChatModelOnce.ts', symbol: 'chatModelReady', reason },
    { type: 'exports', file: 'src/main/services/assistant/hermes/builtinAgentName.ts', symbol: 'notifyBuiltinAgentNameChanged', reason },
    { type: 'exports', file: 'src/main/services/addons/ipcHandlers.ts', symbol: 'readListings', reason },
    { type: 'exports', file: 'src/main/services/assistant/hermes/workloadLimits.ts', symbol: 'getRepliesAtOnceOverride', reason },
    { type: 'exports', file: 'src/main/services/hostBridge/auditLog.ts', symbol: 'getAuditLogPath', reason },
    { type: 'exports', file: 'src/main/services/inference/confidential/devEcho.ts', symbol: 'ECHO_RING_SIZE', reason },
    { type: 'exports', file: 'src/main/services/runs/runJournal.ts', symbol: 'setJournalObserver', reason },
    { type: 'exports', file: 'src/renderer/product/chat/__tests__/workbenchChatScreenHarness.tsx', symbol: 'createChannel', reason },
    { type: 'exports', file: 'src/renderer/product/chat/sharedFolderProject.ts', symbol: 'sharedTag', reason },
    { type: 'exports', file: 'src/renderer/product/chat/sharedFolderProject.ts', symbol: 'NO_LONGER_SHARED', reason },
    { type: 'exports', file: 'src/renderer/product/chat/whosHerePref.ts', symbol: 'setWhosHereOpen', reason },
    { type: 'exports', file: 'src/main/services/assistant/hermes/hermesAgents.ts', symbol: 'REGISTRY_REL', reason },
    { type: 'exports', file: 'src/main/services/assistant/hermes/hermesKanban.ts', symbol: 'KanbanMissingError', reason },
    { type: 'exports', file: 'src/main/services/assistant/writingVoices/writingVoicesIpc.ts', symbol: 'trashWritingVoice', reason },
    { type: 'exports', file: 'src/main/services/inference/confidential/devEcho.ts', symbol: 'isCodeTag', reason },
    { type: 'exports', file: 'src/main/services/inference/confidential/devEcho.ts', symbol: 'ECHO_PLAN', reason },
    { type: 'exports', file: 'src/shared/utils/nonPublicRanges.ts', symbol: 'IPV4_MAPPED_V6', reason },
  ];
}

/** Experiments keep their own allowances, in the same form, beside their code. */
const experimentAllowances = join(import.meta.dirname, experiments, 'drift-allowances.json');
const allowExperiments: Allowance[] = existsSync(experimentAllowances)
  ? (JSON.parse(readFileSync(experimentAllowances, 'utf8')).knip ?? [])
  : [];

export default {
  workspaces: {
    '.': {
      entry: [
        'scripts/*.{js,mjs}',
        // Loaded by import.meta.glob in src/main/experiments.ts, src/preloadExperiments.ts,
        // src/renderer/experiments.ts and scripts/ui-screenshot/harness.tsx, which knip does not follow.
        // Without experiments, the host API they import is the outer edge, so its exports count as used.
        ...(hasExperiments
          ? [`${experiments}/*/{main,preload,renderer,screenshot}.ts`]
          : ['src/{main,renderer}/host/*.ts', 'src/preloadHost.ts']),
      ],
      project: ['src/**/*.{ts,tsx,css}', 'scripts/**/*.{js,mjs,ts}', '*.ts'],
      // Forge's build entries (main, preload, host bridge, renderer index.html) come from the
      // vite.*.config.ts files forge.config.ts names, which knip's Vite plugin reads.
      vitest: {
        config: [
          'vitest.config.ts',
          'src/main/vitest.main-services.config.ts',
          'src/main/vitest.stack.config.ts',
          'src/main/vitest.circles.config.ts',
          'src/main/vitest.live.config.ts',
          'src/renderer/vitest.renderer-unit.config.ts',
        ],
      },
      // Dependencies may only shrink too: knip reports an entry here that no longer matches.
      ignoreDependencies: [
        // Imported by a store test; installed by electron-store.
        'conf',
        // Type import in forge.config.ts; installed by @electron-forge/cli.
        '@electron-forge/shared-types',
        // Loaded by file path (dist/wasm.js and privatemode.wasm), since its exports map offers neither.
        'privatemode-ai',
        // Used only by experiments; unused in a tree without them.
        ...(hasExperiments
          ? []
          : ['@boundaryapp/test-runs', '@fontsource/ibm-plex-serif', 'phaser', 'socket.io-client']),
      ],
    },
    // The Circles package (ADR 0071 point 11); its package.json `exports` are its entries.
    'packages/circles': {
      project: ['src/**/*.ts'],
    },
    // The UI package; its package.json `exports` are its entries.
    'packages/ui': {
      project: ['src/**/*.{ts,tsx}'],
      // The optional peer that only the ./testing entry needs.
      ignoreDependencies: ['@testing-library/react'],
    },
  },
  ignoreWorkspaces: vendoredWorkspaces,
  ignoreIssues: {
    // Vendored from the gateway's TypeScript client and re-synced as-is; treated as generated.
    'src/main/services/assistant/hermes/vendor/**': ['exports', 'types', 'files'],
  },
  // A type exported beside the code whose signature uses it is part of that module's interface.
  ignoreExportsUsedInFile: { interface: true, type: true },
  // The Swift toolchain, used by test:calendar-helper; it ships with Xcode, not npm. ffmpeg
  // encodes the demo in screenshot:ui; the Screenshot workflow installs it with Homebrew.
  // mkfifo is the POSIX tool htmlPreviewFiles.test.ts uses to make a FIFO. openssl makes
  // the self-signed certificate in certificateUntrusted.stack.test.ts.
  ignoreBinaries: ['swift', 'ffmpeg', 'mkfifo', 'openssl', 'ssh-keygen'],
  treatConfigHintsAsErrors: true,
  preprocessor: './scripts/knip-allowances.mjs',
  preprocessorOptions: { allow: [...allow, ...allowExperiments] },
};
