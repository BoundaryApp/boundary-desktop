import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import importX from 'eslint-plugin-import-x';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import addonScriptTimeouts from './scripts/eslint/addon-script-timeouts.mjs';
import noAppNameLiteral from './scripts/eslint/no-app-name-literal.mjs';
import noConsoleOnlyLog from './scripts/eslint/no-console-only-log.mjs';
import noHandBusyState from './scripts/eslint/no-hand-busy-state.mjs';
import noStackedDocComments from './scripts/eslint/no-stacked-doc-comments.mjs';

/** Files tsconfig.json leaves out, so type-aware rules can't run on them. Tests are exempt anyway. */
const testFiles = [
  '**/__tests__/**',
  '**/__mocks__/**',
  '**/*.test.{ts,tsx}',
  '**/vitest.*.ts',
  '**/*.config.ts',
];

/**
 * The typed IPC helpers (ADR 0031 §4): main registers with `handle`/`handleResult` and sends
 * with `sendEvent` (src/main/ipc.ts) or `broadcast` (src/main/services/windows.ts); preload
 * builds bridge leaves with `invoker`/`listen` (src/preloadIpc.ts). Channels and payloads are
 * typed in src/shared/ipc/channels.ts.
 */
const ipcHelperFiles = ['src/main/ipc.ts', 'src/preloadIpc.ts'];

/**
 * Files allowed raw IPC. This list may only shrink: fix new findings instead of adding entries.
 */
const rawIpcAllowed = [
  // Dev instrumentation outside the channel map: it patches ipcMain.handle to time every
  // handler, and its reports are fire-and-forget sends with no typed helper.
  'src/main/perf/lagProbe.ts',
  'src/preloadLagProbe.ts',
];

const rawIpcMessage =
  'Use the typed IPC helpers: handle/handleResult/sendEvent (src/main/ipc.ts), broadcast ' +
  '(src/main/services/windows.ts), or invoker/listen (src/preloadIpc.ts).';

/**
 * Result shapes written out by hand. Cross-process results use `IpcResult<T>` or
 * `IpcOutcome<T>` from src/shared/ipc/result.ts, and packages/circles uses its `PlainResult`.
 * A block that sets its own `no-restricted-syntax` spreads these lists, because a later
 * block's options replace an earlier block's.
 */
// esquery's :has takes one child step, so the key's type is matched as an attribute path.
const boolKey = (name) =>
  `:has(> TSPropertySignature[key.name='${name}'][typeAnnotation.typeAnnotation.type='TSBooleanKeyword'])`;
const falseKey = (name) =>
  `:has(> TSPropertySignature[key.name='${name}'][typeAnnotation.typeAnnotation.literal.value=false])`;
const resultShapeSyntax = [
  {
    selector: `TSTypeLiteral${boolKey('success')}:has(> TSPropertySignature[key.name='error'][optional=true])`,
    message:
      'This is IpcResult<T> (src/shared/ipc/result.ts; PlainResult in packages/circles). Use it.',
  },
  {
    selector: `TSTypeLiteral[members.length=2]${falseKey('success')}:has(> TSPropertySignature[key.name='error'][optional=false])`,
    message: 'Use IpcOutcome<T> from src/shared/ipc/result.ts for a success/failure union.',
  },
];
const resultShapeFiles = ['src/shared/ipc/result.ts', 'packages/circles/src/shared/channels.ts'];

/**
 * The message or class of a thrown value written out inline. `errorText` and `errorName` live in
 * src/shared/utils/errorText.ts; packages/circles can't import src/shared and has its own in
 * src/main/errorKind.ts, and packages/ui its own in src/lib/error-text.ts. Spread with the result-shape list wherever a block sets its own
 * `no-restricted-syntax`. A ternary on `e instanceof Error` (alone or before `&&`) that reads
 * `e.message`, calls a method on it or reads `e.name` is a copy, whatever the other branch is:
 * errorText's fallback argument covers a sentence there. `(e as Error).message` is one too.
 */
