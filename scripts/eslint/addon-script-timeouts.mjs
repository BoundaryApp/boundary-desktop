/**
 * `boundary/addon-script-timeouts`: a timeout of an `addon.sh` subcommand set outside
 * `ADDON_SCRIPT_TIMEOUT_MS`. Flags a number written as a `timeoutMs` value, alone or in an
 * expression, and a constant named for one of the table's subcommands, such as
 * `CONNECT_TIMEOUT_MS`. The config leaves out addonScript.ts, which holds the table.
 */
const COPY = /(^|_)(CONNECT|DISCONNECT|CONFIGURE|LIST|ENABLE|DISABLE)_TIMEOUT_MS$/;

/** Whether a number is written in the value itself: `600_000`, `5 * 60_000`, `x ?? 600_000`, `a ? b : 600_000`. */
function hasNumber(node) {
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'number';
    case 'BinaryExpression':
    case 'LogicalExpression':
      return hasNumber(node.left) || hasNumber(node.right);
    case 'ConditionalExpression':
      return hasNumber(node.consequent) || hasNumber(node.alternate);
    default:
      return false;
  }
}

const MESSAGE =
  'Use ADDON_SCRIPT_TIMEOUT_MS from src/main/services/addons/addonScript.ts; name a one-off timeout beside its call.';

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: { type: 'suggestion', schema: [], messages: { literal: MESSAGE, copy: MESSAGE } },
  create(context) {
    return {
      Property(node) {
        const key = node.key.type === 'Literal' ? node.key.value : node.computed ? null : node.key.name;
        if (key === 'timeoutMs' && hasNumber(node.value)) context.report({ node: node.value, messageId: 'literal' });
      },
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && COPY.test(node.id.name)) context.report({ node: node.id, messageId: 'copy' });
      },
    };
  },
};
