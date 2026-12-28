/**
 * Finds exports only tests use, for scripts/check-test-only-exports.mjs. Pure functions: the
 * caller passes file contents, so tests can run them on a made-up tree.
 */
import ts from 'typescript';

/**
 * @typedef {{ path: string; source: string }} SourceFile
 * @typedef {{ file: string; symbol: string; line: number }} Found
 * @typedef {{ file: string; symbol: string; reason: string }} Keep
 */

const CODE = /\.[cm]?[jt]sx?$/;
const WORD = /[A-Za-z_$][\w$]*/g;

/**
 * Test files: anything in a `__tests__` folder, and `*.test.*` files.
 * @param {string} path repo-relative, forward slashes
 */
export function isTestFile(path) {
  return path.split('/').includes('__tests__') || /\.test\.[cm]?[jt]sx?$/.test(path);
}

/**
 * How often a file names each word outside comments, and the functions, constants and classes it
 * exports where it declares them. Words in strings count, since a script or an embedded program
 * may name an export there. In a file that isn't JavaScript or TypeScript, such as a shell
 * script, lines starting with `#` are the comments.
 *
 * @param {SourceFile} file
 * @returns {{ words: Map<string, number>; exports: Array<{ symbol: string; line: number }> }}
 */
export function readSource({ path, source }) {
  /** @type {Map<string, number>} */
  const words = new Map();
  /** @param {string} text */
  const read = (text) => {
    for (const [word] of text.matchAll(WORD)) words.set(word, (words.get(word) ?? 0) + 1);
  };
  if (!CODE.test(path)) {
    read(source.replace(/^\s*#.*$/gm, ''));
    return { words, exports: [] };
  }

  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (
      ts.isIdentifier(node) ||
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      read(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);

  /** @type {Array<{ symbol: string; line: number }>} */
  const exports = [];
  for (const statement of tree.statements) {
    if (!ts.canHaveModifiers(statement)) continue;
    if (!ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const names = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.map((declaration) => declaration.name)
      : ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
        ? [statement.name]
        : [];
    for (const name of names) {
      if (!name || !ts.isIdentifier(name)) continue;
      exports.push({ symbol: name.text, line: tree.getLineAndCharacterOfPosition(name.getStart(tree)).line + 1 });
    }
  }
  return { words, exports };
}

/**
 * Exports whose name appears once in all non-test source, at the declaration, and also in a test.
 * Two exports that share a name therefore hide each other. A name ending in `ForTests` says it is
 * for tests, so it passes.
 *
 * @param {SourceFile[]} files every file that may use an export, tests included
 * @param {(path: string) => boolean} isChecked whether a non-test file's own exports are checked
 * @returns {Found[]}
 */
export function testOnlyExports(files, isChecked) {
  /** @type {Map<string, number>} */
  const uses = new Map();
  /** @type {Found[]} */
  const declared = [];
  for (const file of files.filter(({ path }) => !isTestFile(path))) {
    const { words, exports } = readSource(file);
    for (const [word, count] of words) uses.set(word, (uses.get(word) ?? 0) + count);
    if (isChecked(file.path)) declared.push(...exports.map((found) => ({ file: file.path, ...found })));
  }
  const candidates = declared.filter(({ symbol }) => uses.get(symbol) === 1 && !symbol.endsWith('ForTests'));

  const wanted = new Set(candidates.map(({ symbol }) => symbol));
  /** @type {Set<string>} */
  const tested = new Set();
  for (const file of files.filter(({ path }) => isTestFile(path))) {
    // Most tests name no candidate; parse the ones that do.
    if (!(file.source.match(WORD) ?? []).some((word) => wanted.has(word))) continue;
    for (const word of readSource(file).words.keys()) tested.add(word);
  }
  return candidates.filter(({ symbol }) => tested.has(symbol));
}

/**
 * @param {Found[]} found
 * @param {Keep[]} keep
 * @returns {{ unlisted: Found[]; stale: Keep[] }} findings no entry covers, and entries that cover none
 */
export function applyKeep(found, keep) {
  /** @param {{ file: string; symbol: string }} item */
  const key = ({ file, symbol }) => `${file}  ${symbol}`;
  const kept = new Set(keep.map(key));
  const present = new Set(found.map(key));
  return {
    unlisted: found.filter((item) => !kept.has(key(item))),
    stale: keep.filter((entry) => !present.has(key(entry))),
  };
}
