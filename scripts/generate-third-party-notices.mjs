#!/usr/bin/env node
// Writes resources/licenses/THIRD_PARTY_NOTICES.md: the licence text of every package in the
// production dependency tree and of SHIPPED_DEV_DEPENDENCIES below, read from node_modules. Run
// after changing dependencies:
//
//   bun run notices
//
// `bun run check:notices` (`--check`) writes nothing and exits 1 when the file is out of date.
//
// Dependencies the packaged app leaves out (BUILD_ONLY_DEPENDENCIES in build/packageTree.ts) are
// not followed.
//
// Packages limited to one OS or CPU (prebuilt binaries such as esbuild's) are left out so the
// output is the same on every machine. Workspace packages (packages/* and any vendored workspace) are
// Boundary's own code and are left out too, but their dependencies are listed. Packages without a licence file are listed with the
// licence named in their package.json.
//
// A package that ships no licence file can get one from resources/licenses/package-licenses/,
// listed in LICENSE_FILES below with the source it was copied from.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRuntimeDependency } from '../build/packageTree.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outFile = path.join(root, 'resources/licenses/THIRD_PARTY_NOTICES.md');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

// @premai/reticle@0.6.2 ships no licence file or `license` field. Its source repository,
// github.com/prem-research/reticle, is MIT (LICENSE at the 0.6.2 version bump, commit cc426a8).
// privatemode-ai@1.69.0 declares MIT but ships no licence file. The MIT text is from its source
// repository, github.com/edgelesssys/privatemode-public (v1.69.0, commit ec1e5aa). Its privatemode.wasm also
// contains the Contrast SDK v1.28.2 (version from the module's Go build info), whose BUSL-1.1 text
// with its Additional Use Grant is from github.com/edgelesssys/contrast at v1.28.2.
const LICENSE_FILES = {
  '@premai/reticle': { license: 'MIT', file: 'premai-reticle.txt' },
  'privatemode-ai': { license: 'MIT AND BUSL-1.1', file: 'privatemode-ai.txt' }
};

// Development dependencies whose own code is in the built app. The compiled CSS includes
// tailwindcss's preflight; its Vite plugin and compiler only run during the build.
const SHIPPED_DEV_DEPENDENCIES = ['tailwindcss'];

function findPackageJson(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name, 'package.json');
    if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
    if (path.dirname(dir) === dir) return null;
  }
}

function licenseName(json) {
  if (typeof json.license === 'string') return json.license;
  if (json.license?.type) return json.license.type;
  if (Array.isArray(json.licenses)) return json.licenses.map((l) => l.type ?? l).join(' OR ');
  return 'UNKNOWN';
}

function licenseText(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^(licen[sc]e|copying|notice)(\..*)?$/i.test(f))
    .sort();
  return files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim()).join('\n\n');
}

const packages = new Map();
function walk(name, fromDir) {
  const file = findPackageJson(name, fromDir);
  if (!file) return; // optional dependency not installed on this platform
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const id = `${json.name}@${json.version}`;
  if (packages.has(id)) return;
  const dir = path.dirname(file);
  // A workspace package is linked from node_modules to its folder in this repository.
  const workspace = !path.relative(root, dir).split(path.sep).includes('node_modules');
  const platformOnly = Boolean(json.os || json.cpu);
  const extra = LICENSE_FILES[json.name];
  const entry = extra
    ? {
        id,
        license: extra.license,
        text: fs.readFileSync(path.join(root, 'resources/licenses/package-licenses', extra.file), 'utf8').trim()
      }
    : { id, license: licenseName(json), text: licenseText(dir) };
  packages.set(id, platformOnly || workspace ? null : entry);
  for (const dep of Object.keys({ ...json.dependencies, ...json.optionalDependencies })) {
    if (isRuntimeDependency(json.name, dep)) walk(dep, dir);
  }
}
for (const dep of [...Object.keys(pkg.dependencies ?? {}), ...SHIPPED_DEV_DEPENDENCIES]) walk(dep, root);

const groups = new Map();
for (const entry of packages.values()) {
  if (!entry) continue;
  const key = entry.text || `(no licence file; package.json says ${entry.license})`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(entry);
}

const sections = [...groups.entries()]
  .map(([text, entries]) => ({ text, entries: entries.sort((a, b) => a.id.localeCompare(b.id)) }))
  .sort((a, b) => a.entries[0].id.localeCompare(b.entries[0].id));

const count = sections.reduce((n, s) => n + s.entries.length, 0);
let out = `# Third-party notices\n\nBoundary includes the following ${count} npm packages. Generated by\n\`scripts/generate-third-party-notices.mjs\`; do not edit by hand.\n`;
for (const { text, entries } of sections) {
  out += `\n---\n\n${entries.map((e) => `- ${e.id} (${e.license})`).join('\n')}\n\n\`\`\`text\n${text}\n\`\`\`\n`;
}

const relativeOut = path.relative(root, outFile);
if (process.argv.includes('--check')) {
  const current = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
  if (current === out) {
    console.log(`${relativeOut} is up to date: ${count} packages`);
  } else {
    const listed = (text) => new Set(text.match(/^- \S+@\S+ \(.*\)$/gm));
    const [before, after] = [listed(current), listed(out)];
    const changes = [
      ...[...after].filter((line) => !before.has(line)).map((line) => `  missing: ${line.slice(2)}`),
      ...[...before].filter((line) => !after.has(line)).map((line) => `  no longer included: ${line.slice(2)}`),
    ];
    console.error(
      [
        `${relativeOut} is out of date.`,
        ...(changes.length ? changes : ['  The packages match, but other text differs.']),
        'Run `bun install`, then `bun run notices`, and commit the result.',
      ].join('\n')
    );
    process.exitCode = 1;
  }
} else {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, out);
  console.log(`Wrote ${relativeOut}: ${count} packages in ${sections.length} licence groups`);
}