const errorTextMessage =
  'Use errorText(error) from src/shared/utils/errorText.ts (in packages/circles, from src/main/errorKind.ts; in packages/ui, from src/lib/error-text.ts); pass a fallback sentence as its second argument. For a log that must not carry the message, use errorName(error).';
const errorNameMessage =
  'Use errorName(error) from src/shared/utils/errorText.ts (in packages/circles, from src/main/errorKind.ts).';
/** `e instanceof Error`, alone or as the left side of `&&`, as a ConditionalExpression's test. */
const errorTests = [
  "[test.operator='instanceof'][test.right.name='Error']",
  "[test.type='LogicalExpression'][test.left.operator='instanceof'][test.left.right.name='Error']",
];
const errorSyntax = [
  ...errorTests.flatMap((test) => [
    // `e instanceof Error ? e.message : <anything>`
    { selector: `ConditionalExpression${test}[consequent.property.name='message']`, message: errorTextMessage },
    // `e instanceof Error ? e.message.slice(…) : …`
    {
      selector: `ConditionalExpression${test}[consequent.callee.object.property.name='message']`,
      message: errorTextMessage,
    },
    { selector: `ConditionalExpression${test}[consequent.property.name='name']`, message: errorNameMessage },
  ]),
  // `(e as Error).message`
  {
    selector: "MemberExpression[property.name='message'] > TSAsExpression.object[typeAnnotation.typeName.name='Error']",
    message: errorTextMessage,
  },
];
const errorHelperFiles = [
  'src/shared/utils/errorText.ts',
  'packages/circles/src/main/errorKind.ts',
  'packages/ui/src/lib/error-text.ts',
];

/**
 * A plain-object check or a cast to `Record<string, unknown>` written by hand. `isRecord` and
 * `recordOf` live in src/shared/utils/isRecord.ts; packages/circles can't import
 * src/shared, so it has them in its src/shared/utils.ts.
 * Spread with the lists above wherever a block sets its own `no-restricted-syntax`.
 */
const recordMessage =
  'Use isRecord(value) or recordOf(value), which gives {} for anything else, from src/shared/utils/isRecord.ts ' +
  '(in packages/circles, from src/shared/utils.ts).';
const recordCast =
  "TSAsExpression[typeAnnotation.typeName.name='Record'][typeAnnotation.typeArguments.params.1.type='TSUnknownKeyword']";
/** `x !== null`, the last check before `!Array.isArray(x)`: alone or at the end of an `&&` chain. */
const notNullTests = [
  "[left.operator='!=='][left.right.raw='null']",
  "[left.operator='&&'][left.right.operator='!=='][left.right.right.raw='null']",
];
/** `typeof x === 'object'` (or `!==`) as the operand at `path`: alone, or at the end of a chain. */
const typeofObject = (path, operator) => [
  `[${path}.left.operator='typeof'][${path}.right.value='object']`,
  `[${path}.operator='${operator}'][${path}.right.left.operator='typeof'][${path}.right.right.value='object']`,
];
const recordSyntax = [
  // `(value ?? {}) as Record<string, unknown>`
  {
    selector: `${recordCast}[expression.operator='??'][expression.right.type='ObjectExpression'][expression.right.properties.length=0]`,
    message: recordMessage,
  },
  // `(typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>`
  {
    selector: `${recordCast}[expression.type='ConditionalExpression'][expression.alternate.type='ObjectExpression'][expression.alternate.properties.length=0]`,
    message: recordMessage,
  },
  // `typeof value === 'object' && value !== null && !Array.isArray(value)`
  ...notNullTests.map((test) => ({
    selector: `LogicalExpression[operator='&&']${test}[right.operator='!'][right.argument.callee.object.name='Array'][right.argument.callee.property.name='isArray']`,
    message: recordMessage,
  })),
  // `x && typeof x === 'object' && !Array.isArray(x)`, with or without the first check
  ...typeofObject('left', '&&').map((test) => ({
    selector: `LogicalExpression[operator='&&']${test}[right.operator='!'][right.argument.callee.object.name='Array'][right.argument.callee.property.name='isArray']`,
    message: recordMessage,
  })),
  // `!x || typeof x !== 'object' || Array.isArray(x)`, with or without the first check, and
  // `typeof x !== 'object' || x === null || Array.isArray(x)`
  ...[
    ...typeofObject('left', '||'),
    ...typeofObject('left.left', '||').map((test) => `[left.operator='||'][left.right.operator='==='][left.right.right.raw='null']${test}`),
  ].map((test) => ({
    selector: `LogicalExpression[operator='||']${test}[right.callee.object.name='Array'][right.callee.property.name='isArray']`,
    message: recordMessage,
  })),
];
const recordHelperFiles = [
  'src/shared/utils/isRecord.ts',
  'packages/circles/src/shared/utils.ts',
];

