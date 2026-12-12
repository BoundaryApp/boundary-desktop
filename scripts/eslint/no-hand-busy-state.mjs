/**
 * `boundary/no-hand-busy-state`: busy state written out by hand around an action. Flags a boolean
 * `useState` whose setter is called with `true` in a function that later calls it with `false`
 * (directly or in a callback), when that function either awaits or chains `.then`, `.catch` or
 * `.finally` between the two, or sets an error state (a `useState` whose name contains "error").
 * The state's name doesn't matter. `useSheetAction` (src/renderer/components/ui/use-sheet-action.ts)
 * runs this pattern once, with the `finally` that copies keep dropping.
 *
 * Files with copies not yet moved are listed in `allow` with their count, which may only go down:
 * a file with more copies fails, and one with fewer fails until its entry is lowered. ESLint sees
 * one file at a time, so an entry for a deleted file isn't caught; remove it with the file.
 * Code kept outside the public repository lists its entries, in the same form, under `busyState`
 * in its own allowances file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Exported so the cleanup review can total it.
 * @public
 * @type {Record<string, number>}
 */
export const allow = {
  'src/renderer/onboarding/OAuthModelPickView.tsx': 2,
  'src/renderer/onboarding/OpenAiCredentialsForm.tsx': 2,
  'src/renderer/onboarding/SharedModelSetupView.tsx': 1,
  'src/renderer/onboarding/modelConnection.ts': 1,
  'src/renderer/product/AgentBrowserPanel.tsx': 1,
  'src/renderer/product/CalendarsPanel.tsx': 1,
  'src/renderer/product/ChatHistorySection.tsx': 1,
  'src/renderer/product/CodingFoldersPanel.tsx': 1,
  'src/renderer/product/ComputerAccessPanel.tsx': 1,
  'src/renderer/product/PasswordsLoginsPanel.tsx': 1,
  'src/renderer/product/StackLocationSection.tsx': 1,
  'src/renderer/product/WebSearchModeSection.tsx': 1,
  'src/renderer/product/addons/BitwardenDetail.tsx': 1,
  'src/renderer/product/addons/addonPageActions.ts': 1,
  'src/renderer/product/assistantRestart.tsx': 1,
  'src/renderer/product/assistantStack.ts': 1,
  'src/renderer/product/calendar/MacCalendarSteps.tsx': 2,
  'src/renderer/product/chat/AddFolderSheet.tsx': 1,
  'src/renderer/product/chat/CodingAccessInterrupt.tsx': 2,
  'src/renderer/product/chat/CodingStatusCallouts.tsx': 1,
  'src/renderer/product/chat/ProjectInferenceSection.tsx': 1,
  'src/renderer/product/chat/TaskControls.tsx': 1,
  'src/renderer/product/chat/useChatInference.ts': 1,
  'src/renderer/product/chat/useChatLists.ts': 1,
  'src/renderer/product/chat/usePendingQueue.ts': 1,
  'src/renderer/product/chat/useProjects.ts': 1,
  'src/renderer/product/circles/PersonPanel.tsx': 1,
  'src/renderer/product/circles/chat/CallCheckSheet.tsx': 1,
  'src/renderer/product/circles/useCircleChat.ts': 1,
  'src/renderer/product/circles/useCircles.ts': 1,
  'src/renderer/product/circles/useDirectChat.ts': 1,
  'src/renderer/product/inference/AddConfidentialProviderSheet.tsx': 1,
  'src/renderer/product/inference/CatalogProviderCard.tsx': 1,
  'src/renderer/product/inference/ConfidentialProviderSheet.tsx': 1,
  'src/renderer/product/inference/ConfidentialProviders.tsx': 1,
  'src/renderer/product/inference/LevelStackSheet.tsx': 1,
  'src/renderer/product/inference/ModelConnections.tsx': 1,
  'src/renderer/product/inference/useAppStack.ts': 1,
  'src/renderer/product/inference/useConfidentialSpend.ts': 1,
  'src/renderer/product/useStackLocation.ts': 1,
  'src/renderer/setup/SetupContext.tsx': 1,
  'src/renderer/setup/SetupShell.tsx': 1,
  'src/renderer/setup/steps/CapabilityStep.tsx': 1,
  'src/renderer/setup/steps/FoldersStep.tsx': 1,
  'src/renderer/setup/steps/LlmOnboardingStep.tsx': 1,
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const experimentAllowances = join(root, 'src', 'experiments', 'drift-allowances.json');
if (existsSync(experimentAllowances)) {
  Object.assign(allow, JSON.parse(readFileSync(experimentAllowances, 'utf8')).busyState ?? {});
}

const HELPER = 'useSheetAction (src/renderer/components/ui/use-sheet-action.ts)';

/** `useState(…)` or `React.useState(…)`. */
function isUseState(init) {
  if (init?.type !== 'CallExpression') return false;
  const callee = init.callee;
  const name = callee.type === 'MemberExpression' ? callee.property.name : callee.name;
  return name === 'useState';
}

/** `useState(false)`, `useState(true)` or `useState<boolean>(…)`. */
function isBooleanUseState(init) {
  if (!isUseState(init)) return false;
  const typeArg = init.typeArguments?.params?.[0] ?? init.typeParameters?.params?.[0];
  if (typeArg?.type === 'TSBooleanKeyword') return true;
  const first = init.arguments[0];
  return first?.type === 'Literal' && typeof first.value === 'boolean';
}

const isFunction = (node) =>
  node.type === 'FunctionDeclaration' ||
  node.type === 'FunctionExpression' ||
  node.type === 'ArrowFunctionExpression';

function nearestFunction(node) {
  for (let at = node.parent; at; at = at.parent) if (isFunction(at)) return at;
  return null;
}

function within(node, ancestor) {
  for (let at = node; at; at = at.parent) if (at === ancestor) return true;
  return false;
}

/** Calls of a `useState` setter, found through scope analysis so a shadowing name isn't one. */
function setterCalls(sourceCode, declarator) {
  const setter = declarator.id.elements[1];
  if (setter?.type !== 'Identifier') return [];
  const variable = sourceCode.getDeclaredVariables(declarator).find((v) => v.name === setter.name);
  if (!variable) return [];
  return variable.references
    .map((ref) => ref.identifier)
    .filter((id) => id.parent.type === 'CallExpression' && id.parent.callee === id)
    .map((id) => id.parent);
}

const booleanArg = (call) => {
  const arg = call.arguments[0];
  return arg?.type === 'Literal' && typeof arg.value === 'boolean' ? arg.value : undefined;
};

export default {
  meta: {
    type: 'suggestion',
    schema: [],
    messages: {
      copy: `'{{name}}' is busy state set by hand around an action. Run it through ${HELPER}.`,
      over: `'{{name}}' is busy state set by hand around an action; this file is allowed {{allowed}} and has {{count}}. Run it through ${HELPER}.`,
      lower: 'Hand-written busy state copies in this file: {{count}}, allowed {{allowed}}. Lower its entry in scripts/eslint/no-hand-busy-state.mjs (or drift-allowances.json) to {{count}}.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    /** @type {any[]} */
    const booleans = [];
    /** @type {any[]} */
    const errorSetterCalls = [];
    /** @type {any[]} */
    const awaits = [];
    /** @type {any[]} */
    const chains = [];
    return {
      VariableDeclarator(node) {
        if (node.id.type !== 'ArrayPattern' || node.id.elements[0]?.type !== 'Identifier') return;
        if (isBooleanUseState(node.init)) booleans.push(node);
        else if (isUseState(node.init) && /error/i.test(node.id.elements[0].name)) {
          errorSetterCalls.push(...setterCalls(sourceCode, node));
        }
      },
      AwaitExpression(node) {
        awaits.push(node);
      },
      'CallExpression > MemberExpression.callee[computed=false]'(node) {
        if (['then', 'catch', 'finally'].includes(node.property.name)) chains.push(node);
      },
      'Program:exit'(program) {
        const copies = booleans.filter((declarator) => {
          const calls = setterCalls(sourceCode, declarator);
          const offs = calls.filter((call) => booleanArg(call) === false);
          return calls.some((on) => {
            if (booleanArg(on) !== true) return false;
            const fn = nearestFunction(on);
            if (!fn) return false;
            return offs.some((off) => {
              if (!within(off, fn) || off.range[0] < on.range[1]) return false;
              const between = (node) =>
                node.range[0] > on.range[1] && node.range[0] < off.range[0] && nearestFunction(node) === fn;
              return (
                awaits.some(between) ||
                chains.some(between) ||
                errorSetterCalls.some((call) => within(call, fn))
              );
            });
          });
        });
        const file = relative(context.cwd, context.filename).split(sep).join('/');
        const allowed = allow[file] ?? 0;
        if (copies.length > allowed) {
          for (const declarator of copies) {
            const data = { name: declarator.id.elements[0].name, allowed, count: copies.length };
            context.report({ node: declarator, messageId: allowed ? 'over' : 'copy', data });
          }
        } else if (copies.length < allowed) {
          context.report({ node: program, loc: { line: 1, column: 0 }, messageId: 'lower', data: { allowed, count: copies.length } });
        }
      },
    };
  },
};
