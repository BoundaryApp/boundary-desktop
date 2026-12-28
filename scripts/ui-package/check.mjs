/**
 * Checks the package @boundaryapp/ui would publish. Builds and packs it, installs the tarball in a
 * new Vite and React project outside this repository, and fails unless: every export loads in
 * Node; the project type-checks with `strict` under both module resolutions; a vitest file renders
 * components with no setup; the project builds; and page.tsx has the same computed styles there as
 * it has here with the app's stylesheet, in both themes, with plain elements focused.
 *
 * It installs from npm, so `check` and `land` don't run it. Run it before a release.
 *
 *   node scripts/ui-package/check.mjs
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { preview } from 'vite';
import { serveHarness } from '../lib/serveHarness.mjs';

const here = import.meta.dirname;
const root = resolve(here, '../..');
const ui = join(root, 'packages/ui');
const work = mkdtempSync(join(tmpdir(), 'ui-package-'));
const project = join(work, 'project');
const problems = [];

const run = (cwd, command, ...args) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
/** Runs a step and records a failure instead of stopping, so one run shows them all. */
function step(name, action) {
  try {
    action();
    console.log(`ok    ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}`);
    problems.push(`${name}\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
  }
}

// The package ------------------------------------------------------------------------------
run(root, process.execPath, join(ui, 'scripts/build.mjs'));
const [{ filename, size }] = JSON.parse(run(join(ui, 'dist'), 'npm', 'pack', '--json', '--pack-destination', work));
console.log(`${filename}, ${Math.round(size / 1024)} KB`);

// The project ------------------------------------------------------------------------------
const versions = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const range = (name) => versions.dependencies[name] ?? versions.devDependencies[name];
const json = (file, value) => writeFileSync(join(project, file), JSON.stringify(value, null, 2));
mkdirSync(join(project, 'src'), { recursive: true });
json('package.json', {
  name: 'consumer',
  private: true,
  type: 'module',
  dependencies: { '@boundaryapp/ui': `file:${join(work, filename)}`, react: range('react'), 'react-dom': range('react-dom') },
  devDependencies: Object.fromEntries(
    ['@tailwindcss/vite', '@testing-library/react', '@types/react', '@types/react-dom', '@vitejs/plugin-react', 'tailwindcss', 'typescript', 'vite', 'vitest'].map(
      (name) => [name, range(name)],
    ),
  ),
});
const compilerOptions = { strict: true, noEmit: true, target: 'ES2022', jsx: 'react-jsx', lib: ['ES2022', 'DOM', 'DOM.Iterable'], types: ['vite/client'] };
json('tsconfig.json', { compilerOptions: { ...compilerOptions, module: 'ESNext', moduleResolution: 'bundler' }, include: ['src'] });
json('tsconfig.nodenext.json', { compilerOptions: { ...compilerOptions, module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src/page.tsx', 'src/render.test.tsx'] });
writeFileSync(join(project, 'vite.config.js'), "import react from '@vitejs/plugin-react';\nimport tailwindcss from '@tailwindcss/vite';\nexport default { plugins: [react(), tailwindcss()] };\n");
writeFileSync(join(project, 'index.html'), readFileSync(join(here, 'index.html'), 'utf8').replace('./workspace.tsx', '/src/main.tsx'));
writeFileSync(join(project, 'src/app.css'), '@import "tailwindcss";\n@import "@boundaryapp/ui/styles.css";\n');
writeFileSync(join(project, 'src/main.tsx'), "import '@boundaryapp/ui/fonts.css';\nimport './app.css';\nimport './page';\n");
writeFileSync(
  join(project, 'src/render.test.tsx'),
  `import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import { Button } from '@boundaryapp/ui/button';
import { Chip } from '@boundaryapp/ui/chip';
import { SettingsRow } from '@boundaryapp/ui/settings-section';

it('renders components', () => {
  expect(renderToString(<Button>Save</Button>)).toContain('wb-btn');
  expect(renderToString(<Chip pressed>All</Chip>)).toContain('aria-pressed="true"');
  expect(renderToString(<SettingsRow label="Name" />)).toContain('wb-settings-row');
});
`,
);
cpSync(join(here, 'page.tsx'), join(project, 'src/page.tsx'));
run(project, 'npm', 'install', '--no-audit', '--no-fund', '--ignore-scripts');

const bin = (name) => join(project, 'node_modules/.bin', name);
step('npm would publish it, publicly', () => {
  const { private: isPrivate, publishConfig } = JSON.parse(readFileSync(join(project, 'node_modules/@boundaryapp/ui/package.json'), 'utf8'));
  if (isPrivate !== undefined || publishConfig?.access !== 'public') throw new Error('dist/package.json is private');
});
step('every export exists, and Node loads the JavaScript', () => {
  const { exports } = JSON.parse(readFileSync(join(project, 'node_modules/@boundaryapp/ui/package.json'), 'utf8'));
  for (const target of Object.values(exports)) {
    for (const file of typeof target === 'string' ? [target] : Object.values(target)) {
      readFileSync(join(project, 'node_modules/@boundaryapp/ui', file));
    }
  }
  const entries = Object.keys(exports).filter((entry) => !entry.endsWith('.css')).map((entry) => `@boundaryapp/ui${entry.slice(1)}`);
  run(project, process.execPath, '--input-type=module', '-e', entries.map((entry) => `await import('${entry}');`).join('\n'));
});
step('type-checks with strict, bundler resolution', () => run(project, bin('tsc'), '-p', 'tsconfig.json'));
step('type-checks with strict, NodeNext resolution', () => run(project, bin('tsc'), '-p', 'tsconfig.nodenext.json'));
step('a vitest file renders components', () => run(project, bin('vitest'), 'run'));
step('builds, with the utilities only the package uses', () => {
  run(project, bin('vite'), 'build');
  const assets = join(project, 'dist/assets');
  const css = readdirSync(assets).filter((file) => file.endsWith('.css')).map((file) => readFileSync(join(assets, file), 'utf8')).join('\n');
  for (const rule of ['.whitespace-nowrap{', '.field-focus', '.wb-page', '.wb-sheet{']) {
    if (!css.includes(rule)) throw new Error(`The built stylesheet has no ${rule}`);
  }
});

// The look ---------------------------------------------------------------------------------
/** Computed styles of every element, with the plain elements focused in turn. */
function computed() {
  for (const animation of document.getAnimations()) {
    try { animation.finish(); } catch { animation.cancel(); }
  }
  const read = (el, pseudo = null) => {
    const style = getComputedStyle(el, pseudo);
    // Tailwind defines only the variables a project's own classes use, so those differ.
    return Object.fromEntries([...style].filter((property) => !property.startsWith('--')).map((property) => [property, style.getPropertyValue(property)]));
  };
  const styles = [...document.querySelectorAll('html, body, body *:not(script)')].flatMap((el) => {
    const name = `${el.tagName.toLowerCase()}.${el.getAttribute('class') ?? ''}`;
    return [[name, read(el)], [`${name}::before`, read(el, '::before')], [`${name}::after`, read(el, '::after')]];
  });
  const plain = [...document.querySelectorAll('p button, p a, summary')];
  for (const el of plain) {
    el.style.transition = 'none';
    el.focus({ focusVisible: true });
    const style = read(el);
    styles.push([`${el.tagName.toLowerCase()}:focus-visible`, style]);
    if (style['box-shadow'] === 'none') styles.push([`${el.tagName.toLowerCase()} has no focus ring`, {}]);
  }
  return styles;
}

const source = await serveHarness({ root: here, outDir: join(work, 'source') });
const packed = await preview({ root: project, configFile: false, logLevel: 'warn', preview: { port: 0 } });
try {
  for (const theme of ['dark', 'light']) {
    for (const view of ['settings', 'tabs', 'menu', 'dialog', 'side']) {
      const [here_, there] = await Promise.all(
        [source.url, packed.resolvedUrls.local[0]].map(async (url) => {
          const page = await source.browser.newPage({ viewport: { width: 1000, height: 800 } });
          await page.goto(`${url}?view=${view}&theme=${theme}`);
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await page.waitForSelector('.wb-page *');
          const styles = await page.evaluate(computed);
          await page.close();
          return styles;
        }),
      );
      step(`${view} looks the same in ${theme} (${here_.length} styles)`, () => {
        const found = here_.length === there.length ? [] : [`${here_.length} styles from source, ${there.length} from the package`];
        here_.forEach(([name, style], i) => {
          if (name.endsWith('no focus ring')) found.push(name);
          for (const [property, value] of Object.entries(style)) {
            const other = there[i]?.[1][property];
            if (other !== value) found.push(`${name} ${property}: ${value} here, ${other} from the package`);
          }
        });
        if (found.length > 0) throw new Error(found.slice(0, 20).join('\n'));
      });
    }
  }
} finally {
  await packed.close();
  await source.close();
}

if (problems.length > 0) {
  console.error(`\n${problems.join('\n\n')}\n\nThe project is in ${project}`);
  process.exitCode = 1;
} else {
  rmSync(work, { recursive: true, force: true });
}