/**
 * A membership check that widens its list by hand, `(LIST as readonly string[]).includes(value)`,
 * or casts the value to fit it, `LIST.includes(value as T)`. `isOneOf` lives in
 * src/shared/utils/isOneOf.ts, and in src/shared/utils.ts of packages/circles. Spread with the
 * lists above wherever a block sets its own `no-restricted-syntax`.
 */
const membershipSyntax = [
  "[callee.object.type='TSAsExpression'][callee.object.typeAnnotation.type='TSArrayType']",
  "[callee.object.type='TSAsExpression'][callee.object.typeAnnotation.operator='readonly']",
  // `value as string` is left out unless the list is written in place: on a name it can also be a
  // search in text, `text.includes(value as string)`, which the syntax can't tell apart.
  "[arguments.0.type='TSAsExpression'][arguments.0.typeAnnotation.type!='TSStringKeyword']",
  "[callee.object.type='ArrayExpression'][arguments.0.type='TSAsExpression'][arguments.0.typeAnnotation.type='TSStringKeyword']",
].map((cast) => ({
  selector: `CallExpression[callee.property.name='includes']${cast}`,
  message:
    'Use isOneOf(LIST, value) from src/shared/utils/isOneOf.ts (in packages/circles, from src/shared/utils.ts); it narrows value to the list.',
}));

/**
 * A key cut for a log line by hand, `key.slice(0, 8)` or the older `key.slice(0, 12)`, in
 * packages/circles. One length keeps a Circle or device findable across log lines with one search.
 */
const shortKeySyntax = [8, 12].map((length) => ({
  selector: `CallExpression[callee.property.name='slice'][arguments.length=2][arguments.0.value=0][arguments.1.value=${length}]`,
  message: 'Use shortKey(key) from packages/circles/src/shared/hexKeys.ts to shorten a key or id for a log line.',
}));
const shortKeyFile = 'packages/circles/src/shared/hexKeys.ts';

/**
 * A temp file renamed over its target by hand. `writeFileAtomic` and `writeFileAtomicSync` give the
 * temp file a random hidden name and remove it when the write fails. Left out of the
 * packages/circles block, which can't import src/main. Matches a first argument that is a name
 * (`temp`, `tmp`, `partial`) or a template ending in `.tmp` or `.partial`.
 */
const renameCall = 'CallExpression:matches([callee.name=/^rename(Sync)?$/], [callee.property.name=/^rename(Sync)?$/])';
const atomicWriteSyntax = [
  `${renameCall} > Identifier.arguments:first-child[name=/^(temp|tmp|partial)$/]`,
  `${renameCall} > TemplateLiteral.arguments:first-child > TemplateElement[tail=true][value.raw=/\\.(tmp|partial)$/]`,
].map((selector) => ({
  selector,
  message:
    'Use writeFileAtomic or writeFileAtomicSync from src/main/fsAtomic.ts (experiments: writeFileAtomic from src/main/host/files.ts).',
}));

