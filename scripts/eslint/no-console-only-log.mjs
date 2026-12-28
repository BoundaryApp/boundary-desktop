/**
 * `boundary/no-console-only-log`: a main-process log line that goes only to the console. Bug
 * reports read the debug log, so a failure written with `console.warn` alone never reaches one.
 * Flags `console.log`, `info`, `warn` and `error` unless `persistDebugLog(…)` is a statement of
 * the same block. A call in the block around it, in a nested block, in another `case` or beside an
 * unbraced `if` doesn't count, because either one can run without the other.
 */
const METHODS = new Set(['log', 'info', 'warn', 'error']);

/** `console.warn` or `console['warn']`, as the method's name. */
function consoleMethod(callee) {
  if (callee.type !== 'MemberExpression' || callee.object.type !== 'Identifier') return null;
  if (callee.object.name !== 'console') return null;
  const name = callee.computed ? callee.property.value : callee.property.name;
  return METHODS.has(name) ? name : null;
}

/** Whether a parameter, variable or import named `console` hides the global one. */
function isShadowed(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable.defs.length > 0;
  }
  return false;
}

/** The statements that run together with `statement`, or none when it is a branch by itself. */
function siblings(statement) {
  const { parent } = statement;
  if (parent.type === 'SwitchCase') return parent.consequent;
  return Array.isArray(parent.body) ? parent.body : [];
}

const persists = (statement) =>
  statement.type === 'ExpressionStatement' &&
  statement.expression.type === 'CallExpression' &&
  statement.expression.callee.name === 'persistDebugLog';

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      consoleOnly:
        'Write it with persistDebugLog(area, message, fields) from src/main/persistDebugLog.ts; bug reports read only the debug log. Log ids and error names, never what someone wrote or a secret.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!consoleMethod(node.callee) || isShadowed(context.sourceCode, node.callee.object)) return;
        if (node.parent.type === 'ExpressionStatement' && siblings(node.parent).some(persists)) return;
        context.report({ node, messageId: 'consoleOnly' });
      },
    };
  },
};
