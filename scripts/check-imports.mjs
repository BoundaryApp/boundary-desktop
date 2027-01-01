/**
 * Imports between source areas (see scripts/import-areas.mjs for what an area is). Fails on:
 *
 * - an import from one area into another that `allow` below does not list,
 * - an entry in `allow` that no import uses any more, so the list only shrinks,
 * - an import that crosses a process line: main and renderer, preload into either, shared into
 *   anything else, or into an experiment from outside it. These have no allowance,
 * - a file reachable from a process entry in `closedEntries` that sits outside the entry's area,
 * - an import by a host client (`hostClients`) into a core area (`coreAreas`) that doesn't go
 *   through a host file (`src/main/host/`, `src/renderer/host/`, `src/preloadExperiments.ts`,
 *   `src/preloadHost.ts`) and isn't a named exception in `hostExceptions`, and an exception no
 *   import uses any more,
 * - an import by a host file of anything but a core area, shared code, another host file or a
 *   feature file named in `hostSources`, and a `hostSources` file no host file imports any more,
 * - an import into an area that declares `entries`, of a file that isn't one of them,
 * - an import out of an entry-only area (`entryOnly`) that isn't into shared code, the design
 *   system components, a host file, a declared entry or one of the area's named file exceptions;
 *   an exception no import uses, one without a reason, more than `MAX_ENTRY_ONLY_EXCEPTIONS`
 *   of them, and an entry-only area with no source files,
 * - an import across a workspace package's edge (`packages/<name>/`): a package file importing
 *   anything outside its package, or app code importing a package file by path instead of by
 *   the package's name. A package's `src/main` and `src/shared` are areas like any other.
 *
 * Experiments declare their own entries and entry-only rules in drift-allowances.json, so
 * this file never names one.
 *
 * Test files are not checked. A new edge is a design decision: add it to `allow` in the same
 * change and say why in the commit, or route the import through `shared` or an existing seam.
 *
 *   node scripts/check-imports.mjs                 check
 *   node scripts/check-imports.mjs --list 'a -> b' print the imports behind one edge
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  alwaysAllowed,
  areaOf,
  entryOnlyViolations,
  entryViolations,
  forbiddenReason,
  hostSourceViolations,
  hostViolations,
  importGraph,
  isHostFile,
  leavesArea,
  packageViolations,
} from './import-areas.mjs';

/** Edges between areas as of 2026-11-20. Remove entries as they go; add one only on purpose. */
const allow = new Set([
  'main:addons -> main:assistant',
  'main:addons -> main:channel',
  'main:addons -> main:containerRuntime',
  'main:addons -> main:core',
  'main:addons -> main:hostBridge',
  'main:addons -> main:resources',
  'main:addons -> main:runs',
  'main:addons -> main:secrets',
  'main:addons -> main:services-root',
  'main:addons -> main:stackHost',
  'main:assistant -> main:addons',
  'main:assistant -> main:circles',
  'main:assistant -> main:containerRuntime',
  'main:assistant -> main:core',
  'main:assistant -> main:hostBridge',
  'main:assistant -> main:inference',
  'main:assistant -> main:integrationKeys',
  'main:assistant -> main:onboarding',
  'main:assistant -> main:providerSignup',
  'main:assistant -> main:runs',
  'main:assistant -> main:secrets',
  'main:assistant -> main:services-root',
  'main:assistant -> main:stackHost',
  'main:bugReport -> main:assistant',
  'main:bugReport -> main:core',
  'main:bugReport -> main:hostBridge',
  'main:bugReport -> main:inference',
  'main:bugReport -> main:integrationKeys',
  'main:bugReport -> main:onboarding',
  'main:bugReport -> main:secrets',
  'main:bugReport -> main:services-root',
  'main:bugReport -> main:stackHost',
  'main:bugReport -> main:updates',
  'main:capability -> main:assistant',
  'main:capability -> main:containerRuntime',
  'main:capability -> main:core',
  'main:capability -> main:services-root',
  'main:channel -> main:addons',
  'main:channel -> main:core',
  'main:circleSharing -> main:addons',
  'main:circleSharing -> main:assistant',
  'main:circleSharing -> main:circles',
  'main:circleSharing -> main:hostBridge',
  'main:circleSharing -> main:onboarding',
  'main:circleSharing -> main:stackHost',
  'main:containerRuntime -> main:addons',
  'main:containerRuntime -> main:core',
  'main:containerRuntime -> main:hostBridge',
  'main:containerRuntime -> main:runs',
  'main:containerRuntime -> main:stackHost',
  'main:core -> main:addons',
  'main:core -> main:assistant',
  'main:core -> main:bugReport',
  'main:core -> main:capability',
  'main:core -> main:circleSharing',
  'main:core -> main:circles',
  'main:core -> main:containerRuntime',
  'main:core -> main:desktopAgent',
  'main:core -> main:hostBridge',
  'main:core -> main:inference',
  'main:core -> main:integrationKeys',
  'main:core -> main:onboarding',
  'main:core -> main:providerSignup',
  'main:core -> main:resources',
  'main:core -> main:runs',
  'main:core -> main:services-root',
  'main:core -> main:setup',
  'main:core -> main:stackHost',
  'main:core -> main:updates',
  'main:core -> main:whatsNew',
  'main:desktopAgent -> main:core',
  'main:desktopAgent -> main:services-root',
  'main:hostBridge -> main:addons',
  'main:hostBridge -> main:assistant',
  'main:hostBridge -> main:circles',
  'main:hostBridge -> main:core',
  'main:hostBridge -> main:inference',
  'main:hostBridge -> main:integrationKeys',
  'main:hostBridge -> main:onboarding',
  'main:hostBridge -> main:providerSignup',
  'main:hostBridge -> main:secrets',
  'main:hostBridge -> main:services-root',
  'main:hostBridge -> main:stackHost',
  'main:hostBridge -> main:updates',
  'main:inference -> main:assistant',
  'main:inference -> main:circles',
  'main:inference -> main:core',
  'main:inference -> main:hostBridge',
  'main:inference -> main:onboarding',
  'main:inference -> main:secrets',
  'main:inference -> main:stackHost',
  'main:integrationKeys -> main:assistant',
  'main:integrationKeys -> main:core',
  'main:integrationKeys -> main:hostBridge',
  'main:integrationKeys -> main:secrets',
  'main:integrationKeys -> main:stackHost',
  'main:onboarding -> main:assistant',
  'main:onboarding -> main:core',
  'main:onboarding -> main:inference',
  'main:onboarding -> main:secrets',
  'main:onboarding -> main:services-root',
  'main:providerSignup -> main:assistant',
  'main:providerSignup -> main:core',
  'main:providerSignup -> main:hostBridge',
  'main:providerSignup -> main:onboarding',
  'main:providerSignup -> main:runs',
  'main:providerSignup -> main:secrets',
  'main:providerSignup -> main:services-root',
  'main:resources -> main:assistant',
  'main:resources -> main:containerRuntime',
  'main:resources -> main:core',
  'main:resources -> main:onboarding',
  'main:resources -> main:services-root',
  'main:resources -> main:stackHost',
  'main:runs -> main:core',
  'main:runs -> main:services-root',
  'main:secrets -> main:core',
  'main:services-root -> main:assistant',
  'main:services-root -> main:containerRuntime',
  'main:services-root -> main:core',
  'main:services-root -> main:desktopAgent',
  'main:setup -> main:assistant',
  'main:setup -> main:core',
  'main:setup -> main:services-root',
  'main:stackHost -> main:assistant',
  'main:stackHost -> main:core',
  'main:stackHost -> main:runs',
  'main:stackHost -> main:services-root',
  'main:updates -> main:channel',
  'main:updates -> main:core',
  'main:updates -> main:secrets',
  'main:updates -> main:services-root',
  'main:whatsNew -> main:assistant',
  'main:whatsNew -> main:core',
  'main:whatsNew -> main:services-root',
  'main:whatsNew -> main:updates',
  'renderer:core -> ui:chat',
  'renderer:core -> ui:circles',
  'renderer:core -> ui:shell',
  'renderer:core -> ui:startup',
  'ui:addons -> renderer:core',
  'ui:addons -> ui:calendar',
  'ui:addons -> ui:shell',
  'ui:agentButton -> renderer:core',
  'ui:agentButton -> ui:agentPanel',
  'ui:agentButton -> ui:chat',
  'ui:agentButton -> ui:shell',
  'ui:agentPanel -> renderer:core',
  'ui:agentPanel -> ui:chat',
  'ui:bugReport -> renderer:core',
  'ui:bugReport -> ui:shell',
  'ui:calendar -> ui:shell',
  'ui:chat -> renderer:core',
  'ui:chat -> ui:addons',
  'ui:chat -> ui:circles',
  'ui:chat -> ui:inference',
  'ui:chat -> ui:shell',
  'ui:chat -> ui:writingVoices',
  'ui:circles -> renderer:core',
  'ui:circles -> ui:addons',
  'ui:circles -> ui:chat',
  'ui:circles -> ui:inference',
  'ui:circles -> ui:shell',
  'ui:desktopAgent -> renderer:core',
  'ui:desktopAgent -> ui:agentButton',
  'ui:desktopAgent -> ui:agentPanel',
  'ui:desktopAgent -> ui:chat',
  'ui:desktopAgent -> ui:circles',
  'ui:desktopAgent -> ui:shell',
  'ui:inference -> renderer:core',
  'ui:inference -> ui:chat',
  'ui:inference -> ui:circles',
  'ui:inference -> ui:shell',
  'ui:shell -> renderer:core',
  'ui:shell -> ui:addons',
  'ui:shell -> ui:agentButton',
  'ui:shell -> ui:bugReport',
  'ui:shell -> ui:calendar',
  'ui:shell -> ui:chat',
  'ui:shell -> ui:circles',
  'ui:shell -> ui:desktopAgent',
  'ui:shell -> ui:inference',
  'ui:shell -> ui:services',
  'ui:shell -> ui:startup',
  'ui:shell -> ui:whatsNew',
  'ui:shell -> ui:writingVoices',
  'ui:startup -> renderer:core',
  'ui:startup -> ui:shell',
  'ui:startup -> ui:whatsNew',
  'ui:writingVoices -> renderer:core',
  'ui:writingVoices -> ui:inference',
  'ui:writingVoices -> ui:shell',
]);