/**
 * A one-argument reader for a string or number of unknown type, under one of the names the copies
 * used. `textOr`, `filledText` and `finiteNumber` live in src/shared/utils/coerce.ts. A reader with
 * more parameters, such as one that throws an error naming the field, is left alone. Left out of
 * the packages/circles block, which can't import src/shared.
 */
const scalarName = '[id.name=/^(str|text|num|optionalText|finiteOrNull|stringOr|numberOr|asString|asNumber)$/]';
const oneUnknown = (params) =>
  `[${params}.length=1][${params}.0.typeAnnotation.typeAnnotation.type='TSUnknownKeyword']`;
const scalarSyntax = [
  `FunctionDeclaration${scalarName}${oneUnknown('params')}`,
  `VariableDeclarator${scalarName}[init.type='ArrowFunctionExpression']${oneUnknown('init.params')}`,
].map((selector) => ({
  selector,
  message:
    'Use textOr(value, fallback), filledText(value) or finiteNumber(value) from src/shared/utils/coerce.ts.',
}));

/**
 * A promise seeded with `Promise.resolve()` and chained onto by hand to run work one at a time.
 * `createSerialQueue` lives in src/shared/utils/serialQueue.ts, and in src/shared/utils.ts of
 * packages/circles. Spread with the lists above wherever a block sets its own
 * `no-restricted-syntax`.
 */
const resolvedSeed = (at) =>
  `[${at}.callee.object.name='Promise'][${at}.callee.property.name='resolve'][${at}.arguments.length=0]`;
const serialQueueSyntax = [`VariableDeclarator${resolvedSeed('init')}`, `PropertyDefinition${resolvedSeed('value')}`].map(
  (selector) => ({
    selector,
    message:
      'Run work one at a time with createSerialQueue from src/shared/utils/serialQueue.ts (in packages/circles, from src/shared/utils.ts). A promise others wait on until something is ready is not a queue: disable this line and say what it marks.',
  })
);

/** src/shared holds the cross-process types, whose results are keyed on `success`, not `ok`. */
const okShapeSyntax = [
  {
    selector: `TSTypeLiteral${boolKey('ok')}:has(> TSPropertySignature[key.name='error'])`,
    message: 'Cross-process results use success; see IpcResult and IpcOutcome in src/shared/ipc/result.ts.',
  },
  {
    selector: `TSTypeLiteral[members.length=2]${falseKey('ok')}:has(> TSPropertySignature[key.name='error'])`,
    message: 'Cross-process results use success; see IpcOutcome in src/shared/ipc/result.ts.',
  },
];

/**
 * Code that reaches the agent stack goes through the stack host (ADR 0062, remote stack plan
 * 1e): `getStackFiles` or `stackFilesAt` for its files, `StackCommands` for its processes and
 * `getStackEndpoints` for its URLs. These folders may not import `fs` or `child_process`, or
 * write a `127.0.0.1` literal, outside `stackHost/`.
 */
const stackGuardFiles = [
  'src/main/services/assistant/**/*.{ts,tsx}',
  'src/main/services/addons/**/*.{ts,tsx}',
  'src/main/services/hostBridge/**/*.{ts,tsx}',
];

/**
 * Files in those folders that still act on this machine, each with its reason from the remote
 * stack plan. Remove an entry when its file moves to the stack host or behind a capability.
 */
