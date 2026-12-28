/**
 * Classes nothing renders. Fails on a `wb-*` or `cs-*` class in a stylesheet under `src` or `packages/ui/src`
 * that no source file under either names, giving the class, file and line. Tests and comments don't count
 * as a use. See scripts/css-classes.mjs for how a class built by a template literal is matched.
 *
 * Private experiments are absent from the public repository, so a class styled outside them needs
 * a use outside them. That way both trees get the same answer. One only an experiment uses belongs
 * in the experiment's own stylesheet.
 *
 *   node scripts/check-css-classes.mjs
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { namedClasses, styledClasses, unusedClasses } from './css-classes.mjs';
import { stylesheets } from './css-spacing.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src');
const ui = join(root, 'packages', 'ui', 'src');

/** @param {string} dir @returns {string[]} */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return ['node_modules', '__tests__'].includes(entry.name) ? [] : sources(path);
    return /\.(ts|tsx|js|jsx|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });
}

const experiments = join(src, 'experiments') + sep;
/** What core files name, and what any file names, which experiment stylesheets are held to. */
const core = { names: new Set(), prefixes: new Set() };
const all = { names: new Set(), prefixes: new Set() };
for (const file of [...sources(src), ...sources(ui)]) {
  const source = readFileSync(file, 'utf8');
  if (!/\b(wb|cs)-/.test(source)) continue;
  const { names, prefixes } = namedClasses(file, source);
  for (const used of file.startsWith(experiments) ? [all] : [all, core]) {
    for (const name of names) used.names.add(name);
    for (const prefix of prefixes) used.prefixes.add(prefix);
  }
}

let total = 0;
const problems = [];
for (const file of [...stylesheets(root, src), ...stylesheets(root, ui)].sort()) {
  const styled = styledClasses(readFileSync(join(root, file), 'utf8'));
  const used = join(root, file).startsWith(experiments) ? all : core;
  total += styled.size;
  for (const { name, line } of unusedClasses(styled, used)) problems.push(`  ${file}:${line}  .${name}`);
}

console.log(`${total} wb- and cs- classes in stylesheets.`);
if (problems.length > 0) {
  console.error('Classes no source file names (delete their rules, reading each to its closing brace):');
  for (const line of problems) console.error(line);
  process.exitCode = 1;
}