/**
 * Entries bundled into their own process. Everything they import, directly or not, stays in
 * the entry's area or `shared`, so the process carries no app code it doesn't own.
 */
const closedEntries = ['packages/circles/src/main/networkProcess.ts', 'src/main/services/hostBridge/bridgeProcess.ts'];

/** Areas whose imports of the core must go through host files. */
const hostClients = (area) => area.startsWith('exp:');

/** The core app. Host clients reach these only through host files or a named exception. */
const coreAreas = new Set(['main:core', 'main:services-root', 'main:secrets', 'renderer:core', 'ui:shell', 'preload']);

/** Areas that may only be imported through these files, keyed by area. */
const entries = {
  'main:circles': ['packages/circles/src/main/index.ts'],
  'shared:circles': ['packages/circles/src/shared/index.ts', 'packages/circles/src/shared/utils.ts'],
  'ui:circles': ['src/renderer/product/circles/index.ts', 'src/renderer/product/circles/chat/circleChat.css'],
};

/**
 * Host-client imports of a core file that isn't a host file, as `"<area> -> <file>"`, each kept
 * because only one feature uses the name. Experiments name theirs in drift-allowances.json.
 */
const hostExceptions = new Set();

/**
 * Feature files host files re-export, each with a reason. Host files otherwise import only core
 * areas, shared code and each other, so the host API doesn't become a way into every feature.
 */