const stackGuardAllowed = [
  // Location resolution and local setup: they find the stack folder and its data root.
  'src/main/services/assistant/assistantPaths.ts',
  'src/main/services/assistant/resolveAssistantRoot.ts',
  'src/main/services/assistant/stackEnv.ts',
  // provision: Boundary installing, upgrading and backing up its own stack. Each checks the
  // capability before it touches the install.
  'src/main/services/assistant/provisionSovereignStack.ts',
  'src/main/services/assistant/runSovereignSetup.ts',
  'src/main/services/assistant/projectTreeSwap.ts',
  'src/main/services/assistant/stackDataBackup.ts',
  // The local host's own compose context; its provisioning and host bridge steps check provision
  // and hostCallbacks.
  'src/main/services/assistant/stackCompose.ts',
  'src/main/services/assistant/stackAccess.ts',
  // Tools on this machine: ssh-keygen, the Mac calendar helper, `id -F`, Chrome.
  'src/main/services/assistant/hermesWorkerKey.ts',
  'src/main/services/assistant/calendar/macCalendarHelper.ts',
  'src/main/services/addons/twentyInstaller.ts',
  'src/main/services/hostBridge/chromePipe.ts',
  // Boundary's own Chrome profile: its Preferences are set before each launch.
  'src/main/services/hostBridge/chromeProfilePrefs.ts',
  // engineControl: probes ports on this machine to size and place the engine; measures nothing
  // without the capability.
  'src/main/services/addons/addonHostFacts.ts',
  // hostFolders: folders on this machine bound into containers, and Boundary's own files under
  // userData beside the stack. Each feature checks the capability before it binds or reads one.
  'src/main/services/assistant/coding/**',
  'src/main/services/assistant/hermes/hermesContextRoots.ts',
  'src/main/services/assistant/hermes/hermesProjects.ts',
  'src/main/services/assistant/hermes/hermesProjectSources.ts',
  'src/main/services/assistant/hermes/hermesProjectFiles.ts',
  'src/main/services/assistant/hermes/hermesProjectsOverlay.ts',
  // The export folder a person picks on this machine (Export and Import history check hostFolders).
  'src/main/services/assistant/chatHistory/chatHistoryExport.ts',
  'src/main/services/assistant/chatHistory/chatHistoryImport.ts',
  'src/main/services/assistant/chatHistory/voiceFolders.ts',
  // Reveals SOUL.md in Finder, which needs a path on this machine (checks hostFolders).
  'src/main/services/assistant/hermes/hermesAgents.ts',
  // Sample files a person picks on this machine, and revealing a voice's folder in Finder.
  'src/main/services/assistant/writingVoices/writingVoiceSamples.ts',
  'src/main/services/assistant/writingVoices/writingVoicesIpc.ts',
  // Files in project folders on this machine (checks hostFolders), with operations StackFiles
  // lacks: modification times, streamed hashes, file handles.
  'src/main/services/assistant/hermes/projectSourcesModel.ts',
  'src/main/services/assistant/hermes/htmlPreviewFiles.ts',
  'src/main/services/assistant/hermes/writingCheckFiles.ts',
  'src/main/services/assistant/hermes/hermesReplyFiles.ts',
  // Paths `.env` may set anywhere on this machine (ACTUAL_DATA_DIR, TWENTY_PASSWORD_FILE,
  // VIKUNJA_FILES_DIR, BITWARDEN_HOST_DATA_DIR).
  'src/main/services/addons/actualRuntime.ts',
  'src/main/services/addons/twentySignIn.ts',
  'src/main/services/addons/vikunjaAddon.ts',
  'src/main/services/addons/bitwardenFolders.ts',
  // The local web vault's CA under BITWARDEN_HOST_DATA_DIR, read with this machine's openssl and
  // trusted in its login keychain with `security` (stack v0.3.19 `bitwarden-local-ca`).
  'src/main/services/addons/bitwardenLocalCa.ts',
  // The relay's credential client files go in BITWARDEN_HOST_DATA_DIR's secrets folder (ADR 0065).
  'src/main/services/hostBridge/credentialClient.ts',
  // Loopback checks on a URL someone typed; they build no stack URL.
  'src/main/services/addons/emailAddon.ts',
  'src/main/services/assistant/rewriteLlmUrlForContainer.ts',
  // hostCallbacks: the host bridge listens on this machine and keeps its own files. It doesn't
  // start without the capability.
  'src/main/services/hostBridge/auditLog.ts',
  'src/main/services/hostBridge/bridgeServer.ts',
  'src/main/services/hostBridge/browserConfig.ts',
  'src/main/services/hostBridge/hostToolDeps.ts',
  'src/main/services/hostBridge/requestGuard.ts',
  // host_run runs commands on this machine by design (ADR 0077), with its own scratch folders.
  'src/main/services/hostBridge/hostRunner.ts',
  'src/main/services/hostBridge/hostRunSystemRunner.ts',
  // The restore area keeps originals of files on this machine and clones them with /bin/cp.
  'src/main/services/hostBridge/restoreArea.ts',
  // The predictor reads this machine's files to name the paths a command writes.
  'src/main/services/hostBridge/hostRunPredictFs.ts',
  // On Linux the sandbox rules are built from this machine's folders, and a launch check runs
  // python3 to see whether Landlock is there.
  'src/main/services/hostBridge/hostRunLandlock.ts',
  'src/main/services/hostBridge/hostRunLinuxProbe.ts',
  // The change ledger reads what a call left on disk so Undo can tell if it changed since.
  'src/main/services/hostBridge/hostChanges.ts',
  'src/main/services/hostBridge/hostChangeServices.ts',
  'src/main/services/hostBridge/volumes.ts',
  // Full access checks for Full Disk Access by opening, and closing unread, this Mac's TCC database.
  'src/main/services/hostBridge/fullDiskAccess.ts',
];

