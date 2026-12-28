/**
 * `boundary/no-stacked-doc-comments`: a doc comment that starts on the line after another block
 * comment ends. The first one almost always describes code that moved or was deleted, and editors
 * show it nowhere, or on the wrong declaration. A blank line between them, as after a file header,
 * is left alone, and so are ESLint directives and a comment that trails code on its own line.
 */
const isDirective = (comment) => /^\s*(eslint|global|exported)\b/.test(comment.value) && !comment.value.startsWith('*');

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'suggestion',
    schema: [],
    messages: {
      stacked:
        'Two doc comments in a row: the first describes code that is no longer under it. Delete it or move it to the code it describes.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    /** Whether code comes before the comment on the line it starts on. */
    const trailsCode = (comment) =>
      sourceCode.getTokenBefore(comment)?.loc.end.line === comment.loc.start.line;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          if (comment.type !== 'Block' || !comment.value.startsWith('*')) continue;
          const before = sourceCode.getTokenBefore(comment, { includeComments: true });
          if (before?.type !== 'Block' || before.loc.end.line !== comment.loc.start.line - 1) continue;
          if (isDirective(before) || trailsCode(before)) continue;
          context.report({ loc: comment.loc, messageId: 'stacked' });
        }
      },
    };
  },
};