const hostSources = [
  {
    to: 'src/renderer/product/chat/runningTurns.ts',
    reason: 'useRunningTurns lists the agent turns running now; chat keeps that store.',
  },
  {
    to: 'src/renderer/product/chat/chatLabels.ts',
    reason: 'Test runs find the chat screen’s controls by the labels it draws, so they read them from here instead of keeping copies.',
  },
  {
    to: 'src/renderer/product/inference/inferenceNavigation.ts',
    reason: 'openInference opens Inference at a person or sheet; the event it sends is Inference’s own.',
  },
  {
    to: 'src/renderer/product/addons/storeNavigation.ts',
    reason: 'openStorePage opens an add-on store page or Services home; the Services screen applies the request.',
  },
  {
    to: 'src/renderer/product/addons/useAddons.ts',
    reason: 'reloadAddons reads the add-on catalog again; the add-on store keeps that listing.',
  },
  {
    to: 'src/renderer/product/agentButton/agentButtonSpot.ts',
    reason: 'rereadAgentButtonSpot takes a spot put back in storage; alongEdge and centreFor say where the button sits.',
  },
  {
    to: 'src/renderer/product/agentPanel/agentPanelChat.ts',
    reason: 'rereadPanelChat takes the agent window’s chat put back in storage; the panel keeps that choice.',
  },
  {
    to: 'src/renderer/product/chat/chatDrafts.ts',
    reason: 'chatDraftCount counts unsent chat drafts; chat keeps them in memory.',
  },
  {
    to: 'src/renderer/product/circles/index.ts',
    reason: 'circleDraftCount counts unsent Circle drafts, rereadCirclesOpen takes a place put back in storage, and rememberChannel and directPeer set and read the channel a Circle opens on; Circles keeps them all.',
  },
  {
    to: 'src/main/services/assistant/coding/pendingCodingAccess.ts',
    reason: 'The requests waiting on the user: hold, list and settle one; coding IPC keeps the rest.',
  },
  {
    to: 'src/main/services/assistant/coding/codingMounts.ts',
    reason: 'currentCodingRoots lists the folders coding has access to.',
  },
  {
    to: 'src/main/services/assistant/hermes/hermesSkillWrites.ts',
    reason: 'listStagedSkillWrites and resolveStagedSkillWrite are how a skill write is listed and answered.',
  },
  {
    to: 'src/main/services/desktopAgent/desktopAgentSetting.ts',
    reason: 'The desktop agent button’s switch: read, set and unset with its listeners told.',
  },
  {
    to: 'src/main/services/desktopAgent/desktopAgentWindows.ts',
    reason: 'The desktop button’s and panel’s windows, placing them again and hiding the button; main owns them.',
  },
  {
    to: 'src/main/services/desktopAgent/panelShortcut.ts',
    reason: 'applyPanelShortcut holds a shortcut put back in the store and says when macOS refuses it.',
  },
  {
    to: 'src/renderer/product/desktopAgent/desktopPanel.ts',
    reason: 'Opens the desktop panel, sets its tab and Circle or takes those put back in storage, and gives the two windows’ documents.',
  },
  {
    to: 'src/renderer/product/desktopAgent/useDesktopAgentSwitch.ts',
    reason: 'noteDesktopAgentShortcut records a shortcut main put back, since main sends no event for one.',
  },
  {
    to: 'src/renderer/product/desktopAgent/PanelShortcutField.tsx',
    reason: 'shortcutLabel writes a shortcut as the field shows it, so a test run can tell its own apart.',
  },
];