const stackGuardMessage =
  'Reach the stack through the stack host (src/main/services/stackHost): getStackFiles or ' +
  'stackFilesAt for files, StackCommands for processes, getStackEndpoints for URLs (ADR 0062).';

const nodeModules = ['fs', 'fs/promises', 'child_process'];

/** Methods that send to a renderer without the channel map's types. */
const rawSendMethods = new Set(['send', 'sendToFrame', 'postMessage']);

/**
 * Flags `.send(...)`, `.sendToFrame(...)` and `.postMessage(...)` on a WebContents or
 * WebFrameMain, and `.reply(...)` on an IpcMainEvent, whatever the variable is called. Needs
 * type information; files without it are skipped.
 */
const noRawRendererSend = {
  meta: { type: 'problem', schema: [], messages: { raw: rawIpcMessage } },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program) return {};
    const checker = services.program.getTypeChecker();
    const typeName = (node) => {
      const tsNode = services.esTreeNodeToTSNodeMap.get(node);
      return checker.getNonNullableType(checker.getTypeAtLocation(tsNode)).getSymbol()?.getName();
    };
    return {
      'CallExpression > MemberExpression.callee[computed=false]'(node) {
        const method = node.property.name;
        if (rawSendMethods.has(method)) {
          const name = typeName(node.object);
          if (name === 'WebContents' || name === 'WebFrameMain') context.report({ node, messageId: 'raw' });
        } else if (method === 'reply' && typeName(node.object) === 'IpcMainEvent') {
          context.report({ node, messageId: 'raw' });
        }
      },
    };
  },
};

/** The repository's own rules, one object because ESLint refuses two for one plugin name. */
const boundary = {
  rules: {
    'addon-script-timeouts': addonScriptTimeouts,
    'no-raw-renderer-send': noRawRendererSend,
    'no-app-name-literal': noAppNameLiteral,
    'no-hand-busy-state': noHandBusyState,
    'no-console-only-log': noConsoleOnlyLog,
    'no-stacked-doc-comments': noStackedDocComments,
  },
};

/**
 * Experiments may add folders for lint to skip, under `eslint` in their allowances file. Absent
 * from the public repository, where the list is empty.
 */
