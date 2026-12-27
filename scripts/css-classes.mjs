/**
 * Reads stylesheets and source files for scripts/check-css-classes.mjs: the `wb-*` and `cs-*`
 * classes a stylesheet styles, and the ones source files name.
 */
import ts from 'typescript';
import { blankComments } from './css-spacing.mjs';

/**
 * @param {string} css
 * @returns {Map<string, number>} each `wb-*` and `cs-*` class, with the line it first appears on
 */
export function styledClasses(css) {
  const found = new Map();
  for (const [index, line] of blankComments(css).split('\n').entries()) {
    for (const [, name] of line.matchAll(/\.((?:wb|cs)-[\w-]+)/g)) {
      if (!found.has(name)) found.set(name, index + 1);
    }
  }
  return found;
}

/**
 * The classes a source file names in string literals, template literals and JSX text. Comments
 * don't count. Text that stops at a hyphen, as in `wb-zone-${kind}`, names every class
 * with that prefix. A bare `wb-` or `cs-` doesn't, since it would cover them all.
 *
 * @param {string} file its name, which decides whether JSX is parsed
 * @param {string} source
 * @returns {{ names: Set<string>; prefixes: Set<string> }}
 */
export function namedClasses(file, source) {
  const names = new Set();
  const prefixes = new Set();
  /** @param {string} text */
  const read = (text) => {
    for (const [name] of text.matchAll(/(?<![\w-])(?:wb|cs)-[\w-]+/g)) {
      if (!name.endsWith('-')) names.add(name);
    }
    const prefix = /(?<![\w-])(?:wb|cs)-[\w-]*\w-$/.exec(text);
    if (prefix) prefixes.add(prefix[0]);
  };
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node)) {
      read(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return { names, prefixes };
}

/**
 * @param {Map<string, number>} styled
 * @param {{ names: Set<string>; prefixes: Set<string> }} used
 * @returns {Array<{ name: string; line: number }>} styled classes nothing names
 */
export function unusedClasses(styled, used) {
  const prefixes = [...used.prefixes];
  return [...styled]
    .filter(([name]) => !used.names.has(name) && !prefixes.some((prefix) => name.startsWith(prefix)))
    .map(([name, line]) => ({ name, line }));
}