/**
 * Areas that import only through host files, shared code, components and declared entries,
 * each with its named file exceptions (`{ to, reason }`). Experiments list theirs in
 * drift-allowances.json.
 * @type {Map<string, { to: string; reason: string }[]>}
 */
const entryOnly = new Map();

/** A stopping rule: an area that needs a fourth exception is missing something in the host API. */
const MAX_ENTRY_ONLY_EXCEPTIONS = 3;

const setupProblems = [];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Private experiments keep their own entries, in the same form, beside their code. */
const experimentAllowances = join(root, 'src', 'experiments', 'drift-allowances.json');
if (existsSync(experimentAllowances)) {
  const experiments = JSON.parse(readFileSync(experimentAllowances, 'utf8'));
  for (const key of experiments.imports ?? []) allow.add(key);
  for (const { edge } of experiments.hostExceptions ?? []) hostExceptions.add(edge);
  for (const [area, files] of Object.entries(experiments.entries ?? {})) {
    if (area.startsWith('exp:')) entries[area] = files;
    else setupProblems.push(`  drift-allowances.json declares entries for ${area}; only experiments declare theirs there.`);
  }
  for (const [area, exceptions] of Object.entries(experiments.entryOnly ?? {})) {
    if (!area.startsWith('exp:')) {
      setupProblems.push(`  drift-allowances.json makes ${area} entry-only; only experiments are entry-only there.`);
      continue;
    }
    entryOnly.set(area, exceptions);
    for (const { to } of exceptions.filter(({ to }) => !isHostFile(to))) {
      // An exception allows its area edge, so the imports list names only entry edges, and
      // counts as a host exception when it names a core file, so it is listed once.
      allow.add(`${area} -> ${areaOf(to)}`);
      if (coreAreas.has(areaOf(to))) hostExceptions.add(`${area} -> ${to}`);
    }
  }
}

const isTest = (name) => /\.test\.tsx?$/.test(name) || name.startsWith('vitest.');

/** @param {string} dir @returns {string[]} */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', '__tests__', '__mocks__'].includes(entry.name) ? [] : sources(path);
    }
    return /\.tsx?$/.test(entry.name) && !isTest(entry.name) ? [relative(root, path).split('\\').join('/')] : [];
  });
}

/**
 * Workspace packages: each one's folder and name, and its import names (`<name>/<export>`)
 * mapped to the files its package.json `exports` names.
 */
const packageRoots = {};
const packageExports = {};
const packagesDir = join(root, 'packages');
for (const folder of existsSync(packagesDir) ? readdirSync(packagesDir).sort() : []) {
  const manifest = join(packagesDir, folder, 'package.json');
  if (!existsSync(manifest)) continue;
  const { name, exports = {} } = JSON.parse(readFileSync(manifest, 'utf8'));
  packageRoots[`packages/${folder}/`] = name;
  for (const [subpath, target] of Object.entries(exports)) {
    packageExports[posix.join(name, subpath)] = posix.join('packages', folder, target);
  }
}