const experimentAllowances = join(import.meta.dirname, 'src', 'experiments', 'drift-allowances.json');
const experimentIgnores = existsSync(experimentAllowances)
  ? (JSON.parse(readFileSync(experimentAllowances, 'utf8')).eslint ?? [])
  : [];

/**
 * Files git ignores, including local-only folders listed in `.git/info/exclude` that exist in one
 * checkout and not in others. Without this, `eslint .` lints them in the checkout that has them and
 * fails there while passing in fresh worktrees. Empty outside a git checkout.
 */
function gitIgnored() {
  let listed;
  try {
    listed = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }
  return listed
    .split('\n')
    .filter(Boolean)
    .map((path) => path.replace(/[*?[\]{}()!\\]/g, '\\$&'))
    .map((path) => (path.endsWith('/') ? `${path}**` : path));
}

export default defineConfig([
  globalIgnores([
    'out/**',
    'dist/**',
    'node_modules/**',
    '.claude/**',
    ...experimentIgnores,
    ...gitIgnored(),
  ]),
  {
    // Build and check scripts run in Node and aren't covered by any tsconfig, so only the
    // untyped recommended rules apply.
    files: ['scripts/**/*.mjs'],
    extends: [js.configs.recommended],
    // The Playwright checks pass functions to page.evaluate, which run in the browser.
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      importX.flatConfigs.recommended,
      importX.flatConfigs.electron,
      importX.flatConfigs.typescript,
    ],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      // A leading underscore marks a value left unused on purpose: an ignored parameter, or a
      // key dropped from an object with rest destructuring.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      // A second import from one module is a leftover. `prefer-inline` compares imports that
      // carry inline `type` specifiers with plain value imports, which the default keeps apart.
      'import-x/no-duplicates': ['error', { 'prefer-inline': true }],
      // It flags `React.useState` through React's default import, which is the same object as
      // its named exports.
      'import-x/no-named-as-default-member': 'off',
    },
  },
  {
    // Test doubles stand in for loosely typed Electron, IPC and store objects.
    files: ['**/__tests__/**'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // Type information for the code in tsconfig.json, which the rules here and below need.
    files: ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'],
    ignores: testFiles,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      // Every conditional use in src was an in-flight or cached promise, kept in a
      // `Promise | null` variable and tested for truthiness to reuse it, so conditionals are not
      // checked. Promise-returning callbacks where a void one is expected still are.
      '@typescript-eslint/no-misused-promises': ['error', { checksConditionals: false }],
      // A `default` does not count as covering a union's remaining members: list them, so
      // adding a member flags each switch that has to decide about it.
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: false },
      ],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'],
    ignores: [...testFiles, ...ipcHelperFiles, ...rawIpcAllowed],
    plugins: { boundary },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'electron', importNames: ['ipcMain', 'ipcRenderer'], message: rawIpcMessage },
          ],
        },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'electron', property: 'ipcMain', message: rawIpcMessage },
        { object: 'electron', property: 'ipcRenderer', message: rawIpcMessage },
      ],
      'boundary/no-raw-renderer-send': 'error',
      'boundary/no-app-name-literal': 'error',
      'boundary/no-hand-busy-state': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'],
    ignores: ['src/main/services/assistant/hermes/vendor/**'],
    plugins: { boundary },
    rules: { 'boundary/no-stacked-doc-comments': 'error' },
  },
  {
    files: ['src/main/services/addons/**/*.{ts,tsx}'],
    ignores: [...testFiles, 'src/main/services/addons/addonScript.ts'],
    plugins: { boundary },
    rules: { 'boundary/addon-script-timeouts': 'error' },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'],
    ignores: [
      ...testFiles,
      ...resultShapeFiles,
      ...errorHelperFiles,
      'src/main/services/assistant/hermes/vendor/**',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...resultShapeSyntax,
        ...errorSyntax,
        ...recordSyntax,
        ...membershipSyntax,
        ...atomicWriteSyntax,
        ...scalarSyntax,
        ...serialQueueSyntax,
      ],
    },
  },
  {
    files: ['src/shared/**/*.{ts,tsx}'],
    ignores: [...testFiles, ...resultShapeFiles, ...errorHelperFiles],
    rules: {
      'no-restricted-syntax': ['error', ...resultShapeSyntax, ...okShapeSyntax, ...errorSyntax, ...recordSyntax, ...membershipSyntax, ...scalarSyntax, ...serialQueueSyntax],
    },
  },
  {
    files: ['packages/circles/src/**/*.{ts,tsx}'],
    ignores: [...testFiles, ...resultShapeFiles, ...errorHelperFiles, shortKeyFile],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...resultShapeSyntax,
        ...errorSyntax,
        ...recordSyntax,
        ...membershipSyntax,
        ...shortKeySyntax,
        ...serialQueueSyntax,
      ],
    },
  },
  {
    // shortKey's own file, which the block above skips. Without this the src-wide lists reach it,
    // and two of them name helpers it can't import.
    files: [shortKeyFile],
    rules: {
      'no-restricted-syntax': ['error', ...resultShapeSyntax, ...errorSyntax, ...recordSyntax, ...membershipSyntax, ...serialQueueSyntax],
    },
  },
  {
    // The files resultShapeSyntax and errorSyntax skip hold those helpers, not key slices.
    files: ['packages/circles/src/shared/channels.ts', 'packages/circles/src/main/errorKind.ts'],
    rules: { 'no-restricted-syntax': ['error', ...shortKeySyntax, ...serialQueueSyntax] },
  },
  {
    // The helpers' own bodies are the checks recordSyntax refuses elsewhere.
    files: recordHelperFiles,
    rules: {
      'no-restricted-syntax': ['error', ...resultShapeSyntax, ...errorSyntax, ...membershipSyntax, ...serialQueueSyntax],
    },
  },
  {
    // The same options for the circles helper, which the block above would leave without shortKeySyntax.
    files: ['packages/circles/src/shared/utils.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...resultShapeSyntax, ...errorSyntax, ...membershipSyntax, ...shortKeySyntax, ...serialQueueSyntax],
    },
  },
  {
    files: ['src/main/**/*.{ts,tsx}'],
    ignores: [...testFiles, 'src/main/services/assistant/hermes/vendor/**'],
    plugins: { boundary },
    rules: { 'boundary/no-console-only-log': 'error' },
  },
  {
    files: ['src/main/**/*.{ts,tsx}', 'packages/circles/src/main/**/*.{ts,tsx}'],
    ignores: testFiles,
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: stackGuardFiles,
    ignores: [
      ...testFiles,
      'src/main/services/assistant/hermes/vendor/**',
      ...stackGuardAllowed,
    ],
    rules: {
      // Replaces the rule's options from the raw IPC block, so it repeats the electron entry.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'electron', importNames: ['ipcMain', 'ipcRenderer'], message: rawIpcMessage },
            ...nodeModules.flatMap((name) => [
              { name, message: stackGuardMessage },
              { name: `node:${name}`, message: stackGuardMessage },
            ]),
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        { selector: 'Literal[value=/127\\.0\\.0\\.1/]', message: stackGuardMessage },
        { selector: 'TemplateElement[value.raw=/127\\.0\\.0\\.1/]', message: stackGuardMessage },
        ...resultShapeSyntax,
        ...errorSyntax,
        ...recordSyntax,
        ...membershipSyntax,
        ...atomicWriteSyntax,
        ...scalarSyntax,
        ...serialQueueSyntax,
      ],
    },
  },
  {
    // Vendored upstream sources keep their @ts-nocheck headers so they can be re-synced as-is.
    files: ['src/main/services/assistant/hermes/vendor/**'],
    // The generated contract file opens with a blanket `eslint-disable` that has nothing to
    // silence here.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      '@typescript-eslint/ban-ts-comment': 'off',
    },
  },
]);