const isFile = (path) => existsSync(join(root, path)) && statSync(join(root, path)).isFile();
const { edges, imports, named, unresolved } = importGraph(
  [...sources(join(root, 'src')), ...(existsSync(packagesDir) ? sources(packagesDir) : [])].sort(),
  (path) => readFileSync(join(root, path), 'utf8'),
  isFile,
  packageExports,
);

const listIndex = process.argv.indexOf('--list');
if (listIndex >= 0) {
  for (const { from, to } of edges.get(process.argv[listIndex + 1]) ?? []) console.log(`${from}  ->  ${to}`);
  process.exit(0);
}

const problems = [...setupProblems];
for (const [key, found] of [...edges].sort(([a], [b]) => a.localeCompare(b))) {
  const example = `${found[0].from} imports ${found[0].to}`;
  const reason = forbiddenReason(key);
  if (reason !== null) problems.push(`  ${key}: ${reason}. ${example}`);
  else if (!alwaysAllowed(key) && !allow.has(key)) problems.push(`  ${key}: new edge (${found.length} imports, e.g. ${example}).`);
}
for (const key of allow) {
  if (!edges.has(key)) problems.push(`  ${key}: allowed but no longer imported. Remove the entry.`);
}
for (const entry of closedEntries) {
  for (const { from, to } of leavesArea(entry, imports)) {
    problems.push(`  ${entry} reaches ${to} (imported by ${from}); its process keeps to its own area.`);
  }
}
const usedExceptions = new Set();
for (const { from, to } of hostViolations(edges, hostClients, coreAreas)) {
  const exception = `${areaOf(from)} -> ${to}`;
  if (hostExceptions.has(exception)) usedExceptions.add(exception);
  else {
    problems.push(
      `  ${from} imports ${to}: use the host API (src/main/host, src/renderer/host, src/preloadExperiments.ts or src/preloadHost.ts), or add a named exception.`,
    );
  }
}
for (const exception of hostExceptions) {
  if (!usedExceptions.has(exception))
    problems.push(`  ${exception}: host exception no longer imported. Remove the exception.`);
}
{
  const { outside, unused } = hostSourceViolations(
    imports,
    coreAreas,
    hostSources.map(({ to }) => to),
  );
  for (const { from, to } of outside) {
    problems.push(
      `  ${from} imports ${to}: host files re-export the core, and this is a feature file. Add it to hostSources with a reason if the host API should offer it.`,
    );
  }
  for (const to of unused) problems.push(`  hostSources names ${to}, which no host file imports. Remove it.`);
}
for (const { from, to } of entryViolations(edges, entries)) {
  const area = areaOf(to);
  problems.push(`  ${from} imports ${to}: ${area} is only imported through its entries (${entries[area].join(', ')}).`);
}
for (const [area, exceptions] of entryOnly) {
  const files = exceptions.map(({ to }) => to);
  const { outside, unused } = entryOnlyViolations(edges, area, entries, files);
  for (const { from, to } of outside) {
    problems.push(
      `  ${from} imports ${to}: ${area} imports only host files, shared code, components, declared entries and its named exceptions.`,
    );
  }
  if (![...imports.keys()].some((file) => areaOf(file) === area)) {
    problems.push(`  ${area} is entry-only but has no source files. Remove it from entryOnly.`);
  }
  for (const to of unused) {
    problems.push(
      isHostFile(to)
        ? `  ${area} -> ${to}: host files need no exception. Remove it.`
        : `  ${area} -> ${to}: exception no longer imported. Remove it.`,
    );
  }
  for (const { to, reason } of exceptions) {
    if (!reason?.trim()) problems.push(`  ${area} -> ${to}: an exception needs a one-line reason.`);
  }
  if (exceptions.length > MAX_ENTRY_ONLY_EXCEPTIONS) {
    problems.push(
      `  ${area} names ${exceptions.length} exceptions; at most ${MAX_ENTRY_ONLY_EXCEPTIONS}. Add what is missing to the host API instead.`,
    );
  }
}
for (const { from, to, reason } of packageViolations(imports, named, packageRoots)) {
  problems.push(`  ${from} imports ${to}: ${reason}.`);
}
for (const { from, specifier } of unresolved) problems.push(`  ${from}: cannot resolve '${specifier}'.`);

console.log(`${edges.size} edges between areas, ${allow.size} allowed.`);
if (problems.length > 0) {
  console.error('Import boundaries:');
  for (const line of problems) console.error(line);
  console.error("List one edge with: node scripts/check-imports.mjs --list '<a> -> <b>'");
  process.exitCode = 1;
}
